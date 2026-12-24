import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const standalonePi = process.env['PI_STANDALONE_BINARY'];

test(
  'user running pi -p with the standalone macOS binary gets the answer and Pi exits',
  { skip: !standalonePi || process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-standalone-'));
    const server = createServer((_request, response) => {
      const chunk = {
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test-model',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'FINAL ANSWER' },
            finish_reason: 'stop',
          },
        ],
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
      const parent = run(
        standalonePi!,
        [
          '-p',
          '--no-session',
          '-e',
          fileURLToPath(new URL('./index.ts', import.meta.url)),
          '--provider',
          'test-provider',
          '--model',
          'test-model',
          'Say something',
        ],
        {
          cwd: directory,
          timeout: 20000,
          env: {
            PATH: process.env['PATH'],
            HOME: directory,
            PI_CODING_AGENT_DIR: directory,
            PI_OFFLINE: '1',
          },
        },
      );
      parent.child.stdin?.end();
      const result = await parent.catch(
        (error: { killed: boolean; stdout: string; stderr: string }) => error,
      );
      expect(result).not.toHaveProperty('killed', true);
      expect(result.stdout, result.stderr).toContain('FINAL ANSWER');
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
