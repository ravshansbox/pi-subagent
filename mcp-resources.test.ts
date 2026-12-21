import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const resourceTools = ['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource'];

test('user with an MCP resources-only server gets its resource tools in a subagent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-mcp-resources-'));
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
    if (!address || typeof address === 'string') {
      throw new Error('expected a TCP server address');
    }
    expect(address.port).toBeTypeOf('number');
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
      join(directory, 'docs-resources-server.mjs'),
      `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result =
    message.method === 'initialize'
      ? { protocolVersion: message.params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: 'docs', version: '1.0.0' } }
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
            args: [join(directory, 'docs-resources-server.mjs')],
            exposure: 'codemode',
          },
        },
      }),
    );
    await mkdir(join(directory, 'extensions'), { recursive: true });
    await writeFile(
      join(directory, 'extensions', 'observe-child.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', async () => {
    const reachable = () => pi.getAllTools().filter((tool) => tool.exposure !== 'hidden').map((tool) => tool.name);
    for (let attempt = 0; attempt < 50 && !reachable().includes('list_mcp_resources'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    writeFileSync(
      \`tools-\${process.env.PI_SUBAGENT_DEPTH ?? '0'}.json\`,
      JSON.stringify({ reachable: reachable() }),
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
    const parentTools = JSON.parse(await readFile(join(directory, 'tools-0.json'), 'utf8'));
    const childTools = JSON.parse(await readFile(join(directory, 'tools-1.json'), 'utf8'));
    expect(
      parentTools.reachable.filter((name: string) => resourceTools.includes(name)).sort(),
    ).toStrictEqual(resourceTools);
    expect(
      childTools.reachable.filter((name: string) => resourceTools.includes(name)).sort(),
    ).toStrictEqual(resourceTools);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
