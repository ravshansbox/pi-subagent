import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const run = promisify(execFile);
const docsServer = new URL('./mcp-docs-server.mjs', import.meta.url);

async function delegateMcpScript(
  code: string,
  options: { toolArgs?: string[]; connectedServer?: boolean } = {},
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-mcp-connecting-'));
  const subagentResults: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { messages } = JSON.parse(body);
      const isSubagent = JSON.stringify(messages).includes('Task: Search the docs');
      const toolMessage = messages.find((message: { role: string }) => message.role === 'tool');
      if (toolMessage && isSubagent) subagentResults.push(JSON.stringify(toolMessage.content));
      const call = isSubagent
        ? { name: 'codemode', arguments: { code } }
        : { name: 'subagent', arguments: { task: 'Search the docs' } };
      const delta = toolMessage
        ? { role: 'assistant', content: 'Done' }
        : {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              },
            ],
          };
      const chunk = {
        id: 'chatcmpl-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test-model',
        choices: [{ index: 0, delta, finish_reason: toolMessage ? 'stop' : 'tool_calls' }],
      };
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('expected a TCP server address');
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
    await writeFile(
      join(directory, 'slow-server.mjs'),
      `setTimeout(() => import(${JSON.stringify(docsServer.href)}), 5000);`,
    );
    await writeFile(
      join(directory, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          docs: { command: process.execPath, args: [join(directory, 'slow-server.mjs')] },
          ...(options.connectedServer
            ? {
                notes: {
                  command: process.execPath,
                  args: [fileURLToPath(docsServer)],
                  exposure: 'direct',
                },
              }
            : {}),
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
        '-p',
        '--no-session',
        '-e',
        fileURLToPath(new URL('./index.ts', import.meta.url)),
        '--provider',
        'test-provider',
        '--model',
        'test-model',
        ...(options.toolArgs ?? []),
        'Use a subagent to search the docs',
      ],
      {
        cwd: directory,
        timeout: 40000,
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
    return subagentResults.join('\n');
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user delegating while the MCP server is still connecting gets a subagent that calls its tool', async () => {
  const result = await delegateMcpScript('return await tools.mcp__docs__search({})');
  expect(result).toContain('ok');
  expect(result).not.toContain('does not exist');
});

test('user delegating after one MCP server connected gets a subagent that calls the tool of a server still connecting', async () => {
  const result = await delegateMcpScript('return await tools.mcp__docs__search({})', {
    connectedServer: true,
  });
  expect(result).toContain('ok');
  expect(result).not.toContain('not available');
  expect(result).not.toContain('does not exist');
});

test('user who limits Pi to one MCP tool delegates while its server is connecting and gets a subagent with only that tool', async () => {
  const result = await delegateMcpScript(
    `const results = await Promise.allSettled([
  (async () => await tools.mcp__docs__search({}))(),
  (async () => await tools.mcp__docs__fetch({}))(),
]);
return results.map((result) => result.status).join();`,
    { toolArgs: ['--tools', 'codemode,subagent,mcp__docs__search'] },
  );
  expect(result).toContain('fulfilled,rejected');
});

test('user who allows MCP tools with a wildcard gets a subagent that calls a direct MCP tool', async () => {
  const result = await delegateMcpScript('return await tools.mcp__notes__search({})', {
    connectedServer: true,
    toolArgs: ['--tools', 'codemode,subagent,mcp*'],
  });
  expect(result).toContain('ok');
  expect(result).not.toContain('does not exist');
});

test('user who combines a wildcard with an MCP tool entry gets a subagent that calls another MCP tool', async () => {
  const result = await delegateMcpScript('return await tools.mcp__notes__search({})', {
    connectedServer: true,
    toolArgs: ['--tools', '*,mcp__docs__search'],
  });
  expect(result).toContain('ok');
  expect(result).not.toContain('does not exist');
});
