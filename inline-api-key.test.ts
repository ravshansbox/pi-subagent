import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const inlineKey = 'test-inline-key';

async function delegate(override: Record<string, string> = {}, managedInstall = false) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-inline-key-'));
  const requests: { url: string | undefined; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    const first = requests.length === 1;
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
                arguments: JSON.stringify({ task: 'Say hello', ...override }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Hello from the model' };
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
    const baseUrl = `http://127.0.0.1:${address.port}`;
    await writeFile(
      join(directory, 'models.json'),
      JSON.stringify({
        providers: {
          'test-provider': {
            baseUrl: `${baseUrl}/original`,
            api: 'openai-completions',
            models: [{ id: 'test-model' }],
          },
          'other-provider': {
            baseUrl: `${baseUrl}/other`,
            api: 'openai-completions',
            apiKey: '$OTHER_PROVIDER_KEY',
            models: [{ id: 'test-model' }],
          },
          'TEST-PROVIDER': {
            baseUrl: `${baseUrl}/distinct`,
            api: 'openai-completions',
            apiKey: '$OTHER_PROVIDER_KEY',
            models: [{ id: 'distinct-model' }],
          },
        },
      }),
    );
    await mkdir(join(directory, 'extensions'));
    await writeFile(
      join(directory, 'extensions', 'observe-child.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('session_start', () => {
    if (process.env.PI_SUBAGENT_DEPTH === '1') {
      writeFileSync('child-args.json', JSON.stringify([...process.execArgv, ...process.argv]));
    }
  });
}`,
    );
    const cli = fileURLToPath(
      new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent')),
    );
    let extension = fileURLToPath(new URL('./index.ts', import.meta.url));
    if (managedInstall) {
      const packageDirectory = join(
        directory,
        'npm',
        'node_modules',
        '@ravshansbox',
        'pi-subagent',
      );
      await mkdir(packageDirectory, { recursive: true });
      for (const file of ['package.json', 'index.ts', 'run-pi.mjs']) {
        await copyFile(new URL(`./${file}`, import.meta.url), join(packageDirectory, file));
      }
      extension = join(packageDirectory, 'index.ts');
    }
    const parent = run(
      process.execPath,
      [
        cli,
        '--mode',
        'json',
        '--no-session',
        '-e',
        extension,
        '--provider',
        'test-provider',
        '--model',
        'test-model',
        '--api-key',
        inlineKey,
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
          OTHER_PROVIDER_KEY:
            override['provider'] === 'other-provider' || override['model'] === 'distinct-model'
              ? 'test-other-key'
              : undefined,
        },
      },
    );
    parent.child.stdin?.end();
    const { stdout, stderr } = await parent;
    expect(requests[0]?.authorization, 'the parent authenticated').toBe(`Bearer ${inlineKey}`);
    const result = stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.type === 'tool_execution_end' && event.toolName === 'subagent');
    expect(result).toBeTruthy();
    expect(result.result.content[0].text, stderr).toBe('Hello from the model');
    const childArgs = await readFile(join(directory, 'child-args.json'), 'utf8');
    const savedCredentials = await readFile(join(directory, 'auth.json'), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      },
    );
    for (const text of [stdout, stderr, childArgs, savedCredentials]) {
      expect(!text.includes(inlineKey)).toBeTruthy();
    }
    return requests[1];
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('user delegating with an inline API key receives the subagent reply', async () => {
  expect(await delegate()).toStrictEqual({
    url: '/original/chat/completions',
    authorization: `Bearer ${inlineKey}`,
  });
});

test('user delegating from a managed installation receives the subagent reply with the inline key', async () => {
  expect(await delegate({}, true)).toStrictEqual({
    url: '/original/chat/completions',
    authorization: `Bearer ${inlineKey}`,
  });
});

test('user delegating with an upper-case provider override receives the subagent reply with the inline key', async () => {
  expect(await delegate({ provider: 'TEST-PROVIDER', model: 'test-model' })).toStrictEqual({
    url: '/original/chat/completions',
    authorization: `Bearer ${inlineKey}`,
  });
});

test('user delegating to another provider receives a reply using only that provider’s key', async () => {
  expect(await delegate({ provider: 'other-provider', model: 'test-model' })).toStrictEqual({
    url: '/other/chat/completions',
    authorization: 'Bearer test-other-key',
  });
});

test('user delegating to a provider whose name differs only in case receives a reply using only that provider’s key', async () => {
  expect(await delegate({ provider: 'TEST-PROVIDER', model: 'distinct-model' })).toStrictEqual({
    url: '/distinct/chat/completions',
    authorization: 'Bearer test-other-key',
  });
});
