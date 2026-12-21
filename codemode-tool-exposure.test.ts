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

async function delegate(exposure: 'codemode' | 'deferred', delegations = 1) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-tool-exposure-'));
  let requestCount = 0;
  const server = createServer((_request, response) => {
    requestCount++;
    const first = requestCount <= delegations;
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
      join(directory, 'greet-tool.ts'),
      `export default function (pi) {
  pi.registerTool({
    name: 'greet',
    label: 'Greet',
    description: 'Say hello',
    parameters: { type: 'object', properties: {} },
    exposure: '${exposure}',
    async execute() {
      return { content: [{ type: 'text', text: 'hello' }], details: undefined };
    },
  });
}`,
    );
    await mkdir(join(directory, 'extensions'), { recursive: true });
    await writeFile(
      join(directory, 'extensions', 'observe-child.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', async () => {
    for (let attempt = 0; attempt < 50 && !pi.getAllTools().some((tool) => tool.name === 'greet'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    writeFileSync(
      \`tools-\${process.env.PI_SUBAGENT_DEPTH ?? '0'}.json\`,
      JSON.stringify({ active: pi.getActiveTools(), reachable: pi.getAllTools().map((tool) => tool.name) }),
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
        '-e',
        './greet-tool.ts',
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
    const toolsByDepth = await Promise.all(
      Array.from({ length: delegations + 1 }, async (_, depth) =>
        JSON.parse(await readFile(join(directory, `tools-${depth}.json`), 'utf8')),
      ),
    );
    return { parentTools: toolsByDepth[0], childTools: toolsByDepth[1], toolsByDepth };
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user loading a codemode-only tool extension gets a subagent that does not declare the tool directly', async () => {
  const { parentTools, childTools } = await delegate('codemode');
  expect(
    parentTools.active.includes('greet'),
    `parent tools: ${parentTools.active.join(', ')}`,
  ).toBe(false);
  expect(parentTools.reachable.includes('greet')).toBe(true);
  expect(
    childTools.active.includes('greet'),
    `subagent declared the codemode-only greet tool directly: ${childTools.active.join(', ')}`,
  ).toBe(false);
  expect(childTools.reachable.includes('greet')).toBe(true);
});

test('user loading a deferred-only tool extension gets a subagent that does not declare the tool directly', async () => {
  const { parentTools, childTools } = await delegate('deferred');
  expect(
    parentTools.active.includes('greet'),
    `parent tools: ${parentTools.active.join(', ')}`,
  ).toBe(false);
  expect(parentTools.reachable.includes('greet')).toBe(true);
  expect(
    childTools.active.includes('greet'),
    `subagent declared the deferred-only greet tool directly: ${childTools.active.join(', ')}`,
  ).toBe(false);
  expect(childTools.reachable.includes('greet')).toBe(true);
});

test('user loading a codemode-only tool extension gets a max-depth descendant that does not declare the tool directly', async () => {
  const { toolsByDepth } = await delegate('codemode', 2);
  const descendantTools = toolsByDepth[2];
  expect(
    descendantTools.active.includes('greet'),
    `max-depth subagent declared the codemode-only greet tool directly: ${descendantTools.active.join(', ')}`,
  ).toBe(false);
  expect(descendantTools.reachable.includes('greet')).toBe(true);
});
