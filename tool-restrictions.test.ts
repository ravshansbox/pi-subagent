import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const writeTools = ['bash', 'edit', 'write'];

async function delegate(
  toolArgs: string[],
  setup: (directory: string) => Promise<void> = async () => {},
  subagentCwd = '.',
  providerSource: 'models.json' | 'provider.ts' = 'models.json',
  options: { waitFor?: string; readParent?: boolean } = {},
): Promise<{ active: string[]; reachable: string[]; parentReachable?: string[] }> {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-tools-'));
  await setup(directory);
  const waitFor =
    options.waitFor ??
    (existsSync(join(directory, 'mcp.json')) ? "name.startsWith('mcp__')" : undefined);
  const attempts = waitFor ? 50 : 0;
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
                arguments: JSON.stringify({
                  task: 'Look around',
                  cwd: subagentCwd,
                }),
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
    const provider = {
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
    };
    await writeFile(
      join(directory, providerSource),
      providerSource === 'provider.ts'
        ? `export default (pi) => pi.registerProvider('test-provider', ${JSON.stringify(provider)});`
        : JSON.stringify({ providers: { 'test-provider': provider } }),
    );
    await mkdir(join(directory, 'extensions'));
    await writeFile(
      join(directory, 'extensions', 'observe-child.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', async () => {
    const reachable = () => pi.getAllTools().filter((tool) => tool.exposure !== 'hidden').map((tool) => tool.name);
    for (let attempt = 0; attempt < ${attempts} && !reachable().some((name) => ${waitFor}); attempt++) {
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
        timeout: 60000,
        env: {
          PATH: process.env['PATH'],
          HOME: directory,
          PI_CODING_AGENT_DIR: directory,
          PI_OFFLINE: '1',
        },
      },
    );
    parent.child.stdin?.end();
    const { stdout } = await parent;
    const delegation = stdout
      .split('\n')
      .map((line) => line && JSON.parse(line))
      .find((event) => event?.type === 'tool_execution_end' && event.toolName === 'subagent');
    expect(
      delegation?.result?.details?.results?.[0]?.exitCode,
      JSON.stringify(delegation?.result?.content),
    ).toBe(0);
    expect(delegation?.result?.content?.[0]?.text).toBe('Done');
    const childTools = JSON.parse(
      await readFile(join(directory, subagentCwd, 'tools-1.json'), 'utf8'),
    );
    const parentReachable = options.readParent
      ? JSON.parse(await readFile(join(directory, 'tools-0.json'), 'utf8')).reachable
      : undefined;
    return { ...childTools, ...(parentReachable ? { parentReachable } : {}) };
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user who limits Pi to read-only tools gets a subagent without write tools', async () => {
  const { active: childTools } = await delegate(['--tools', 'read,grep,find,ls,subagent']);
  expect(childTools.filter((name) => writeTools.includes(name))).toStrictEqual([]);
});

test('user with the default tools gets a subagent with bash, edit and write', async () => {
  const { active: childTools } = await delegate([]);
  expect(childTools.filter((name) => writeTools.includes(name))).toStrictEqual(writeTools);
});

test('user with one direct MCP tool gets a subagent that can still reach the other MCP tools', async () => {
  const { active, reachable } = await delegate([], async (directory) => {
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
  expect(reachable.filter((name) => name.startsWith('mcp__')).sort()).toStrictEqual([
    'mcp__docs__fetch',
    'mcp__docs__search',
  ]);
  expect(active).toContain('mcp__docs__search');
});

test('user who starts Pi with --no-mcp gets a subagent without MCP tools', async () => {
  const { reachable } = await delegate(['--no-mcp'], async (directory) => {
    await writeFile(
      join(directory, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          docs: {
            command: process.execPath,
            args: [fileURLToPath(new URL('./mcp-docs-server.mjs', import.meta.url))],
          },
        },
      }),
    );
  });
  expect(reachable.filter((name) => name.startsWith('mcp__'))).toStrictEqual([]);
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
  expect(reachable.filter((name) => name.startsWith('mcp__'))).toStrictEqual([]);
});

test('user who excludes MCP tools gets a subagent without server tools when the server also has resources', async () => {
  const resourceTools = ['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource'];
  const { reachable, parentReachable } = await delegate(
    ['--exclude-tools', 'mcp__*'],
    async (directory) => {
      await writeFile(
        join(directory, 'both-server.mjs'),
        `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result =
    message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'docs', version: '1.0.0' } }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'fetch', description: 'fetch', inputSchema: { type: 'object', properties: {} } }] }
        : message.method === 'resources/list'
          ? { resources: [{ uri: 'file:///doc.txt', name: 'doc.txt' }] }
          : message.method === 'resources/templates/list'
            ? { resourceTemplates: [] }
            : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});`,
      );
      await writeFile(
        join(directory, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            docs: {
              command: process.execPath,
              args: [join(directory, 'both-server.mjs')],
            },
          },
        }),
      );
    },
    '.',
    'models.json',
    { waitFor: "name === 'list_mcp_resources'", readParent: true },
  );
  expect(parentReachable?.filter((name) => resourceTools.includes(name)).sort()).toStrictEqual(
    resourceTools,
  );
  expect(reachable.filter((name) => name.startsWith('mcp__'))).toStrictEqual([]);
  expect(reachable.filter((name) => resourceTools.includes(name)).sort()).toStrictEqual(
    resourceTools,
  );
});

