import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

const standalonePi = process.env['PI_STANDALONE_BINARY'];
const command = 'echo "command-ran ${BUN_BE_BUN-unset} ${FROM_DOTENV-unset}"';

test(
  'user of a Pi executable that needs BUN_BE_BUN to evaluate scripts runs a background_bash command and sees it exit with code 0 without BUN_BE_BUN',
  { skip: process.platform === 'win32', timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-bun-runtime-'));
    const executable = join(directory, 'pi');
    const nodePath = process.execPath;
    const tools = new Map<string, any>();
    const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    extension({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      sendMessage: () => {},
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        (handlers[event] ??= []).push(handler);
      },
      getSettings: () => ({}),
      getActiveTools: () => ['background_bash'],
      getAllTools: () => [{ name: 'background_bash', exposure: 'direct' }],
    } as unknown as ExtensionAPI);
    try {
      await writeFile(
        executable,
        [
          '#!/bin/sh',
          'if [ "${BUN_BE_BUN-}" != 1 ]; then echo "Error: Failed to load extension"; exit 1; fi',
          `exec '${nodePath}' "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      process.execPath = executable;
      const result = await tools
        .get('background_bash')
        .execute('1', { command }, undefined, undefined, {
          cwd: directory,
          hasUI: false,
          mode: 'print',
          model: { provider: 'p', id: 'm', contextWindow: 1000 },
          thinkingLevel: 'off',
          isProjectTrusted: () => true,
        });
      const text: string = result.content[0]?.text ?? '';
      const log = await readFile(text.match(/Output: (.*output\.log)/)![1]!, 'utf8');
      expect({ text, log }).toEqual({
        text: expect.stringContaining('exited with code 0'),
        log: 'command-ran unset unset\n',
      });
    } finally {
      process.execPath = nodePath;
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user of the standalone Pi binary running a background_bash command in a project with .env and bunfig.toml sees it exit with code 0 without BUN_BE_BUN, .env variables or preload output',
  { skip: !standalonePi || process.platform === 'win32', timeout: 60000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-standalone-bash-'));
    let requests = 0;
    let toolResultRequest = '';
    const server = createServer(async (request, response) => {
      const first = ++requests === 1;
      let body = '';
      for await (const part of request.setEncoding('utf8')) body += part;
      if (!first) toolResultRequest = body;
      const delta = first
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_command',
                type: 'function',
                function: { name: 'background_bash', arguments: JSON.stringify({ command }) },
              },
            ],
          }
        : { role: 'assistant', content: 'done' };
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
      await writeFile(join(directory, '.env'), 'FROM_DOTENV=leaked\n');
      await writeFile(join(directory, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
      await writeFile(join(directory, 'preload.js'), 'console.log("preload ran");\n');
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
      const pi = spawn(
        standalonePi!,
        [
          '--mode',
          'json',
          '-p',
          '--no-session',
          '-e',
          fileURLToPath(new URL('./index.ts', import.meta.url)),
          '--provider',
          'test-provider',
          '--model',
          'test-model',
          'Run the command',
        ],
        {
          cwd: directory,
          stdio: 'ignore',
          env: {
            PATH: process.env['PATH'],
            HOME: directory,
            PI_CODING_AGENT_DIR: directory,
            PI_OFFLINE: '1',
          },
        },
      );
      const exited = once(pi, 'exit');
      try {
        await expect
          .poll(() => toolResultRequest, { timeout: 30000 })
          .toContain('Background command job 1');
        const messages = JSON.parse(toolResultRequest).messages as {
          role: string;
          content: string;
        }[];
        const result = messages.find((message) => message.role === 'tool')!.content;
        const log = await readFile(result.match(/Output: (.*output\.log)/)![1]!, 'utf8');
        expect({ result, log }).toEqual({
          result: expect.stringContaining('exited with code 0'),
          log: 'command-ran unset unset\n',
        });
      } finally {
        pi.kill('SIGKILL');
        await exited;
      }
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
