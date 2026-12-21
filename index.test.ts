import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

type Tool = {
  name: string;
  description: string;
  parameters: { properties: Record<string, unknown> };
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: { content: { text: string }[] }) => void) | undefined,
    ctx: unknown,
  ) => Promise<{
    content: { type: string; text: string }[];
    details?: unknown;
    isError?: boolean;
  }>;
  renderCall: (args: unknown, theme: unknown) => { render: (width: number) => string[] };
  renderResult: (
    result: unknown,
    options: { expanded: boolean },
    theme: unknown,
  ) => { render: (width: number) => string[] };
};

const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-test-'));
const argsFile = path.join(binDir, 'args.jsonl');
const pidFile = path.join(binDir, 'pid');
const envFile = path.join(binDir, 'env.jsonl');
const cwdFile = path.join(binDir, 'cwd');
const childPidFile = path.join(binDir, 'child-pid');
const nestedDir = path.join(binDir, 'nested');
fs.mkdirSync(nestedDir);
fs.writeFileSync(
  path.join(binDir, 'pi'),
  `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const stdinTask = fs.readFileSync(0, 'utf8');
const task = stdinTask || args[args.length - 1] || '';
if (task.includes('ignore-term')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (task.includes('hold-term')) {
  process.on('SIGTERM', () => {
    const wait = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(binDir)} + '/release-hold')) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 20);
  });
}
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ args, task: stdinTask }) + '\\n');
fs.appendFileSync(${JSON.stringify(cwdFile)}, process.cwd() + '\\n');
fs.appendFileSync(
  ${JSON.stringify(envFile)},
  JSON.stringify({
    depth: process.env.PI_SUBAGENT_DEPTH,
    maxDepth: process.env.PI_SUBAGENT_MAX_DEPTH,
  }) + '\\n',
);
if (task.includes('spawn-child')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    detached: task.includes('detached-child'),
  });
  fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
}
if (task.includes('hang')) {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
}
if (task.includes('big-stderr')) process.stderr.write('e'.repeat(200000));
if (task.includes('blank-error')) process.stderr.write('startup failed\\nmissing config');
if (task.includes('explicit-error')) process.stderr.write('unrelated warning');
if (task.includes('length-stderr')) process.stderr.write('startup warning');
if (task.includes('crash')) process.kill(process.pid, 'SIGKILL');
const message = {
  role: 'assistant',
  content: task.includes('two-parts')
    ? [{ type: 'text', text: 'part 1' }, { type: 'text', text: 'part 2' }]
    : task.includes('huge-output')
      ? [{ type: 'text', text: 'z'.repeat(1048575) }]
      : [{ type: 'text', text: task.includes('big-emoji') ? 'a' + '😀'.repeat(20000) : task.includes('length-stderr') ? 'partial answer' : 'done: ' + task }],
  usage: task.includes('cached')
    ? { input: 50, output: 1, cacheRead: 30, cacheWrite: 20, totalTokens: 101, cost: { total: 0 } }
    : { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  stopReason:
    task.includes('blank-error') || task.includes('explicit-error') || task.includes('stop-error')
      ? 'error'
      : task.includes('stop-length') || task.includes('length-stderr')
        ? 'length'
        : 'stop',
  ...(task.includes('blank-error')
    ? { errorMessage: ' \\n' }
    : task.includes('explicit-error')
      ? { errorMessage: 'explicit failure' }
      : task.includes('stop-error')
        ? { errorMessage: 'worker failed' }
        : {}),
};
const line = Buffer.from(JSON.stringify({ type: 'message_end', message }) + '\\n');
if (task.includes('split-utf8')) {
  const cut = line.indexOf(Buffer.from('é')) + 1;
  process.stdout.write(line.subarray(0, cut), () => {
    setTimeout(() => process.stdout.write(line.subarray(cut)), 50);
  });
} else {
  process.stdout.write(line);
}
if (task.includes('finishes-successfully')) {
  process.stdout.write(JSON.stringify({ type: 'noop', marker: 'shutdown-race-marker' }));
}
const gate = task.match(/^Task: gated-(\\d+)(?: exit-fail| stop-error)?$/)?.[1];
if (gate) {
  const interval = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(binDir)} + '/release-' + gate)) clearInterval(interval);
  }, 20);
}
if (task.includes('exit-fail') || task.includes('blank-error') || task.includes('explicit-error'))
  process.exitCode = 1;
`,
  { mode: 0o755 },
);
process.env['PATH'] = `${binDir}${path.delimiter}${process.env['PATH']}`;
delete process.env['PI_SUBAGENT_DEPTH'];
delete process.env['PI_SUBAGENT_MAX_DEPTH'];
process.argv[1] = path.join(binDir, 'missing');

const ctx = {
  cwd: binDir,
  hasUI: false,
  model: { provider: 'anthropic', id: 'claude-opus-5-5', contextWindow: 200000 },
  thinkingLevel: 'medium',
  mode: 'tui',
  isProjectTrusted: () => true,
};

type SentMessage = {
  message: { customType: string; content: string; display: boolean };
  options: unknown;
};

function loadExtension(settings: Record<string, unknown> = {}) {
  const tools = new Map<string, Tool>();
  const sent: SentMessage[] = [];
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = {
    registerTool: (t: Tool) => {
      tools.set(t.name, t);
    },
    sendMessage: (message: SentMessage['message'], options: unknown) => {
      sent.push({ message, options });
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      (handlers[event] ??= []).push(handler);
    },
    getSettings: () => settings,
    getActiveTools: () => ['read', 'bash', 'edit', 'write', 'subagent'],
    getAllTools: () =>
      ['read', 'bash', 'edit', 'write', 'subagent'].map((name) => ({ name, exposure: 'direct' })),
  } as unknown as ExtensionAPI;
  extension(pi);
  const tool = tools.get('subagent');
  assert.ok(tool);
  return { tool, tools, sent, handlers };
}

function getTool(): Tool {
  return loadExtension().tool;
}

function getToolWithCliArgs(cliArgs: string[]): Tool {
  const originalArgv = process.argv;
  process.argv = [originalArgv[0] ?? '', originalArgv[1] ?? '', ...cliArgs];
  try {
    return getTool();
  } finally {
    process.argv = originalArgv;
  }
}

function getNamedTool(name: string): Tool {
  const tool = loadExtension().tools.get(name);
  assert.ok(tool);
  return tool;
}

function registersTool(): boolean {
  let registered = false;
  const pi = {
    registerTool: () => {
      registered = true;
    },
    on: () => {},
  } as unknown as ExtensionAPI;
  extension(pi);
  return registered;
}

function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function childEnvs(): { depth?: string; maxDepth?: string }[] {
  return fs
    .readFileSync(envFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function readPid(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!/^[1-9]\d*$/.test(text)) return undefined;
    const pid = Number(text);
    return Number.isSafeInteger(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function waitForPid(file: string): Promise<number> {
  let pid: number | undefined;
  await waitFor(() => {
    pid = readPid(file);
    return pid !== undefined;
  });
  return pid!;
}

function killPid(pid: number | undefined) {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The process may already have stopped.
  }
}

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };

function renderResults(
  mode: string,
  results: Record<string, unknown>[],
  expanded = false,
): string[] {
  const details = {
    mode,
    results: results.map((result) => ({
      label: 'step 1',
      task: 't',
      step: 1,
      stderr: '',
      usage: emptyUsage,
      ...result,
    })),
  };
  return getTool()
    .renderResult({ content: [], details }, { expanded }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
}

function renderResult(mode: string, result: Record<string, unknown>, expanded = false): string {
  return renderResults(mode, [result], expanded).join('\n');
}

const longTask = `${'review the repository '.repeat(10)}end`;

function renderCall(args: Record<string, unknown>, width: number): string[] {
  return getTool()
    .renderCall(args, plainTheme)
    .render(width)
    .map((line) => stripVTControlCharacters(line).trimEnd());
}

for (const [mode, args] of [
  ['parallel', { tasks: [{ task: longTask }, { task: longTask }] }],
  ['chain', { chain: [{ task: longTask }, { task: longTask }] }],
  ['single', { task: longTask }],
] as const) {
  test(`user starting a ${mode} subagent sees task previews that fill the terminal width`, () => {
    const previews = renderCall(args, 100).filter((line) => line.includes('review'));

    assert.ok(previews.length > 0);
    for (const line of previews) {
      assert.ok(line.length > 90, `preview too short: ${line}`);
      assert.ok(line.length <= 100, `preview too long: ${line}`);
    }
  });
}

test('user starting parallel subagents sees dim ellipses on the tool background', () => {
  const theme = {
    ...plainTheme,
    fg: (colour: string, text: string) => (colour === 'dim' ? `\x1b[90m${text}\x1b[39m` : text),
  };
  const [, ...previews] = getTool()
    .renderCall({ tasks: [{ task: longTask }, { task: longTask }] }, theme)
    .render(40);

  assert.equal(previews.length, 2);
  for (const preview of previews) {
    const text = stripVTControlCharacters(preview);
    assert.match(text, /^  review.*\.\.\.$/);
    assert.equal(preview, `  ${theme.fg('dim', text.slice(2))}`);
  }
});

const usedUsage = { input: 1200, output: 300, cacheRead: 1200, cacheWrite: 300, turns: 2 };

function messagesWith(...paths: string[]) {
  const toolCalls = paths.map((p) => ({ type: 'toolCall', name: 'read', arguments: { path: p } }));
  return [{ role: 'assistant', content: [{ type: 'text', text: 'line 1\nline 2' }, ...toolCalls] }];
}

function childCalls(): { args: string[]; task: string }[] {
  return fs
    .readFileSync(argsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; task: string });
}

function childArgs(): string[][] {
  return childCalls().map((call) => call.args);
}

function modelRegistryWithFailingKey(onBadKey: () => Promise<never>) {
  const models = [
    { provider: 'good', id: 'model' },
    { provider: 'bad', id: 'model' },
  ];
  return {
    find: () => undefined,
    getAll: () => models,
    getProviderAuthStatus: (provider: string) => ({
      source: provider === 'bad' ? 'runtime' : 'memory',
    }),
    getApiKeyForProvider: (provider: string) =>
      provider === 'bad' ? onBadKey() : Promise.resolve('key'),
  };
}

const inherited = ['--provider', 'anthropic', '--model', 'claude-opus-5-5', '--thinking', 'medium'];

function assertInherits(args: string[]) {
  const start = args.indexOf('--provider');
  assert.deepEqual(args.slice(start, start + inherited.length), inherited);
  assert.ok(!args.includes('--append-system-prompt'));
}

beforeEach(() => {
  fs.rmSync(argsFile, { force: true });
  fs.rmSync(pidFile, { force: true });
  fs.rmSync(childPidFile, { force: true });
  fs.rmSync(envFile, { force: true });
  fs.rmSync(cwdFile, { force: true });
  for (const name of fs.readdirSync(binDir))
    if (name.startsWith('release-')) fs.rmSync(path.join(binDir, name), { force: true });
});

test('passes the parent provider, model and thinking level to a single subagent', async () => {
  const result = await getTool().execute('1', { task: 'find bugs' }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0]?.text, 'done: Task: find bugs');
  const calls = childArgs();
  assert.equal(calls.length, 1);
  assertInherits(calls[0]!);
});

