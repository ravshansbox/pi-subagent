import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const writeTools = ['bash', 'edit', 'write'];

async function delegate(toolArgs: string[]): Promise<string[]> {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-tools-'));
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
              function: { name: 'subagent', arguments: JSON.stringify({ task: 'Look around' }) },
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
    assert.ok(address && typeof address !== 'string');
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
    await mkdir(join(directory, 'extensions'));
    await writeFile(
      join(directory, 'extensions', 'observe-child.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', () => {
    if (process.env.PI_SUBAGENT_DEPTH === '1') {
      writeFileSync('child-tools.json', JSON.stringify(pi.getActiveTools()));
    }
  });
}`,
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
        '-e',
        fileURLToPath(new URL('./index.ts', import.meta.url)),
        '--provider',
        'test-provider',
        '--model',
        'test-model',
        ...toolArgs,
        'Look around with a subagent',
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
    await parent;
    return JSON.parse(await readFile(join(directory, 'child-tools.json'), 'utf8'));
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user who limits Pi to read-only tools gets a subagent without write tools', async () => {
  const childTools = await delegate(['--tools', 'read,grep,find,ls,subagent']);
  assert.deepEqual(
    childTools.filter((name) => writeTools.includes(name)),
    [],
  );
});

test('user with the default tools gets a subagent with bash, edit and write', async () => {
  const childTools = await delegate([]);
  assert.deepEqual(
    childTools.filter((name) => writeTools.includes(name)),
    writeTools,
  );
});
