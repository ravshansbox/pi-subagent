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

async function delegate(
  directory: string,
  skillArgs: string[],
  options: { noSkills?: boolean; subagentCwd?: string } = {},
) {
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
                arguments: JSON.stringify({
                  task: 'Say hello',
                  ...(options.subagentCwd === undefined ? {} : { cwd: options.subagentCwd }),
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
    const promptPrefix = join(directory, 'prompt-');
    await writeFile(
      join(directory, 'observe.ts'),
      `import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('before_agent_start', (event) => {
    writeFileSync(
      ${JSON.stringify(promptPrefix)} + (process.env.PI_SUBAGENT_DEPTH ?? '0') + '.json',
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
        ...(options.noSkills ? ['--no-skills'] : []),
        ...skillArgs.flatMap((skill) => ['--skill', skill]),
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
      parentPrompt: JSON.parse(await readFile(`${promptPrefix}0.json`, 'utf8'))
        .systemPrompt as string,
      subagentPrompt: JSON.parse(await readFile(`${promptPrefix}1.json`, 'utf8'))
        .systemPrompt as string,
    };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const skillFile = (marker: string) =>
  `---\nname: ${marker.toLowerCase()}\ndescription: ${marker}\n---\nbody`;

test(
  'user loading an explicit skill gets a subagent that has the skill',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-explicit-skill-'));
    try {
      await mkdir(join(directory, 'custom-skills', 'explicit-skill'), { recursive: true });
      await writeFile(
        join(directory, 'custom-skills', 'explicit-skill', 'SKILL.md'),
        skillFile('EXPLICIT_SKILL_MARKER'),
      );
      const { parentPrompt, subagentPrompt } = await delegate(directory, [
        './custom-skills/explicit-skill',
      ]);
      expect(parentPrompt.includes('EXPLICIT_SKILL_MARKER')).toBe(true);
      expect(
        subagentPrompt.includes('EXPLICIT_SKILL_MARKER'),
        'subagent did not load the explicit skill passed to the parent',
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user disabling skill discovery with an explicit skill gets a subagent that has the skill',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-explicit-skill-'));
    try {
      await mkdir(join(directory, 'custom-skills', 'explicit-skill'), { recursive: true });
      await writeFile(
        join(directory, 'custom-skills', 'explicit-skill', 'SKILL.md'),
        skillFile('EXPLICIT_SKILL_MARKER'),
      );
      const { parentPrompt, subagentPrompt } = await delegate(
        directory,
        ['./custom-skills/explicit-skill'],
        { noSkills: true },
      );
      expect(parentPrompt.includes('EXPLICIT_SKILL_MARKER')).toBe(true);
      expect(
        subagentPrompt.includes('EXPLICIT_SKILL_MARKER'),
        'subagent did not load the explicit skill when skill discovery was disabled',
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user loading relative and home explicit skills gets a subagent in another directory that has them',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pi-subagent-explicit-skill-'));
    try {
      await mkdir(join(directory, 'custom-skills', 'relative-skill'), { recursive: true });
      await writeFile(
        join(directory, 'custom-skills', 'relative-skill', 'SKILL.md'),
        skillFile('RELATIVE_SKILL_MARKER'),
      );
      await mkdir(join(directory, 'home-skills', 'home-skill'), { recursive: true });
      await writeFile(
        join(directory, 'home-skills', 'home-skill', 'SKILL.md'),
        skillFile('HOME_SKILL_MARKER'),
      );
      await mkdir(join(directory, 'other-directory'), { recursive: true });
      const { parentPrompt, subagentPrompt } = await delegate(
        directory,
        ['./custom-skills/relative-skill', '~/home-skills/home-skill'],
        { subagentCwd: 'other-directory' },
      );
      expect(parentPrompt.includes('RELATIVE_SKILL_MARKER')).toBe(true);
      expect(parentPrompt.includes('HOME_SKILL_MARKER')).toBe(true);
      expect(
        subagentPrompt.includes('RELATIVE_SKILL_MARKER'),
        'subagent in another directory did not load the relative explicit skill',
      ).toBe(true);
      expect(
        subagentPrompt.includes('HOME_SKILL_MARKER'),
        'subagent in another directory did not load the home explicit skill',
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
