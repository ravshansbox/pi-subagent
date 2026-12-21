import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

test(
  'user delegating from a relative PI_CODING_AGENT_DIR to a subagent in another cwd gets a working subagent',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-env-agent-dir-'));
    let requestCount = 0;
    const server = createServer((_request, response) => {
      requestCount++;
      const first = requestCount === 1;
      const delta = first
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_delegate',
                type: 'function',
                function: {
                  name: 'subagent',
                  arguments: JSON.stringify({ task: 'Say hello', cwd: './child' }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'Done' };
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
      expect(address.port).toBeTypeOf('number');
      await mkdir(join(directory, 'agent'));
      await mkdir(join(directory, 'child'));
      await writeFile(
        join(directory, 'agent', 'models.json'),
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
      const cli = fileURLToPath(
        new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')),
      );
      const parent = run(
        process.execPath,
        [
          cli,
          '--mode',
          'json',
          '--no-session',
          '--approve',
          '-e',
          fileURLToPath(new URL('./index.ts', import.meta.url)),
          '--provider',
          'test-provider',
          '--model',
          'test-model',
          'Delegate a greeting to a subagent',
        ],
        {
          cwd: directory,
          timeout: 20000,
          env: {
            PATH: process.env['PATH'],
            HOME: directory,
            PI_CODING_AGENT_DIR: './agent',
            PI_OFFLINE: '1',
          },
        },
      );
      parent.child.stdin?.end();
      const { stdout } = await parent;
      const result = stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((event) => event.type === 'tool_execution_end' && event.toolName === 'subagent');
      expect(result).toBeTruthy();
      expect(result.result.content[0].text).toBe('Done');
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
