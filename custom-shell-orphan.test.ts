import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServer } from 'node:http';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import extension from './index.ts';

const cli = fileURLToPath(
  new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')),
);

function running(pid: number) {
  const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

async function waitForPid(file: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (/^[1-9]\d*$/.test(text)) return Number(text);
    } catch {
      // The pid file may not exist yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${path.basename(file)} was not written`);
}

test(
  'real Pi subagent abort stops a background system process started with a non-bash shell',
  { timeout: 30000 },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-orphan-'));
    const pidFile = path.join(directory, 'sleep.pid');
    let requestCount = 0;
    let releaseSecond!: () => void;
    const secondRequest = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const server = createServer((_request, response) => {
      requestCount++;
      if (requestCount === 1) {
        const chunk = {
          id: 'c1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_bash',
                    type: 'function',
                    function: {
                      name: 'bash',
                      arguments: JSON.stringify({
                        command: `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}`,
                      }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        };
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      } else {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        releaseSecond();
      }
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('expected a TCP server address');
      }
      expect(address.port).toBeTypeOf('number');
      fs.writeFileSync(
        path.join(directory, 'models.json'),
        JSON.stringify({
          providers: {
            'test-provider': {
              baseUrl: `http://127.0.0.1:${address.port}`,
              api: 'openai-completions',
              apiKey: 'test-key',
              models: [
                {
                  id: 'test-model',
                  name: 'Test Model',
                  reasoning: false,
                  input: ['text'],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(directory, 'settings.json'),
        JSON.stringify({ shellPath: '/bin/sh' }),
      );
      process.env['PI_CODING_AGENT_DIR'] = directory;
      process.env['HOME'] = directory;
      process.env['PI_OFFLINE'] = '1';
      delete process.env['PI_SUBAGENT_DEPTH'];
      delete process.env['PI_SUBAGENT_MAX_DEPTH'];
      process.argv[1] = cli;
      const tools = new Map<string, any>();
      const pi = {
        registerTool: (t: any) => tools.set(t.name, t),
        sendMessage: () => {},
        on: () => {},
        getSettings: () => ({}),
        getActiveTools: () => ['bash', 'read', 'edit', 'write', 'subagent'],
        getAllTools: () =>
          ['bash', 'read', 'edit', 'write', 'subagent'].map((name) => ({
            name,
            exposure: 'direct',
          })),
      };
      extension(pi as any);
      const ctx = {
        cwd: directory,
        hasUI: false,
        mode: 'tui',
        model: {
          provider: 'test-provider',
          id: 'test-model',
          contextWindow: 128000,
          reasoning: false,
        },
        thinkingLevel: 'off',
        isProjectTrusted: () => true,
      };
      const controller = new AbortController();
      const run = tools
        .get('subagent')
        .execute('1', { task: 'start a background job' }, controller.signal, undefined, ctx);
      await secondRequest;
      const sleepPid = await waitForPid(pidFile);
      try {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (!running(sleepPid)) throw new Error('sleep not running before abort');
        controller.abort();
        await expect(run).rejects.toThrow(/aborted/);
        expect(running(sleepPid), 'background process started by subagent survived abort').toBe(
          false,
        );
      } finally {
        try {
          process.kill(sleepPid, 'SIGKILL');
        } catch {
          // The process may already have stopped.
        }
      }
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
