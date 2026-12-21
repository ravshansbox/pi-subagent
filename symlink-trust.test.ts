import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

interface MockPiPaths {
  root: string;
  projectDir: string;
  otherDir: string;
  symlinkDir: string;
  argsFile: string;
}

async function runWithMockPi(
  selectPaths: (paths: MockPiPaths) => { parentCwd: string; cwd: string },
  projectTrusted = true,
): Promise<{ result: any; args: string[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-symlink-trust-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  const otherDir = path.join(root, 'other');
  const symlinkDir = path.join(root, 'project-link');
  const argsFile = path.join(root, 'args.jsonl');
  fs.mkdirSync(binDir);
  fs.mkdirSync(projectDir);
  fs.mkdirSync(otherDir);
  fs.symlinkSync(projectDir, symlinkDir);
  fs.writeFileSync(
    path.join(binDir, 'pi'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const task = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args) + '\\n');
const message = {
  role: 'assistant',
  content: [{ type: 'text', text: 'done' }],
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  stopReason: 'stop',
};
process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
`,
    { mode: 0o755 },
  );
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  const previousPath = process.env['PATH'];
  const previousArgv1 = process.argv[1];
  const previousDepth = process.env['PI_SUBAGENT_DEPTH'];
  const previousMaxDepth = process.env['PI_SUBAGENT_MAX_DEPTH'];
  process.env['PATH'] = `${binDir}:${previousPath ?? ''}`;
  process.argv[1] = path.join(root, 'missing');
  delete process.env['PI_SUBAGENT_DEPTH'];
  delete process.env['PI_SUBAGENT_MAX_DEPTH'];
  try {
    const tools = new Map<string, any>();
    const pi = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      sendMessage: () => {},
      on: () => {},
      getSettings: () => ({}),
      getActiveTools: () => ['subagent'],
      getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const selected = selectPaths({ root, projectDir, otherDir, symlinkDir, argsFile });
    const ctx = {
      cwd: selected.parentCwd,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => projectTrusted,
    };
    const result = await tools
      .get('subagent')
      .execute('1', { task: 'one', cwd: selected.cwd }, undefined, undefined, ctx);
    const args: string[] = JSON.parse(fs.readFileSync(argsFile, 'utf8').trim());
    return { result, args };
  } finally {
    process.env['PATH'] = previousPath;
    if (previousArgv1 === undefined) delete process.argv[1];
    else process.argv[1] = previousArgv1;
    if (previousDepth === undefined) delete process.env['PI_SUBAGENT_DEPTH'];
    else process.env['PI_SUBAGENT_DEPTH'] = previousDepth;
    if (previousMaxDepth === undefined) delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    else process.env['PI_SUBAGENT_MAX_DEPTH'] = previousMaxDepth;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('user delegating to a symlink of the parent cwd keeps the parent trust decision', async () => {
  const { result, args } = await runWithMockPi(({ projectDir, symlinkDir }) => ({
    parentCwd: projectDir,
    cwd: symlinkDir,
  }));
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(args.includes('--approve'), `child args did not carry trust: ${args.join(' ')}`);
});

test('user delegating to a symlink of the parent cwd keeps a denied trust decision', async () => {
  const { result, args } = await runWithMockPi(
    ({ projectDir, symlinkDir }) => ({ parentCwd: projectDir, cwd: symlinkDir }),
    false,
  );
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(args.includes('--no-approve'), `child args did not deny trust: ${args.join(' ')}`);
});

test(
  'user delegating to a differently cased path of the parent cwd keeps the parent trust decision',
  { skip: process.platform !== 'darwin' },
  async () => {
    const { result, args } = await runWithMockPi(({ root, projectDir }) => ({
      parentCwd: projectDir,
      cwd: path.join(root, 'PROJECT'),
    }));
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.ok(args.includes('--approve'), `child args did not carry trust: ${args.join(' ')}`);
  },
);

test(
  'user delegating to a differently cased path of the parent cwd keeps a denied trust decision',
  { skip: process.platform !== 'darwin' },
  async () => {
    const { result, args } = await runWithMockPi(
      ({ root, projectDir }) => ({
        parentCwd: projectDir,
        cwd: path.join(root, 'PROJECT'),
      }),
      false,
    );
    assert.equal(result.isError, undefined, result.content[0]?.text);
    assert.ok(args.includes('--no-approve'), `child args did not deny trust: ${args.join(' ')}`);
  },
);

test('user delegating to a different directory does not carry the parent trust decision', async () => {
  const { result, args } = await runWithMockPi(({ projectDir, otherDir }) => ({
    parentCwd: projectDir,
    cwd: otherDir,
  }));
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(!args.includes('--approve'));
  assert.ok(!args.includes('--no-approve'));
});

test('user delegating from a missing directory does not carry the parent trust decision', async () => {
  const { result, args } = await runWithMockPi(({ root, otherDir }) => ({
    parentCwd: path.join(root, 'missing'),
    cwd: otherDir,
  }));
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(!args.includes('--approve'));
  assert.ok(!args.includes('--no-approve'));
});
