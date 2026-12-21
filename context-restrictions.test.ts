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

test(
  'user disabling context files and skills for Pi gets a subagent without them',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-content-'));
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
                id: 'call_subagent',
                type: 'function',
                function: {
                  name: 'subagent',
                  arguments: JSON.stringify({ task: 'Say hello' }),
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
      await writeFile(join(directory, 'AGENTS.md'), 'DISABLED_CONTEXT_MARKER');
      await mkdir(join(directory, '.pi', 'skills', 'secret-skill'), { recursive: true });
      await writeFile(
        join(directory, '.pi', 'skills', 'secret-skill', 'SKILL.md'),
        '---\nname: secret-skill\ndescription: DISABLED_SKILL_MARKER\n---\nbody',
      );
      await writeFile(
        join(directory, 'observe.ts'),
        `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', (event) => {
    writeFileSync(
      'prompt-' + (process.env.PI_SUBAGENT_DEPTH ?? '0') + '.json',
      JSON.stringify({ systemPrompt: event.systemPrompt }),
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
          '--no-context-files',
          '--no-skills',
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
      const prompts = [
        JSON.parse(await readFile(join(directory, 'prompt-0.json'), 'utf8')).systemPrompt as string,
        JSON.parse(await readFile(join(directory, 'prompt-1.json'), 'utf8')).systemPrompt as string,
      ];
      expect(prompts[0]?.includes('DISABLED_CONTEXT_MARKER')).toBe(false);
      expect(prompts[0]?.includes('DISABLED_SKILL_MARKER')).toBe(false);
      expect(
        prompts[1]?.includes('DISABLED_CONTEXT_MARKER'),
        'subagent loaded a context file disabled in the parent',
      ).toBe(false);
      expect(
        prompts[1]?.includes('DISABLED_SKILL_MARKER'),
        'subagent loaded a skill disabled in the parent',
      ).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