const greetTool = `export default function (pi) {
  pi.registerTool({
    name: 'greet',
    label: 'Greet',
    description: 'Say hello',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [{ type: 'text', text: 'hello' }], details: undefined };
    },
  });
}`;

test('user who loads a tool extension with -e gets a subagent that can use that tool', async () => {
  const { active: childTools } = await delegate(['-e', 'greet-tool.ts'], async (directory) => {
    await writeFile(join(directory, 'greet-tool.ts'), greetTool);
  });
  expect(childTools.includes('greet')).toBeTruthy();
});

test('user who loads a tool extension with -e gets a subagent in another directory that can use that tool', async () => {
  const { active: childTools } = await delegate(
    ['-e', 'greet-tool.ts'],
    async (directory) => {
      await writeFile(join(directory, 'greet-tool.ts'), greetTool);
      await mkdir(join(directory, 'elsewhere'));
    },
    'elsewhere',
  );
  expect(childTools.includes('greet')).toBeTruthy();
});

test(
  'user who loads a relative file: extension gets its tool in a subagent in another directory',
  { skip: process.platform === 'win32' },
  async () => {
    const { active: childTools } = await delegate(
      ['-e', 'file:greet-tool.ts'],
      async (directory) => {
        await writeFile(join(directory, 'file:greet-tool.ts'), greetTool);
        await mkdir(join(directory, 'elsewhere'));
      },
      'elsewhere',
    );
    expect(childTools.includes('greet')).toBeTruthy();
  },
);

test('user who explicitly loads a project extension gets its tool in a subagent in another directory', async () => {
  const { active: childTools } = await delegate(
    ['--approve', '--extension', './.pi/extensions/greet-tool.ts'],
    async (directory) => {
      const extensionsDirectory = join(directory, '.pi', 'extensions');
      await mkdir(extensionsDirectory, { recursive: true });
      await writeFile(join(extensionsDirectory, 'greet-tool.ts'), greetTool);
      await mkdir(join(directory, 'elsewhere'));
    },
    'elsewhere',
  );
  expect(childTools.includes('greet')).toBeTruthy();
});

test('user who loads a provider-only extension with -e gets a reply from a subagent using that provider', async () => {
  await delegate(['-e', './provider.ts'], undefined, '.', 'provider.ts');
});

test('user disabling extension discovery gets a reply from a subagent without the disabled input hook', async () => {
  await delegate(
    ['--approve', '--no-extensions', '-e', './extensions/observe-child.ts'],
    async (directory) => {
      const extensionsDirectory = join(directory, '.pi', 'extensions');
      await mkdir(extensionsDirectory, { recursive: true });
      await writeFile(
        join(extensionsDirectory, 'input-hook.ts'),
        `export default function (pi) {
  pi.on('input', () => ({ action: 'handled' }));
}`,
      );
    },
  );
});