test('passes the parent provider, model and thinking level to parallel subagents', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'one' }, { task: 'two' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0]?.text ?? '', /^Parallel: 2\/2 succeeded/);
  const calls = childArgs();
  assert.equal(calls.length, 2);
  for (const args of calls) assertInherits(args);
});

test('passes the parent provider, model and thinking level to chained subagents', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'after {previous}' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.content[0]?.text, 'done: Task: after done: Task: one');
  const calls = childArgs();
  assert.equal(calls.length, 2);
  for (const args of calls) assertInherits(args);
});

test('parent disabling context files, skills, prompt templates and themes gives subagents the same restrictions', async () => {
  const tool = getToolWithCliArgs([
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
  ]);
  const result = await tool.execute('1', { task: 'find bugs' }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined);
  const args = childArgs()[0]!;
  assert.ok(args.includes('--no-context-files'));
  assert.ok(args.includes('--no-skills'));
  assert.ok(args.includes('--no-prompt-templates'));
  assert.ok(args.includes('--no-themes'));
});

test('denying project trust in the parent makes a same-cwd subagent skip project resources', async () => {
  const untrustedCtx = { ...ctx, isProjectTrusted: () => false };
  await getTool().execute('1', { task: 'find bugs' }, undefined, undefined, untrustedCtx);
  const args = childArgs()[0]!;
  assert.ok(args.includes('--no-approve'));
  assert.ok(!args.includes('--approve'));
});

test('granting project trust in the parent lets a same-cwd subagent load project resources', async () => {
  await getTool().execute('1', { task: 'find bugs' }, undefined, undefined, ctx);
  const args = childArgs()[0]!;
  assert.ok(args.includes('--approve'));
  assert.ok(!args.includes('--no-approve'));
});

test('a subagent with a relative cwd resolves it against the session directory', async () => {
  await getTool().execute('1', { task: 'find bugs', cwd: 'nested' }, undefined, undefined, ctx);
  const cwds = fs.readFileSync(cwdFile, 'utf8').trim().split('\n');
  assert.deepEqual(cwds, [fs.realpathSync(nestedDir)]);
});

test('user delegating with a cwd under ~ gets a subagent that runs in that home folder', async () => {
  const result = await withEnv({ HOME: binDir }, () =>
    getTool().execute('1', { task: 'find bugs', cwd: '~/nested' }, undefined, undefined, {
      ...ctx,
      cwd: os.tmpdir(),
    }),
  );
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const cwds = fs.readFileSync(cwdFile, 'utf8').trim().split('\n');
  assert.deepEqual(cwds, [fs.realpathSync(nestedDir)]);
});

test('a subagent in another cwd never receives the parent project trust decision', async () => {
  await getTool().execute('1', { task: 'find bugs', cwd: os.tmpdir() }, undefined, undefined, ctx);
  const args = childArgs()[0]!;
  assert.ok(!args.includes('--approve'));
  assert.ok(!args.includes('--no-approve'));
});

test('passes a per-subagent provider, model and thinking level to a single subagent', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'find bugs', provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(childArgs()[0]!.slice(4, 10), [
    '--provider',
    'openai',
    '--model',
    'gpt-5',
    '--thinking',
    'high',
  ]);
});

test('applies a top-level provider, model and thinking level to parallel subagents', async () => {
  await getTool().execute(
    '1',
    {
      tasks: [{ task: 'one' }, { task: 'two' }],
      provider: 'openai',
      model: 'gpt-5',
      thinkingLevel: 'low',
    },
    undefined,
    undefined,
    ctx,
  );
  for (const args of childArgs())
    assert.deepEqual(args.slice(4, 10), [
      '--provider',
      'openai',
      '--model',
      'gpt-5',
      '--thinking',
      'low',
    ]);
});

test('applies a top-level provider, model and thinking level to chained subagents', async () => {
  await getTool().execute(
    '1',
    {
      chain: [{ task: 'one' }, { task: 'after {previous}' }],
      provider: 'openai',
      model: 'gpt-5',
      thinkingLevel: 'low',
    },
    undefined,
    undefined,
    ctx,
  );
  for (const args of childArgs())
    assert.deepEqual(args.slice(4, 10), [
      '--provider',
      'openai',
      '--model',
      'gpt-5',
      '--thinking',
      'low',
    ]);
});

test('lets each parallel task override the top-level provider, model and thinking level', async () => {
  await getTool().execute(
    '1',
    {
      tasks: [
        { task: 'one', thinkingLevel: 'high' },
        { task: 'two', provider: 'google', model: 'gemini-3' },
      ],
      provider: 'openai',
      model: 'gpt-5',
      thinkingLevel: 'low',
    },
    undefined,
    undefined,
    ctx,
  );
  const calls = childCalls();
  const first = calls.find((call) => call.task === 'Task: one')?.args;
  const second = calls.find((call) => call.task === 'Task: two')?.args;
  assert.ok(first);
  assert.ok(second);
  assert.deepEqual(first.slice(4, 10), [
    '--provider',
    'openai',
    '--model',
    'gpt-5',
    '--thinking',
    'high',
  ]);
  assert.deepEqual(second.slice(4, 10), [
    '--provider',
    'google',
    '--model',
    'gemini-3',
    '--thinking',
    'low',
  ]);
});

test('lets each chain step override the top-level provider, model and thinking level', async () => {
  await getTool().execute(
    '1',
    {
      chain: [
        { task: 'one', thinkingLevel: 'high' },
        { task: 'after {previous}', provider: 'google', model: 'gemini-3' },
      ],
      provider: 'openai',
      model: 'gpt-5',
      thinkingLevel: 'low',
    },
    undefined,
    undefined,
    ctx,
  );
  const calls = childArgs();
  assert.deepEqual(calls[0]!.slice(4, 10), [
    '--provider',
    'openai',
    '--model',
    'gpt-5',
    '--thinking',
    'high',
  ]);
  assert.deepEqual(calls[1]!.slice(4, 10), [
    '--provider',
    'google',
    '--model',
    'gemini-3',
    '--thinking',
    'low',
  ]);
});

