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

async function delegate(
  toolArgs: string[],
  setup: (directory: string) => Promise<void> = async () => {},
): Promise<{ active: string[]; reachable: string[] }> {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-tools-'));
  await setup(directory);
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
  pi.on('before_agent_start', async () => {
    const reachable = () => pi.getAllTools().filter((tool) => tool.exposure !== 'hidden').map((tool) => tool.name);
    for (let attempt = 0; attempt < 50 && !reachable().some((name) => name.startsWith('mcp__')); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    writeFileSync(
      \`tools-\${process.env.PI_SUBAGENT_DEPTH ?? '0'}.json\`,
      JSON.stringify({ active: pi.getActiveTools(), reachable: reachable() }),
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
    return JSON.parse(await readFile(join(directory, 'tools-1.json'), 'utf8'));
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user who limits Pi to read-only tools gets a subagent without write tools', async () => {
  const { active: childTools } = await delegate(['--tools', 'read,grep,find,ls,subagent']);
  assert.deepEqual(
    childTools.filter((name) => writeTools.includes(name)),
    [],
  );
});

test('user with the default tools gets a subagent with bash, edit and write', async () => {
  const { active: childTools } = await delegate([]);
  assert.deepEqual(
    childTools.filter((name) => writeTools.includes(name)),
    writeTools,
  );
});

test('user with one direct MCP tool gets a subagent that can still reach the other MCP tools', async () => {
  const { reachable } = await delegate([], async (directory) => {
    await writeFile(
      join(directory, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [fileURLToPath(new URL('./mcp-docs-server.mjs', import.meta.url))],
            exposure: 'codemode',
            toolExposure: { search: 'direct' },
          },
        },
      }),
    );
  });
  assert.deepEqual(reachable.filter((name) => name.startsWith('mcp__')).sort(), [
    'mcp__docs__fetch',
    'mcp__docs__search',
  ]);
});

test('user who removes MCP tools from Pi gets a subagent without MCP tools', async () => {
  const { reachable } = await delegate(['--exclude-tools', 'mcp__*'], async (directory) => {
    await writeFile(
      join(directory, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [fileURLToPath(new URL('./mcp-docs-server.mjs', import.meta.url))],
            exposure: 'codemode',
            toolExposure: { search: 'direct' },
          },
        },
      }),
    );
  });
  assert.deepEqual(
    reachable.filter((name) => name.startsWith('mcp__')),
    [],
  );
});
