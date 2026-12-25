import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const noFfiArguments = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi')
  ? ['--no-experimental-ffi']
  : [];

const run = promisify(execFile);

async function cpuSeconds(rootPid: number) {
  const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'time=']);
  let total = 0;
  for (const line of stdout.split('\n')) {
    const [pid, parentPid, time] = line.trim().split(/\s+/);
    if (Number(pid) !== rootPid && Number(parentPid) !== rootPid) continue;
    total += time!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  }
  return total;
}

test(
  'user leaving a background_bash command running on macOS without node:ffi finds Pi nearly idle',
  { skip: process.platform !== 'darwin', timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-idle-cpu-'));
    let requests = 0;
    let toolResultRequest = '';
    const server = createServer(async (request, response) => {
      const first = ++requests === 1;
      let body = '';
      for await (const part of request.setEncoding('utf8')) body += part;
      if (!first) toolResultRequest = body;
      const delta = first
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_server',
                type: 'function',
                function: {
                  name: 'background_bash',
                  arguments: JSON.stringify({ command: 'sleep 60' }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'started' };
      const chunk = {
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test-model',
        choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
      };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('expected a TCP server address');
      }
      await writeFile(
        join(directory, 'models.json'),
        JSON.stringify({
          providers: {
            'test-provider': {
              baseUrl: `http://127.0.0.1:${address.port}`,
              api: 'openai-completions',
              apiKey: 'test-key',
              models: [{ id: 'test-model' }],
            },
          },
        }),
      );
      const pi = spawn(
        process.execPath,
        [
          ...noFfiArguments,
          fileURLToPath(
            new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')),
          ),
          '--mode',
          'rpc',
          '--no-session',
          '-e',
          fileURLToPath(new URL('./index.ts', import.meta.url)),
          '--provider',
          'test-provider',
          '--model',
          'test-model',
        ],
        {
          cwd: directory,
          stdio: ['pipe', 'ignore', 'ignore'],
          env: {
            PATH: process.env['PATH'],
            HOME: directory,
            PI_CODING_AGENT_DIR: directory,
            PI_OFFLINE: '1',
          },
        },
      );
      const exited = once(pi, 'exit');
      try {
        pi.stdin.write(`${JSON.stringify({ type: 'prompt', message: 'Start the server' })}\n`);
        await expect
          .poll(() => toolResultRequest, { timeout: 30000 })
          .toMatch(/Started background command job 1 \(pid \d+\)/);
        const commandPid = Number(toolResultRequest.match(/\(pid (\d+)\)/)![1]);
        await delay(5000);
        const before = await cpuSeconds(pi.pid!);
        await delay(10000);
        const used = (await cpuSeconds(pi.pid!)) - before;
        expect(() => process.kill(commandPid, 0), 'command still running').not.toThrow();
        expect(used, 'CPU seconds used in 10 idle seconds').toBeLessThan(1);
      } finally {
        pi.kill('SIGTERM');
        await exited;
      }
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