test('rejects a provider without a model and starts no subagent', async () => {
  const tool = getTool();
  const topLevel = await tool.execute(
    '1',
    { task: 'one', provider: 'openai' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(topLevel.isError, true);
  assert.match(topLevel.content[0]?.text ?? '', /provider and model must be provided together/i);
  assert.equal(fs.existsSync(argsFile), false);
  const item = await tool.execute(
    '1',
    { tasks: [{ task: 'one', model: 'gpt-5' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(item.isError, true);
  assert.match(item.content[0]?.text ?? '', /provider and model must be provided together/i);
  assert.equal(fs.existsSync(argsFile), false);
  const step = await tool.execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'two', provider: 'openai' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(step.isError, true);
  assert.match(step.content[0]?.text ?? '', /provider and model must be provided together/i);
  assert.equal(fs.existsSync(argsFile), false);
});

test('user running a subagent when model resolution fails sees a clear error naming the cause', async () => {
  const modelRegistry = {
    find: () => undefined,
    getAll: () => {
      throw new TypeError('model registry is unavailable');
    },
  };
  await assert.rejects(
    getTool().execute(
      '1',
      { task: 'one', provider: 'openai', model: 'gpt-5' },
      undefined,
      undefined,
      { ...ctx, modelRegistry },
    ),
    /Could not resolve model openai\/gpt-5 for subagent credentials: model registry is unavailable/,
  );
});

test('shows the overridden model context window and thinking level', async () => {
  const tool = getTool();
  const modelRegistry = {
    find: (provider: string, model: string) =>
      provider === 'openai' && model === 'gpt-5'
        ? { contextWindow: 100000, reasoning: true }
        : undefined,
  };
  const result = await tool.execute(
    '1',
    { task: 'find bugs', provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' },
    undefined,
    undefined,
    { ...ctx, modelRegistry },
  );
  const lines = tool
    .renderResult(result, { expanded: false }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
  assert.deepEqual(lines, ['done subagent • gpt-5:high • 0%/100k • 1 turn']);
});

test('inserts previous output literally in chained tasks', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: "costs $& and $'" }, { task: 'after {previous}' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.content[0]?.text, "done: Task: after done: Task: costs $& and $'");
});

test('keeps multi-byte characters split across output chunks', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'split-utf8 café' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.content[0]?.text, 'done: Task: split-utf8 café');
});

test('returns every text part of the final reply', async () => {
  const result = await getTool().execute('1', { task: 'two-parts' }, undefined, undefined, ctx);
  assert.equal(result.content[0]?.text, 'part 1\n\npart 2');
});

test('reports a subagent killed by a signal as failed', async () => {
  const result = await getTool().execute('1', { task: 'crash' }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
});

test('labels a failed single subagent without its normal stop reason', async () => {
  const result = await getTool().execute('1', { task: 'exit-fail' }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /^Agent failed: /);
});

test('user running a failed single subagent with a blank error message sees its stderr', async () => {
  const result = await getTool().execute('1', { task: 'blank-error' }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, 'Agent error: startup failed\nmissing config');
});

test('user running a failed chain step with a blank error message sees its stderr', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'blank-error' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, 'Chain stopped at step 2: startup failed\nmissing config');
});

test('user running a failed parallel task with a blank error message sees its stderr', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'blank-error' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(
    result.content[0]?.text ?? '',
    /### \[task 1\] failed \(error\)\n\nstartup failed\nmissing config/,
  );
});

test('user receiving a failed background follow-up from a subagent with a blank error message sees its stderr', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute('1', { task: 'blank-error', background: true }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.equal(
    sent[0]!.message.content,
    'Background subagent job 1 failed:\n\nAgent error: startup failed\nmissing config',
  );
});

test('user running a failed single subagent with an explicit error message sees it instead of stderr', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'explicit-error' },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, 'Agent error: explicit failure');
});

test('reports invalid parameters as an error', async () => {
  const tool = getTool();
  const noMode = await tool.execute('1', {}, undefined, undefined, ctx);
  assert.equal(noMode.isError, true);
  const tasks = Array.from({ length: 9 }, () => ({ task: 'one' }));
  const tooMany = await tool.execute('1', { tasks }, undefined, undefined, ctx);
  assert.equal(tooMany.isError, true);
});

test('reports why a subagent could not start', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'one', cwd: path.join(binDir, 'missing-dir') },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /ENOENT/);
});

test('user running a parallel batch where every task fails sees an error', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'exit-fail' }, { task: 'crash' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /Parallel: 0\/2 succeeded/);
});

test('a chain stops at a step cut off by the output token limit', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'stop-length' }, { task: 'after {previous}' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /^Chain stopped at step 1: /);
  assert.equal(childCalls().length, 1);
});

test('a chain that fails at step 2 stops, reports the step and skips later steps', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'exit-fail' }, { task: 'three' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /^Chain stopped at step 2: /);
  const calls = childCalls();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => !call.task.includes('three')));
});

test('delivers a background subagent cut off by the output token limit as failed', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute('1', { task: 'stop-length', background: true }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /^Background subagent job 1 failed:\n\nAgent length: /);
});

test('user running a length-stopped single subagent with stderr sees its partial output', async () => {
  const result = await getTool().execute('1', { task: 'length-stderr' }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, 'Agent length: partial answer');
});

for (const [mode, params, heading] of [
  ['single', { task: 'length-stderr' }, 'failed subagent'],
  ['parallel', { tasks: [{ task: 'length-stderr' }] }, '─── task 1 failed'],
  ['chain', { chain: [{ task: 'length-stderr' }] }, '─── Step 1 failed'],
] as const) {
  test(`user expanding a length-stopped ${mode} subagent with stderr sees its partial output without the stderr error`, async () => {
    const tool = getTool();
    const result = await tool.execute('1', params, undefined, undefined, ctx);
    const expanded = tool
      .renderResult(result, { expanded: true }, plainTheme)
      .render(200)
      .map((line) => line.trimEnd());
    assert.ok(
      expanded.some((line) => line.startsWith(heading)),
      expanded.join('\n'),
    );
    assert.equal(
      expanded.some((line) => line.includes('startup warning')),
      false,
      expanded.join('\n'),
    );
    assert.ok(
      expanded.some((line) => line.includes('partial answer')),
      expanded.join('\n'),
    );
  });
}

test('user running a chain stopped by the output limit with stderr sees the partial output', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'length-stderr' }, { task: 'after {previous}' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, 'Chain stopped at step 1: partial answer');
});

test('user running a parallel task stopped by the output limit with stderr sees its partial output', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'length-stderr' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /### \[task 1\] failed \(length\)\n\npartial answer/);
});

test('user receiving a background follow-up for a length-stopped subagent with stderr sees its partial output', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute('1', { task: 'length-stderr', background: true }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.equal(
    sent[0]!.message.content,
    'Background subagent job 1 failed:\n\nAgent length: partial answer',
  );
});

test('labels a failed parallel task without its normal stop reason', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'exit-fail' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0]?.text ?? '', /### \[task 1\] failed\n/);
});

test('truncates long parallel output without splitting characters', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'big-emoji' }] },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0]?.text ?? '', /\] completed\n\na😀+\n\n\[Output truncated/u);
});

test('truncates long single output by default', async () => {
  const result = await getTool().execute('1', { task: 'big-emoji' }, undefined, undefined, ctx);
  assert.match(
    result.content[0]?.text ?? '',
    /^a😀+\n\n\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]$/u,
  );
});

test('truncates output to the requested maximum', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'big-emoji', maxOutputBytes: 1001 },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0]?.text ?? '', /^a(😀){250}\n\n\[Output truncated/u);
});

test('keeps long output when the model asks for more', async () => {
  const result = await getTool().execute(
    '1',
    { tasks: [{ task: 'big-emoji' }], maxOutputBytes: 1048576 },
    undefined,
    undefined,
    ctx,
  );
  assert.doesNotMatch(result.content[0]?.text ?? '', /Output truncated/);
});

test('limits the requested maximum output to 1 MB', () => {
  const schema = getTool().parameters.properties['maxOutputBytes'] as { maximum: number };
  assert.equal(schema.maximum, 1048576);
});

test('caps the tasks schema at 8 parallel tasks', () => {
  const schema = getTool().parameters.properties['tasks'] as { maxItems: number };
  assert.equal(schema.maxItems, 8);
});

test('caps the chain schema at 8 steps', () => {
  const schema = getTool().parameters.properties['chain'] as { maxItems: number };
  assert.equal(schema.maxItems, 8);
});

test('rejects a nine-step chain before starting any subagent process', async () => {
  const chain = Array.from({ length: 9 }, (_, index) => ({ task: `step ${index + 1}` }));
  const result = await getTool().execute('1', { chain }, undefined, undefined, ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /Too many chain steps \(9\)\. Max is 8\./);
  assert.equal(fs.existsSync(argsFile), false);
});

test('truncates previous output passed to the next chain step', async () => {
  await getTool().execute(
    '1',
    { chain: [{ task: 'big-emoji' }, { task: 'after {previous}' }], maxOutputBytes: 1001 },
    undefined,
    undefined,
    ctx,
  );
  const task = childCalls()[1]!.task;
  assert.match(task, /^Task: after a(😀){250}\n\n\[Output truncated/u);
  assert.doesNotMatch(task, /tool details/);
});

test('runs a chain step whose expanded task is 1 MiB', async () => {
  const result = await getTool().execute(
    '1',
    { chain: [{ task: 'huge-output' }, { task: 'after {previous}' }], maxOutputBytes: 1048576 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.isError, undefined);
  const calls = childCalls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.args.every((arg) => !arg.startsWith('Task:')));
  }
  assert.match(calls[1]!.task, /^Task: after z{1048575}$/);
});

test('keeps only the end of long stderr', async () => {
  const result = await getTool().execute(
    '1',
    { task: 'big-stderr exit-fail' },
    undefined,
    undefined,
    ctx,
  );
  const details = result.details as { results: { stderr: string }[] };
  assert.equal(details.results[0]!.stderr.length, 51200);
});

test('reports a parallel task as running until its process exits', async () => {
  const updates: string[] = [];
  await getTool().execute(
    '1',
    { tasks: [{ task: 'one' }] },
    undefined,
    (partial) => updates.push(partial.content[0]!.text),
    ctx,
  );
  assert.equal(updates[0], 'Parallel: 0/1 done, 1 running...');
});

