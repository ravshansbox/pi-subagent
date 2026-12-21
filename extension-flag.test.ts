import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function delegate(flagArgs: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-flag-'));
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
              function: { name: 'subagent', arguments: JSON.stringify({ task: 'Say hello' }) },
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
    await writeFile(
      join(directory, 'observe.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.registerFlag('target-host', { description: 'Target host', type: 'string' });
  pi.registerFlag('dry-run', { description: 'Dry run', type: 'boolean' });
  pi.on('session_start', () => {
    writeFileSync(
      'flag-' + (process.env.PI_SUBAGENT_DEPTH ?? '0') + '.json',
      JSON.stringify({
        target: pi.getFlag('target-host') ?? null,
        dryRun: pi.getFlag('dry-run') ?? null,
      }),
    );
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
        '--approve',
        '-e',
        fileURLToPath(new URL('./index.ts', import.meta.url)),
        '-e',
        './observe.ts',
        ...flagArgs,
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
          PI_CODING_AGENT_DIR: directory,
          PI_OFFLINE: '1',
        },
      },
    );
    parent.child.stdin?.end();
    await parent;
    return {
      parentFlag: JSON.parse(await readFile(join(directory, 'flag-0.json'), 'utf8')),
      subagentFlag: JSON.parse(await readFile(join(directory, 'flag-1.json'), 'utf8')),
    };
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test(
  'user delegating with a string extension flag gets a subagent with the same flag value',
  { timeout: 30000 },
  async () => {
    const { parentFlag, subagentFlag } = await delegate(['--target-host', 'remote-host']);
    assert.equal(parentFlag.target, 'remote-host');
    assert.equal(
      subagentFlag.target,
      'remote-host',
      'the subagent extension did not receive the parent CLI flag',
    );
  },
);

test(
  'user delegating with a boolean extension flag gets a subagent with the same flag value',
  { timeout: 30000 },
  async () => {
    const { parentFlag, subagentFlag } = await delegate(['--dry-run']);
    assert.equal(parentFlag.dryRun, true);
    assert.equal(
      subagentFlag.dryRun,
      true,
      'the subagent extension did not receive the parent CLI flag',
    );
  },
);

test(
  'user delegating with an equals extension flag value starting with a dash gets a subagent with the same flag value',
  { timeout: 30000 },
  async () => {
    const { parentFlag, subagentFlag } = await delegate(['--target-host=-remote-host']);
    assert.equal(parentFlag.target, '-remote-host');
    assert.equal(
      subagentFlag.target,
      '-remote-host',
      'the subagent extension did not receive the parent CLI flag value',
    );
  },
);

test(
  'user delegating with an equals extension flag value starting with an at sign gets a subagent with the same flag value',
  { timeout: 30000 },
  async () => {
    const { parentFlag, subagentFlag } = await delegate(['--target-host=@remote-host']);
    assert.equal(parentFlag.target, '@remote-host');
    assert.equal(
      subagentFlag.target,
      '@remote-host',
      'the subagent extension did not receive the parent CLI flag value',
    );
  },
);