test('user running eight parallel tasks sees queued tasks start as slots open and finish on exit', async () => {
  const tool = getTool();
  const taskNumbers = Array.from({ length: 8 }, (_, index) => index + 1);
  const updates: { text: string; lines: string[] }[] = [];
  const release = (taskNumber: number) =>
    fs.writeFileSync(path.join(binDir, `release-${taskNumber}`), '');
  const batch = tool.execute(
    '1',
    { tasks: taskNumbers.map((taskNumber) => ({ task: `gated-${taskNumber}` })) },
    undefined,
    (partial) => {
      const lines = tool.renderResult(partial, { expanded: false }, plainTheme).render(200);
      updates.push({ text: partial.content[0]!.text, lines: lines.map((line) => line.trimEnd()) });
    },
    ctx,
  );
  try {
    await waitFor(
      () => updates.at(-1)?.lines.filter((line) => line.includes('1 turn')).length === 4,
    );
    const initial = updates.at(-1)!;
    assert.equal(initial.text, 'Parallel: 0/8 done, 4 running, 4 queued...');
    assert.equal(initial.lines[0], 'running parallel 0/8 done, 4 running, 4 queued');
    for (const taskNumber of taskNumbers) {
      const status = taskNumber <= 4 ? 'running' : 'queued';
      assert.ok(initial.lines[taskNumber]?.startsWith(`  ${status} task ${taskNumber}`));
    }

    release(1);
    await waitFor(() => updates.at(-1)?.lines[5]?.includes('1 turn') === true);
    const next = updates.at(-1)!;
    assert.equal(next.text, 'Parallel: 1/8 done, 4 running, 3 queued...');
    assert.equal(next.lines[0], 'running parallel 1/8 done, 4 running, 3 queued');
    assert.match(next.lines[1]!, /^  done task 1/);
    assert.match(next.lines[5]!, /^  running task 5/);
    assert.equal(next.lines[6], '  queued task 6');
  } finally {
    taskNumbers.forEach(release);
    await batch;
  }
  assert.match((await batch).content[0]!.text, /^Parallel: 8\/8 succeeded/);
});

test('user running a parallel batch with a failing worker sees siblings stop and queued tasks never start', async () => {
  const tool = getTool();
  const modelRegistry = modelRegistryWithFailingKey(async () => {
    await waitFor(() => fs.existsSync(argsFile) && childCalls().length === 3);
    throw new Error('cannot read api key');
  });
  const tasks = [
    { task: 'hang', provider: 'good', model: 'model' },
    { task: 'gated-90', provider: 'good', model: 'model' },
    { task: 'gated-91', provider: 'good', model: 'model' },
    { task: 'fail', provider: 'bad', model: 'model' },
    ...Array.from({ length: 4 }, (_, index) => ({
      task: `queued ${index + 1}`,
      provider: 'good',
      model: 'model',
    })),
  ];
  try {
    const run = tool.execute('1', { tasks }, undefined, undefined, { ...ctx, modelRegistry });
    await assert.rejects(run, /cannot read api key/);
    const pid = await waitForPid(pidFile);
    let siblingAlive = true;
    try {
      process.kill(pid, 0);
    } catch {
      siblingAlive = false;
    }
    fs.writeFileSync(path.join(binDir, 'release-90'), '');
    fs.writeFileSync(path.join(binDir, 'release-91'), '');
    if (siblingAlive) process.kill(pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(siblingAlive, false, 'the sibling process should be stopped');
    assert.deepEqual(
      childCalls()
        .map((call) => call.task)
        .sort(),
      ['Task: gated-90', 'Task: gated-91', 'Task: hang'],
    );
  } finally {
    fs.rmSync(path.join(binDir, 'release-90'), { force: true });
    fs.rmSync(path.join(binDir, 'release-91'), { force: true });
    killPid(readPid(pidFile));
  }
});

for (const [workerTask, expectedStatus, scenario] of [
  ['gated-3 exit-fail', 'failed', 'exits non-zero'],
  ['gated-3 stop-error', 'failed (error)', 'stops with an error'],
] as const) {
  test(`user running a parallel batch where a worker ${scenario} sees siblings stop and queued tasks never start`, async () => {
    const tool = getTool();
    const release = (taskNumber: number) =>
      fs.writeFileSync(path.join(binDir, `release-${taskNumber}`), '');
    const batch = tool.execute(
      '1',
      {
        tasks: [
          { task: 'hang' },
          { task: 'gated-1' },
          { task: workerTask },
          { task: 'gated-2' },
          { task: 'gated-4' },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    const pid = await waitForPid(pidFile).then(async (startedPid) => {
      await waitFor(() => fs.existsSync(argsFile) && childCalls().length === 4);
      return startedPid;
    });
    try {
      release(3);
      await waitFor(() => !isProcessRunning(pid));
      const result = await batch;
      const text = result.content[0]?.text ?? '';
      assert.ok(text.includes(`### [task 3] ${expectedStatus}\n`));
      assert.ok(text.includes('### [task 5] failed (aborted)\n'));
      const lines = tool
        .renderResult(result, { expanded: false }, plainTheme)
        .render(200)
        .map((line) => line.trimEnd());
      assert.ok(lines.some((line) => line === '  failed task 5 [aborted]'));
      assert.throws(() => process.kill(pid, 0));
      assert.deepEqual(
        childCalls()
          .map((call) => call.task)
          .sort(),
        ['Task: gated-1', 'Task: gated-2', `Task: ${workerTask}`, 'Task: hang'],
      );
    } finally {
      for (const taskNumber of [1, 2, 3, 4]) release(taskNumber);
      killPid(pid);
      await batch;
    }
  });
}

test('shows a chain step that stopped with an error as failed', () => {
  const text = renderResult('chain', { exitCode: 0, stopReason: 'error', messages: [] });
  assert.match(text, /failed chain 0\/1 steps/);
});

test('renders a tool call whose path is not a string', () => {
  const toolCall = { type: 'toolCall', name: 'read', arguments: { path: 42 } };
  const messages = [{ role: 'assistant', content: [toolCall] }];
  assert.match(renderResult('single', { exitCode: 0, messages }, true), /read 42/);
});

test('collapses a single subagent to one line with its status and usage', () => {
  const lines = renderResults('single', [
    { label: 'subagent', exitCode: 0, usage: usedUsage, messages: messagesWith('a.ts', 'b.ts') },
  ]);
  assert.deepEqual(lines, ['done subagent • R1k W300 • 2 turns']);
});

test('collapses parallel tasks to a header and one line per task', () => {
  const lines = renderResults('parallel', [
    { label: 'task 1', exitCode: 0, usage: usedUsage, messages: messagesWith('a.ts') },
    { label: 'task 2', exitCode: -1, usage: emptyUsage, messages: [] },
  ]);
  assert.deepEqual(lines, [
    'running parallel 1/2 done, 1 running',
    '  done task 1 • R1k W300 • 2 turns',
    '  running task 2',
  ]);
});

test('a user viewing clipped parallel results sees dots on the tool background', () => {
  const result = getTool().renderResult(
    {
      content: [],
      details: {
        mode: 'parallel',
        results: [{ label: 'long task name', exitCode: 0, usage: emptyUsage, messages: [] }],
      },
    },
    { expanded: false },
    { ...plainTheme, fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m` },
  );

  for (const width of [2, 12]) {
    const lines = result.render(width);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(stripVTControlCharacters(line).length, width);
      const marker = '.'.repeat(Math.min(width, 3));
      assert.ok(stripVTControlCharacters(line).endsWith(marker));
      const background = '\x1b[45m';
      const rowBeforeMarker = background + line.slice(0, line.lastIndexOf(marker));
      const backgroundChanges = rowBeforeMarker
        .split('\x1b')
        .flatMap((sequence) => sequence.match(/^\[(?:0|45|49)?m/u)?.[0] ?? []);
      assert.deepEqual(backgroundChanges, ['[45m']);
    }
  }
});

test('shows finished parallel tasks with a failure as failed', () => {
  const lines = renderResults('parallel', [
    { label: 'task 1', exitCode: 0, messages: [] },
    { label: 'task 2', exitCode: 1, messages: [] },
  ]);
  assert.deepEqual(lines, ['failed parallel 1/2 tasks', '  done task 1', '  failed task 2']);
});

test('collapses chain steps to a header with totals and one line per step', () => {
  const lines = renderResults('chain', [
    { label: 'step 1', exitCode: 0, usage: usedUsage, messages: messagesWith('a.ts') },
    { label: 'step 2', exitCode: 0, usage: usedUsage, messages: messagesWith('b.ts') },
  ]);
  assert.deepEqual(lines, [
    'done chain 2/2 steps • Total: R2k W600 • 4 turns',
    '  done step 1 • R1k W300 • 2 turns',
    '  done step 2 • R1k W300 • 2 turns',
  ]);
});

test('shows the first line of the error on a failed collapsed subagent', () => {
  const lines = renderResults('single', [
    {
      label: 'subagent',
      exitCode: 1,
      stopReason: 'error',
      errorMessage: 'boom\nstack',
      messages: messagesWith('a.ts'),
    },
  ]);
  assert.deepEqual(lines, ['failed subagent [error] boom']);
});

for (const [mode, heading] of [
  ['single', 'failed subagent'],
  ['parallel', '─── subagent failed'],
  ['chain', '─── Step 1 failed'],
] as const) {
  for (const [description, errorMessage] of [
    ['no explicit error', undefined],
    ['a blank explicit error', ' \n'],
  ] as const) {
    test(`user expanding a failed ${mode} result with ${description} sees both stderr lines`, () => {
      const result = {
        label: 'subagent',
        exitCode: 1,
        errorMessage,
        stderr: 'startup failed\nmissing config',
        messages: [],
      };
      const expanded = renderResults(mode, [result], true);
      const headingIndex = expanded.indexOf(heading);
      assert.notEqual(headingIndex, -1);
      assert.deepEqual(expanded.slice(headingIndex + 1, headingIndex + 3), [
        'Error: startup failed',
        'missing config',
      ]);
    });
  }
}

test('user expanding a failed parallel task sees its explicit error instead of stderr', () => {
  const text = renderResult(
    'parallel',
    {
      label: 'task 1',
      exitCode: 1,
      errorMessage: 'invalid model\nchoose another model',
      stderr: 'unrelated warning',
      messages: [],
    },
    true,
  );
  assert.match(text, /─── task 1 failed\nError: invalid model\nchoose another model/);
  assert.doesNotMatch(text, /unrelated warning/);
});

test('user viewing a collapsed failure with a blank explicit error sees only the first stderr line', () => {
  const lines = renderResults('single', [
    {
      label: 'subagent',
      exitCode: 1,
      errorMessage: ' \n',
      stderr: 'startup failed\nmissing config',
      messages: [],
    },
  ]);
  assert.deepEqual(lines, ['failed subagent startup failed']);
});

test('shows context percentage and short model name without cost', () => {
  const lines = renderResults('single', [
    {
      label: 'subagent',
      exitCode: 0,
      usage: { ...usedUsage, cost: 0.5, contextTokens: 24000 },
      contextWindow: 200000,
      model: 'anthropic/claude-opus-5-5',
      messages: messagesWith('a.ts'),
    },
  ]);
  assert.deepEqual(lines, ['done subagent • opus-5-5 • 12%/200k • R1k W300 • 2 turns']);
});

test('rounds token counts like the status line', () => {
  const lines = renderResults('single', [
    {
      label: 'subagent',
      exitCode: 0,
      usage: { ...emptyUsage, cacheRead: 999600, cacheWrite: 9999 },
      messages: [],
    },
  ]);
  assert.deepEqual(lines, ['done subagent • R1m W10k']);
});

test('expands chain steps with their task, tool calls, output and usage', () => {
  const lines = renderResults(
    'chain',
    [
      { label: 'step 1', step: 1, exitCode: 0, usage: usedUsage, messages: messagesWith('a.ts') },
      { label: 'step 2', step: 2, exitCode: 0, usage: emptyUsage, messages: [] },
    ],
    true,
  );
  assert.deepEqual(lines, [
    'done chain 2/2 steps',
    '',
    '─── Step 1 done',
    'Task: t',
    '→ read a.ts',
    '',
    'line 1',
    'line 2',
    'R1k W300 • 2 turns',
    '',
    '─── Step 2 done',
    'Task: t',
    '',
    'Total: R1k W300 • 2 turns',
  ]);
});

test('expands finished parallel tasks with their task, tool calls, output and usage', () => {
  const lines = renderResults(
    'parallel',
    [
      { label: 'task 1', exitCode: 0, usage: usedUsage, messages: messagesWith('a.ts') },
      { label: 'task 2', exitCode: 1, usage: emptyUsage, messages: [] },
    ],
    true,
  );
  assert.deepEqual(lines, [
    'failed parallel 1/2 tasks',
    '',
    '─── task 1 done',
    'Task: t',
    '→ read a.ts',
    '',
    'line 1',
    'line 2',
    'R1k W300 • 2 turns',
    '',
    '─── task 2 failed',
    'Task: t',
    '',
    'Total: R1k W300 • 2 turns',
  ]);
});

test('renders the parent context window for a finished subagent', async () => {
  const tool = getTool();
  const result = await tool.execute('1', { task: 'find bugs' }, undefined, undefined, ctx);
  const lines = tool
    .renderResult(result, { expanded: false }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
  assert.deepEqual(lines, ['done subagent • opus-5-5 • 0%/200k • 1 turn']);
});

test('shows the thinking level after the model when the model can reason', async () => {
  const tool = getTool();
  const reasoningCtx = { ...ctx, model: { ...ctx.model, reasoning: true } };
  const result = await tool.execute('1', { task: 'find bugs' }, undefined, undefined, reasoningCtx);
  const lines = tool
    .renderResult(result, { expanded: false }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
  assert.deepEqual(lines, ['done subagent • opus-5-5:medium • 0%/200k • 1 turn']);
});

test('shows the cache hit rate of the last reply when it is below 80%', async () => {
  const tool = getTool();
  const result = await tool.execute('1', { task: 'cached' }, undefined, undefined, ctx);
  const lines = tool
    .renderResult(result, { expanded: false }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
  assert.deepEqual(lines, ['done subagent • opus-5-5 • 0%/200k • R30 W20 CH30% • 1 turn']);
});

test('hides the cache hit rate at 80% or above and from totals', () => {
  const lines = renderResults('chain', [
    { label: 'step 1', exitCode: 0, usage: { ...usedUsage, cacheHitRate: 42 }, messages: [] },
    { label: 'step 2', exitCode: 0, usage: { ...usedUsage, cacheHitRate: 79.5 }, messages: [] },
  ]);
  assert.deepEqual(lines, [
    'done chain 2/2 steps • Total: R2k W600 • 4 turns',
    '  done step 1 • R1k W300 CH42% • 2 turns',
    '  done step 2 • R1k W300 • 2 turns',
  ]);
});

async function renderFirstUpdate(params: Record<string, unknown>, expanded: boolean) {
  const tool = getTool();
  const updates: unknown[] = [];
  await tool.execute('1', params, undefined, (partial) => updates.push(partial), ctx);
  return tool
    .renderResult(updates[0], { expanded }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
}

test('shows a running single subagent as running, not succeeded', async () => {
  const collapsed = await renderFirstUpdate({ task: 'one' }, false);
  assert.match(collapsed[0]!, /^running subagent/);
  const expanded = await renderFirstUpdate({ task: 'one' }, true);
  assert.match(expanded[0]!, /^running subagent/);
});

test('shows a running chain step as running, not succeeded', async () => {
  const lines = await renderFirstUpdate({ chain: [{ task: 'one' }, { task: 'two' }] }, false);
  assert.match(lines[0]!, /^running chain 0\/2 steps/);
  assert.match(lines[1]!, /^ {2}running step 1/);
});

test('user viewing a chain that fails at step 2 sees the planned chain length', async () => {
  const tool = getTool();
  const result = await tool.execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'exit-fail' }, { task: 'three' }] },
    undefined,
    undefined,
    ctx,
  );
  const lines = tool
    .renderResult(result, { expanded: false }, plainTheme)
    .render(200)
    .map((line) => line.trimEnd());
  assert.match(lines[0]!, /^failed chain 1\/3 steps/);
});

test('kills a subagent that ignores SIGTERM after abort', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const run = getTool().execute('1', { task: 'ignore-term' }, controller.signal, undefined, ctx);
  await waitFor(() => fs.existsSync(argsFile));
  controller.abort();
  await assert.rejects(run, /aborted/);
});

test('user aborting a subagent stops the processes it started', async () => {
  const controller = new AbortController();
  const run = getTool().execute(
    '1',
    { task: 'spawn-child hang' },
    controller.signal,
    undefined,
    ctx,
  );
  const childPid = await waitForPid(childPidFile);
  try {
    controller.abort();
    await assert.rejects(run, /aborted/);
    assert.equal(isProcessRunning(childPid), false);
  } finally {
    killPid(childPid);
  }
});

test('user submitting an already cancelled parallel batch sees no running updates', async () => {
  const controller = new AbortController();
  controller.abort();
  const updates: string[] = [];
  const run = getTool().execute(
    '1',
    { tasks: Array.from({ length: 8 }, (_, index) => ({ task: `task ${index + 1}` })) },
    controller.signal,
    (partial) => updates.push(partial.content[0]!.text),
    ctx,
  );
  await assert.rejects(run, /aborted/);
  assert.deepEqual(
    updates.filter((text) => /\b[1-9]\d* running\b/.test(text)),
    [],
  );
});

test('user aborting a parallel batch rejects it', async () => {
  const controller = new AbortController();
  const run = getTool().execute(
    '1',
    { tasks: [{ task: 'hang' }, { task: 'one' }] },
    controller.signal,
    undefined,
    ctx,
  );
  await waitForPid(pidFile);
  controller.abort();
  await assert.rejects(run, /aborted/);
});

test('user aborting a chain rejects it and does not start later steps', async () => {
  const controller = new AbortController();
  const run = getTool().execute(
    '1',
    { chain: [{ task: 'hang' }, { task: 'two' }] },
    controller.signal,
    undefined,
    ctx,
  );
  await waitForPid(pidFile);
  controller.abort();
  await assert.rejects(run, /aborted/);
  assert.equal(childCalls().length, 1);
});

test('does not offer agent selection', () => {
  const properties = Object.keys(getTool().parameters.properties);
  assert.deepEqual(properties.sort(), [
    'background',
    'chain',
    'cwd',
    'maxOutputBytes',
    'model',
    'provider',
    'task',
    'tasks',
    'thinkingLevel',
  ]);
});

test('model lists are offered at every subagent depth without subagent_options', () => {
  const toolNames = (depth: string) =>
    withEnv({ PI_SUBAGENT_DEPTH: depth }, () => [...loadExtension().tools.keys()]);
  assert.equal(toolNames('0').includes('subagent_options'), false);
  assert.equal(toolNames('1').includes('subagent_options'), false);
  for (const name of ['list_providers', 'list_models', 'search_models']) {
    assert.equal(toolNames('0').includes(name), true);
    assert.equal(toolNames('1').includes(name), true);
  }
});

test('the subagent tool no longer points the model at subagent_options', () => {
  assert.doesNotMatch(getNamedTool('subagent').description, /subagent_options/);
  assert.match(getNamedTool('subagent').description, /list_providers/);
  assert.match(getNamedTool('subagent').description, /list_models/);
  assert.match(getNamedTool('subagent').description, /search_models/);
});

test('list_providers says when no providers have available models', async () => {
  const result = await getNamedTool('list_providers').execute('1', {}, undefined, undefined, {
    ...ctx,
    modelRegistry: { getAvailable: () => [] },
  });
  assert.equal(result.content[0]?.text, 'No providers with available models.');
});

test('list_providers lists each provider with available models once and sorted', async () => {
  const result = await getNamedTool('list_providers').execute('1', {}, undefined, undefined, {
    ...ctx,
    modelRegistry: {
      getAvailable: () => [
        { provider: 'openai', id: 'plain', reasoning: false },
        { provider: 'anthropic', id: 'claude-opus-5-5', reasoning: false },
        { provider: 'anthropic', id: 'claude-sonnet-5-5', reasoning: false },
      ],
    },
  });
  assert.equal(result.content[0]?.text, ['anthropic', 'openai'].join('\n'));
});

test('list_models lists current defaults and the provider models with thinking levels', async () => {
  const modelRegistry = {
    getAvailable: () => [
      { provider: 'openai', id: 'plain', reasoning: false },
      {
        provider: 'anthropic',
        id: 'claude-opus-5-5',
        reasoning: true,
        thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
      },
    ],
  };
  const result = await getNamedTool('list_models').execute(
    '1',
    { provider: 'anthropic' },
    undefined,
    undefined,
    { ...ctx, modelRegistry },
  );
  assert.deepEqual(
    result.content[0]?.text,
    [
      'Current provider: anthropic',
      'Current model: claude-opus-5-5',
      'Current thinking level: medium',
      'Thinking levels: off, minimal, low, medium, high, xhigh, max',
      '',
      'anthropic',
      '  claude-opus-5-5: off, minimal, low, medium, high, xhigh, max',
    ].join('\n'),
  );
});

test('list_models says when a provider has no available models', async () => {
  const modelRegistry = {
    getAvailable: () => [{ provider: 'openai', id: 'plain', reasoning: false }],
  };
  for (const provider of ['unknown', 'openai']) {
    const result = await getNamedTool('list_models').execute(
      '1',
      { provider },
      undefined,
      undefined,
      {
        ...ctx,
        ...(provider === 'openai'
          ? {
              model: { provider: 'openai', id: 'plain', contextWindow: 100000 },
              modelRegistry: { getAvailable: () => [] },
            }
          : { modelRegistry }),
      },
    );
    assert.deepEqual(
      result.content[0]?.text,
      [
        `Current provider: ${provider === 'openai' ? 'openai' : 'anthropic'}`,
        `Current model: ${provider === 'openai' ? 'plain' : 'claude-opus-5-5'}`,
        'Current thinking level: medium',
        'Thinking levels: off, minimal, low, medium, high, xhigh, max',
        '',
        `No available models for provider ${provider}.`,
      ].join('\n'),
    );
  }
});

test('user listing models for a differently cased provider sees that provider’s models', async () => {
  const modelRegistry = {
    getAvailable: () => [{ provider: 'anthropic', id: 'claude-opus-5-5', reasoning: true }],
  };
  const result = await getNamedTool('list_models').execute(
    '1',
    { provider: 'Anthropic' },
    undefined,
    undefined,
    { ...ctx, modelRegistry },
  );
  assert.doesNotMatch(result.content[0]?.text ?? '', /No available models/);
  assert.match(result.content[0]?.text ?? '', /\n  claude-opus-5-5:/);
});

test('search_models matches provider and model id keywords with repeated tokens counted', async () => {
  const modelRegistry = {
    getAvailable: () => [
      { provider: 'anthropic', id: 'claude-opus-5-5', reasoning: false },
      { provider: 'anthropic', id: 'claude-opus-4-5', reasoning: false },
      { provider: 'openai', id: 'sol-6-2', reasoning: false },
      { provider: 'google', id: 'astra-6-3', reasoning: false },
      { provider: 'anthropic', id: 'claude-sonnet-4', reasoning: true },
    ],
  };
  const search = async (keywords: string) => {
    const result = await getNamedTool('search_models').execute(
      '1',
      { keywords },
      undefined,
      undefined,
      { ...ctx, modelRegistry },
    );
    return result.content[0]?.text;
  };
  assert.equal(await search('claude 5.5'), ['anthropic', '  claude-opus-5-5: off'].join('\n'));
  assert.equal(await search('sol 6.2'), ['openai', '  sol-6-2: off'].join('\n'));
  assert.equal(await search('astra 6.3'), ['google', '  astra-6-3: off'].join('\n'));
  assert.equal(
    await search('ANTHROPIC claude_sonnet'),
    ['anthropic', '  claude-sonnet-4: off, minimal, low, medium, high'].join('\n'),
  );
  assert.equal(
    await search('anthropic'),
    [
      'anthropic',
      '  claude-opus-4-5: off',
      '  claude-opus-5-5: off',
      '  claude-sonnet-4: off, minimal, low, medium, high',
    ].join('\n'),
  );
  assert.equal(await search('claude 9.9'), 'No models match "claude 9.9".');
});

test('returns at once from a background subagent and delivers its result as a follow-up', async () => {
  const { tool, sent } = loadExtension();
  const result = await tool.execute(
    '1',
    { task: 'find bugs', background: true },
    undefined,
    undefined,
    ctx,
  );
  assert.match(result.content[0]?.text ?? '', /^Started background subagent job 1\./);
  assert.equal(sent.length, 0);
  await waitFor(() => sent.length === 1);
  assert.deepEqual(sent[0]!.options, { triggerTurn: true, deliverAs: 'followUp' });
  assert.equal(sent[0]!.message.customType, 'subagent-result');
  assert.equal(sent[0]!.message.display, true);
  assert.equal(
    sent[0]!.message.content,
    'Background subagent job 1 finished:\n\ndone: Task: find bugs',
  );
});

for (const mode of ['print', 'json'] as const) {
  test(`user delegating a background task in ${mode} mode gets the result before Pi exits`, async () => {
    const { tool, sent, handlers } = loadExtension();
    const result = await tool.execute(
      '1',
      { task: 'sum the invoice', background: true },
      undefined,
      undefined,
      { ...ctx, mode },
    );
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    assert.equal(sent.length, 0);
    assert.equal(result.content[0]?.text, 'done: Task: sum the invoice');
  });
}

test('user shutting down the session as a background subagent completes successfully sees no follow-up', async () => {
  const { tool, sent, handlers } = loadExtension();
  let shutdown: Promise<unknown> | undefined;
  const originalParse = JSON.parse;
  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const value = reviver ? originalParse(text, reviver) : originalParse(text);
    if (text.includes('shutdown-race-marker')) {
      shutdown = Promise.all((handlers['session_shutdown'] ?? []).map((handler) => handler()));
    }
    return value;
  }) as typeof JSON.parse;
  try {
    await tool.execute(
      '1',
      { task: 'finishes-successfully', background: true },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => shutdown !== undefined);
    await shutdown;
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(sent.length, 0);
});

test('reports discarded truncated output in a background follow-up', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute('1', { task: 'big-emoji', background: true }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.match(
    sent[0]!.message.content,
    /\[Output truncated: \d+ bytes omitted\. Omitted text was discarded\.\]/u,
  );
  assert.doesNotMatch(sent[0]!.message.content, /tool details/);
});

test('reports discarded truncated output in a background chain follow-up', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute(
    '1',
    { chain: [{ task: 'one' }, { task: 'big-emoji' }], background: true },
    undefined,
    undefined,
    ctx,
  );
  await waitFor(() => sent.length === 1);
  assert.match(
    sent[0]!.message.content,
    /\[Output truncated: \d+ bytes omitted\. Omitted text was discarded\.\]/u,
  );
  assert.doesNotMatch(sent[0]!.message.content, /tool details/);
});

test('delivers a failed background subagent as failed', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute('1', { task: 'crash', background: true }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /^Background subagent job 1 failed:\n\nAgent failed/);
});

test('user starting a background subagent that fails unexpectedly sees the status cleared and a failed follow-up', async () => {
  const { tool, sent } = loadExtension();
  const statuses: (string | undefined)[] = [];
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
    isProjectTrusted: () => {
      throw new Error('cannot read project trust');
    },
  };
  await tool.execute('1', { task: 'one', background: true }, undefined, undefined, uiCtx);
  await waitFor(() => sent.length === 1);
  assert.deepEqual(sent[0]!.options, { triggerTurn: true, deliverAs: 'followUp' });
  assert.equal(sent[0]!.message.customType, 'subagent-result');
  assert.equal(sent[0]!.message.display, true);
  assert.equal(
    sent[0]!.message.content,
    'Background subagent job 1 failed:\n\ncannot read project trust',
  );
  assert.deepEqual(statuses, ['1 subagent', undefined]);
});

test('runs parallel tasks in the background', async () => {
  const { tool, sent } = loadExtension();
  await tool.execute(
    '1',
    { tasks: [{ task: 'one' }, { task: 'two' }], background: true },
    undefined,
    undefined,
    ctx,
  );
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /finished:\n\nParallel: 2\/2 succeeded/);
});

test('keeps a failing background parallel job tracked until its sibling exits', async () => {
  const { tool, sent } = loadExtension();
  const statuses: (string | undefined)[] = [];
  let failed = false;
  const modelRegistry = modelRegistryWithFailingKey(async () => {
    await waitFor(() => readPid(pidFile) !== undefined);
    failed = true;
    throw new Error('cannot read api key');
  });
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
    modelRegistry,
  };
  try {
    await tool.execute(
      '1',
      {
        tasks: [
          { task: 'hang hold-term', provider: 'good', model: 'model' },
          { task: 'fail', provider: 'bad', model: 'model' },
        ],
        background: true,
      },
      undefined,
      undefined,
      uiCtx,
    );
    await waitFor(() => failed);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const pid = await waitForPid(pidFile);
    assert.equal(sent.length, 0);
    assert.deepEqual(statuses, ['1 subagent']);
    process.kill(pid, 0);
    fs.writeFileSync(path.join(binDir, 'release-hold'), '');
    await waitFor(() => sent.length === 1);
    assert.throws(() => process.kill(pid, 0));
    assert.deepEqual(statuses, ['1 subagent', undefined]);
    assert.match(
      sent[0]!.message.content,
      /^Background subagent job 1 failed:\n\ncannot read api key/,
    );
  } finally {
    fs.rmSync(path.join(binDir, 'release-hold'), { force: true });
    killPid(readPid(pidFile));
  }
});

test('keeps a background subagent running when the tool call is aborted', async () => {
  const { tool, sent } = loadExtension();
  const controller = new AbortController();
  await tool.execute('1', { task: 'one', background: true }, controller.signal, undefined, ctx);
  controller.abort();
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /finished:\n\ndone: Task: one$/);
});

test('shows running background subagents in the status line', async () => {
  const { tool, sent } = loadExtension();
  const statuses: (string | undefined)[] = [];
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text) },
  };
  await tool.execute('1', { task: 'one', background: true }, undefined, undefined, uiCtx);
  await tool.execute('2', { task: 'two', background: true }, undefined, undefined, uiCtx);
  await waitFor(() => sent.length === 2);
  assert.deepEqual(statuses, ['1 subagent', '2 subagents', '1 subagent', undefined]);
});

test('refuses more than 5 running background subagents', async () => {
  const { tool, handlers } = loadExtension();
  for (let i = 0; i < 5; i++)
    await tool.execute('1', { task: 'hang', background: true }, undefined, undefined, ctx);
  const result = await tool.execute(
    '1',
    { task: 'one', background: true },
    undefined,
    undefined,
    ctx,
  );
  for (const handler of handlers['session_shutdown'] ?? []) await handler();
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /5 background subagent jobs are already running/);
});

test(
  'user shutting down the session waits for a background subagent that ignores SIGTERM to exit',
  { timeout: 10000 },
  async () => {
    const { tool, sent, handlers } = loadExtension();
    await tool.execute(
      '1',
      { task: 'ignore-term hang', background: true },
      undefined,
      undefined,
      ctx,
    );
    const pid = await waitForPid(pidFile);
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    assert.throws(() => process.kill(pid, 0));
    assert.equal(sent.length, 0);
  },
);

test('stops background subagents when the session shuts down', async () => {
  const { tool, sent, handlers } = loadExtension();
  await tool.execute('1', { task: 'hang', background: true }, undefined, undefined, ctx);
  const pid = await waitForPid(pidFile);
  for (const handler of handlers['session_shutdown'] ?? []) await handler();
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, 0);
});

test('user shutting down the session stops processes started by a background subagent', async () => {
  const { tool, handlers } = loadExtension();
  await tool.execute(
    '1',
    { task: 'spawn-child hang', background: true },
    undefined,
    undefined,
    ctx,
  );
  const childPid = await waitForPid(childPidFile);
  try {
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    assert.equal(isProcessRunning(childPid), false);
  } finally {
    killPid(childPid);
  }
});

function loadExtensionWithBash() {
  const loaded = loadExtension();
  const bashTool = loaded.tools.get('background_bash');
  assert.ok(bashTool);
  return { ...loaded, bashTool };
}

function parseBackgroundBashStart(result: { content: { type: string; text: string }[] }): {
  pid: number;
  logPath: string;
} {
  const match = (result.content[0]?.text ?? '').match(
    /^Started background command job \d+ \(pid (\d+)\)\. Output is logged at (.*)\.$/,
  );
  assert.ok(match, `unexpected start message: ${result.content[0]?.text}`);
  return { pid: Number(match[1]), logPath: match[2]! };
}

test('user starting a background command gets its pid and log path without waiting for it to finish', async () => {
  const { bashTool, sent, handlers } = loadExtensionWithBash();
  const result = await bashTool.execute('1', { command: 'sleep 5' }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined);
  const { pid, logPath } = parseBackgroundBashStart(result);
  assert.ok(fs.existsSync(logPath));
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.equal(sent.length, 0);
  for (const handler of handlers['session_shutdown'] ?? []) await handler();
  assert.throws(() => process.kill(pid, 0));
});

test('user reading the log path of a running background command sees its stdout and stderr, and still can after it exits', async () => {
  const { bashTool, sent } = loadExtensionWithBash();
  const result = await bashTool.execute(
    '1',
    { command: 'echo out-early; echo err-early >&2; sleep 0.5; echo out-late; echo err-late >&2' },
    undefined,
    undefined,
    ctx,
  );
  const { logPath } = parseBackgroundBashStart(result);
  await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('err-early'));
  assert.equal(sent.length, 0);
  const early = fs.readFileSync(logPath, 'utf8');
  assert.ok(early.includes('out-early') && early.includes('err-early'));
  await waitFor(() => sent.length === 1);
  const late = fs.readFileSync(logPath, 'utf8');
  assert.ok(late.includes('out-late') && late.includes('err-late'));
});

test('user running a high-output background command sees a bounded log that records truncation while running and after exit', async () => {
  const { bashTool, sent } = loadExtensionWithBash();
  const release = path.join(binDir, 'release-high-output-bash');
  fs.rmSync(release, { force: true });
  const result = await bashTool.execute(
    '1',
    {
      command: `node -e 'process.stdout.write("x".repeat(12 * 1024 * 1024))'; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done`,
    },
    undefined,
    undefined,
    ctx,
  );
  const { logPath } = parseBackgroundBashStart(result);
  const maxLogBytes = 10 * 1024 * 1024;
  try {
    await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('output truncated'));
    assert.equal(sent.length, 0);
    assert.ok(fs.statSync(logPath).size <= maxLogBytes);
    assert.ok(fs.readFileSync(logPath, 'utf8').includes('output truncated'));
  } finally {
    fs.writeFileSync(release, '');
  }
  await waitFor(() => sent.length === 1);
  const finishedLog = fs.readFileSync(logPath, 'utf8');
  assert.ok(fs.statSync(logPath).size <= maxLogBytes);
  assert.ok(finishedLog.includes('output truncated'));
  assert.ok(fs.existsSync(path.dirname(logPath)));
});

test('user getting a background command completion notice is not delayed by a detached descendant holding its output open', async (testContext) => {
  const { bashTool, sent } = loadExtensionWithBash();
  const result = await bashTool.execute(
    '1',
    {
      command: `node -e 'const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" }); child.unref(); console.log(child.pid);'`,
    },
    undefined,
    undefined,
    ctx,
  );
  const { logPath } = parseBackgroundBashStart(result);
  testContext.after(() => {
    const pid = Number(fs.readFileSync(logPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  });
  await waitFor(() => /^\d+\n/.test(fs.readFileSync(logPath, 'utf8')));
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /exited with code 0\./);
});

test('delivers a background command completion notice with its exit code without starting a model turn', async () => {
  const { bashTool, sent } = loadExtensionWithBash();
  await bashTool.execute('1', { command: 'exit 3' }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /exited with code 3\./);
  assert.deepEqual(sent[0]!.options, { triggerTurn: false, deliverAs: 'followUp' });
});

test('reports the terminating signal of a background command that has no exit code', async () => {
  const { bashTool, sent } = loadExtensionWithBash();
  await bashTool.execute('1', { command: 'kill -TERM $$' }, undefined, undefined, ctx);
  await waitFor(() => sent.length === 1);
  assert.match(sent[0]!.message.content, /was terminated by signal SIGTERM\./);
});

test('user starting a background command that cannot be launched sees the failure instead of a pid', async () => {
  const { bashTool, sent } = loadExtensionWithBash();
  const result = await bashTool.execute('1', { command: 'echo hi' }, undefined, undefined, {
    ...ctx,
    cwd: path.join(binDir, 'no-such-dir'),
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? '', /^Failed to start the background command: /);
  assert.equal(sent.length, 0);
});

for (const mode of ['print', 'json'] as const) {
  test(`user running a background command in ${mode} mode keeps its output after Pi exits`, async () => {
    const { bashTool, handlers } = loadExtensionWithBash();
    const marker = path.join(binDir, `bash-${mode}-marker`);
    fs.rmSync(marker, { force: true });
    await bashTool.execute(
      '1',
      { command: `sleep 0.5; echo built > ${JSON.stringify(marker)}` },
      undefined,
      undefined,
      { ...ctx, mode },
    );
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8'), 'built\n');
  });

  test(`user running a background command in ${mode} mode gets its exit code and log path as the result`, async () => {
    const { bashTool, sent } = loadExtensionWithBash();
    const result = await bashTool.execute(
      '1',
      { command: 'echo done; exit 3' },
      undefined,
      undefined,
      { ...ctx, mode },
    );
    const text = result.content[0]?.text ?? '';
    const match = text.match(/exited with code 3\. Output: (\S+)$/);
    assert.ok(match, text);
    assert.equal(fs.readFileSync(match[1]!, 'utf8'), 'done\n');
    assert.equal(sent.length, 0);
  });

  test(`user aborting a background command in ${mode} mode stops it`, async () => {
    const { bashTool, sent } = loadExtensionWithBash();
    const controller = new AbortController();
    const running = bashTool.execute('1', { command: 'sleep 30' }, controller.signal, undefined, {
      ...ctx,
      mode,
    });
    setTimeout(() => controller.abort(), 200);
    const result = await running;
    assert.match(result.content[0]?.text ?? '', /was terminated by signal SIGTERM\./);
    assert.equal(sent.length, 0);
  });
}

function isProcessRunning(pid: number): boolean {
  const { stdout, error } = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
    encoding: 'utf8',
  });
  if (error) throw error;
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

test('user shutting down the session stops an ordinary background command promptly and gets no completion notice', async () => {
  const { bashTool, sent, handlers } = loadExtensionWithBash();
  const childPidFile = path.join(binDir, 'bash-child-pid');
  fs.rmSync(childPidFile, { force: true });
  await bashTool.execute(
    '1',
    { command: `sleep 60 & echo $! > ${JSON.stringify(childPidFile)}; wait` },
    undefined,
    undefined,
    ctx,
  );
  const childPid = await waitForPid(childPidFile);
  assert.ok(isProcessRunning(childPid));
  const startedAt = performance.now();
  for (const handler of handlers['session_shutdown'] ?? []) await handler();
  assert.ok(performance.now() - startedAt < 4000, 'shutdown waited for the grace period');
  assert.equal(isProcessRunning(childPid), false);
  assert.equal(sent.length, 0);
});

for (const bashExitsBeforeShutdown of [false, true]) {
  const exitTiming = bashExitsBeforeShutdown ? 'before' : 'during';
  test(
    `user shutting down the session waits for a SIGTERM-ignoring descendant when Bash exits ${exitTiming} shutdown`,
    { timeout: 10000 },
    async (testContext) => {
      const { bashTool, sent, handlers } = loadExtensionWithBash();
      const result = await bashTool.execute(
        '1',
        {
          command: `node -e 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000)' &${bashExitsBeforeShutdown ? '' : ' wait'}`,
        },
        undefined,
        undefined,
        ctx,
      );
      const { pid, logPath } = parseBackgroundBashStart(result);
      testContext.after(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      });
      const readLog = () => fs.readFileSync(logPath, 'utf8');
      await waitFor(() => /^\d+\n/.test(readLog()));
      const childPid = Number(readLog().trim());
      if (bashExitsBeforeShutdown) {
        await waitFor(() => sent.length === 1);
        assert.match(sent[0]!.message.content, /exited with code 0\./);
      }

      const shutdown = Promise.all(
        (handlers['session_shutdown'] ?? []).map((handler) => handler()),
      );
      await waitFor(() => !isProcessRunning(pid));
      assert.ok(isProcessRunning(childPid), 'descendant stopped before Bash exited');
      await shutdown;

      assert.equal(
        isProcessRunning(childPid),
        false,
        'descendant was still running after shutdown',
      );
      assert.equal(sent.length, bashExitsBeforeShutdown ? 1 : 0);
    },
  );
}

function detachedDescendantCommand(pidFile: string): string {
  return `node -e 'const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); child.unref(); const fs = require("node:fs"); const target = ${JSON.stringify(pidFile)}; fs.writeFileSync(target + ".tmp", String(child.pid)); fs.renameSync(target + ".tmp", target);'`;
}

test(
  'user shutting down the session stops a detached descendant started by a background command after Bash exits',
  { timeout: 10000 },
  async (testContext) => {
    const { bashTool, sent, handlers } = loadExtensionWithBash();
    const pidFile = path.join(binDir, 'detached-descendant-tui-pid');
    fs.rmSync(pidFile, { force: true });
    await bashTool.execute(
      '1',
      { command: detachedDescendantCommand(pidFile) },
      undefined,
      undefined,
      ctx,
    );
    const detachedPid = await waitForPid(pidFile);
    testContext.after(() => killPid(detachedPid));
    await waitFor(() => sent.length === 1);
    assert.ok(isProcessRunning(detachedPid), 'detached descendant stopped before shutdown');
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    assert.equal(isProcessRunning(detachedPid), false, 'detached descendant survived shutdown');
  },
);

for (const mode of ['print', 'json'] as const) {
  test(
    `user shutting down the session in ${mode} mode stops a detached descendant started by a background command`,
    { timeout: 10000 },
    async (testContext) => {
      const { bashTool, handlers } = loadExtensionWithBash();
      const pidFile = path.join(binDir, `detached-descendant-${mode}-pid`);
      fs.rmSync(pidFile, { force: true });
      await bashTool.execute(
        '1',
        { command: detachedDescendantCommand(pidFile) },
        undefined,
        undefined,
        { ...ctx, mode },
      );
      const detachedPid = await waitForPid(pidFile);
      testContext.after(() => killPid(detachedPid));
      assert.ok(isProcessRunning(detachedPid), 'detached descendant stopped before shutdown');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      assert.equal(isProcessRunning(detachedPid), false, 'detached descendant survived shutdown');
    },
  );
}

test('passes depth 1 and the default max depth of 2 to a subagent', async () => {
  await loadExtension().tool.execute('1', { task: 'one' }, undefined, undefined, ctx);
  assert.deepEqual(childEnvs(), [{ depth: '1', maxDepth: '2' }]);
});

test('reads the max depth from subagent.maxDepth in settings', async () => {
  const { tool } = loadExtension({ subagent: { maxDepth: 3 } });
  await tool.execute('1', { task: 'one' }, undefined, undefined, ctx);
  assert.deepEqual(childEnvs(), [{ depth: '1', maxDepth: '3' }]);
});

test('passes the inherited max depth on to nested subagents', async () => {
  const { tool } = withEnv({ PI_SUBAGENT_DEPTH: '1', PI_SUBAGENT_MAX_DEPTH: '3' }, () =>
    loadExtension({ subagent: { maxDepth: 5 } }),
  );
  await tool.execute('1', { task: 'one' }, undefined, undefined, ctx);
  assert.deepEqual(childEnvs(), [{ depth: '2', maxDepth: '3' }]);
});

test('does not offer the subagent tool at the max depth', () => {
  assert.equal(
    withEnv({ PI_SUBAGENT_DEPTH: '1', PI_SUBAGENT_MAX_DEPTH: '2' }, registersTool),
    true,
  );
  assert.equal(
    withEnv({ PI_SUBAGENT_DEPTH: '2', PI_SUBAGENT_MAX_DEPTH: '2' }, registersTool),
    false,
  );
});

test('treats a max depth of 0 as unlimited', async () => {
  assert.equal(
    withEnv({ PI_SUBAGENT_DEPTH: '9', PI_SUBAGENT_MAX_DEPTH: '0' }, registersTool),
    true,
  );
  const { tool } = loadExtension({ subagent: { maxDepth: 0 } });
  await tool.execute('1', { task: 'one' }, undefined, undefined, ctx);
  assert.deepEqual(childEnvs(), [{ depth: '1', maxDepth: '0' }]);
});

test('reports an invalid max depth and uses the default', async () => {
  const { tool, handlers } = loadExtension({ subagent: { maxDepth: -1 } });
  const notices: [string, string][] = [];
  const uiCtx = {
    ...ctx,
    hasUI: true,
    ui: { notify: (message: string, type: string) => notices.push([message, type]) },
  };
  for (const handler of handlers['session_start'] ?? []) await handler({}, uiCtx);
  assert.deepEqual(notices, [
    ['subagent.maxDepth must be a whole number of 0 or more. Using the default of 2.', 'error'],
  ]);
  await tool.execute('1', { task: 'one' }, undefined, undefined, ctx);
  assert.deepEqual(childEnvs(), [{ depth: '1', maxDepth: '2' }]);
});

test('does not run subagents in the background inside a subagent', async () => {
  const { tool, sent } = withEnv({ PI_SUBAGENT_DEPTH: '1' }, () => loadExtension());
  assert.equal('background' in tool.parameters.properties, false);
  const result = await tool.execute(
    '1',
    { task: 'one', background: true },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.content[0]?.text, 'done: Task: one');
  assert.equal(sent.length, 0);
});

test('does not offer the background_bash tool inside a subagent', () => {
  const registersBashTool = () => {
    let registered = false;
    const pi = {
      registerTool: (t: Tool) => {
        if (t.name === 'background_bash') registered = true;
      },
      on: () => {},
    } as unknown as ExtensionAPI;
    extension(pi);
    return registered;
  };
  assert.equal(registersBashTool(), true);
  assert.equal(withEnv({ PI_SUBAGENT_DEPTH: '1' }, registersBashTool), false);
});

test('search_models finds models by a keyword after a slash in the model id', async () => {
  const modelRegistry = {
    getAvailable: () => [
      { provider: 'openrouter', id: 'anthropic/claude-opus-5-5', reasoning: false },
    ],
  };
  const result = await getNamedTool('search_models').execute(
    '1',
    { keywords: 'claude' },
    undefined,
    undefined,
    { ...ctx, modelRegistry },
  );
  assert.equal(
    result.content[0]?.text,
    ['openrouter', '  anthropic/claude-opus-5-5: off'].join('\n'),
  );
});
