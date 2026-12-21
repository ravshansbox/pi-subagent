import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assertAbortStopsSubagent(platform?: NodeJS.Platform) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-no-ps-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  const pidFile = path.join(projectDir, 'pid');
  fs.mkdirSync(binDir);
  fs.mkdirSync(projectDir);
  fs.writeFileSync(
    path.join(binDir, 'pi'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  const previousPath = process.env['PATH'];
  const previousArgv1 = process.argv[1];
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env['PATH'] = binDir;
  process.argv[1] = path.join(root, 'missing');
  if (platform)
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: platform });
  let pid: number | undefined;
  try {
    const tools = new Map<string, any>();
    const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    const pi = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      sendMessage: () => {},
      on: (event: string, handler: (...args: unknown[]) => unknown) => {
        (handlers[event] ??= []).push(handler);
      },
      getSettings: () => ({}),
      getActiveTools: () => ['subagent'],
      getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const tool = tools.get('subagent');
    assert.ok(tool);
    const controller = new AbortController();
    const ctx = {
      cwd: projectDir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const run = tool.execute('1', { task: 'hang' }, controller.signal, undefined, ctx);
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(pidFile), 'the subagent did not start');
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    controller.abort();
    await assert.rejects(
      Promise.race([
        run,
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('abort did not finish')), 1000),
        ),
      ]),
      /aborted/,
    );
    assert.equal(isProcessRunning(pid), false, 'the subagent process survived the abort');
    await run.catch(() => {});
  } finally {
    process.env['PATH'] = previousPath;
    if (previousArgv1 === undefined) delete process.argv[1];
    else process.argv[1] = previousArgv1;
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The process may already have stopped.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('user aborting a subagent without ps sees the subagent stop', { timeout: 10000 }, async () => {
  await assertAbortStopsSubagent();
});

test(
  'user aborting a subagent without ps or a process table sees the subagent stop',
  { timeout: 10000 },
  async () => {
    await assertAbortStopsSubagent('freebsd');
  },
);

function createNoPsDirectory(includeBash: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-no-ps-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(binDir);
  fs.mkdirSync(projectDir);
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  if (includeBash) fs.symlinkSync('/bin/bash', path.join(binDir, 'bash'));
  return { root, binDir, projectDir };
}

function loadSubagentExtension(extraTools: string[] = []) {
  const tools = new Map<string, any>();
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const sent: unknown[] = [];
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: (message: unknown) => sent.push(message),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      (handlers[event] ??= []).push(handler);
    },
    getSettings: () => ({}),
    getActiveTools: () => ['subagent', ...extraTools],
    getAllTools: () => [
      { name: 'subagent', exposure: 'direct' },
      ...extraTools.map((name) => ({ name, exposure: 'direct' })),
    ],
  } as unknown as ExtensionAPI;
  extension(pi);
  return { tools, handlers, sent };
}

function makeContext(cwd: string) {
  return {
    cwd,
    hasUI: false,
    mode: 'tui',
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'off',
    isProjectTrusted: () => true,
  };
}

test(
  'user shutting down the session without ps stops a background subagent',
  { timeout: 10000 },
  async () => {
    const { root, binDir, projectDir } = createNoPsDirectory(false);
    const pidFile = path.join(projectDir, 'pid');
    fs.writeFileSync(
      path.join(binDir, 'pi'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const previousPath = process.env['PATH'];
    const previousArgv1 = process.argv[1];
    process.env['PATH'] = binDir;
    process.argv[1] = path.join(root, 'missing');
    let pid: number | undefined;
    try {
      const { tools, handlers } = loadSubagentExtension();
      const result = await tools
        .get('subagent')
        .execute(
          '1',
          { task: 'hang', background: true },
          undefined,
          undefined,
          makeContext(projectDir),
        );
      assert.match(result.content[0]?.text ?? '', /^Started background subagent job 1\./);
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(pidFile), 'the subagent did not start');
      pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await Promise.race([
        Promise.all((handlers['session_shutdown'] ?? []).map((handler) => handler())),
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('shutdown did not finish')), 2000),
        ),
      ]);
      assert.equal(isProcessRunning(pid), false, 'the subagent process survived shutdown');
    } finally {
      process.env['PATH'] = previousPath;
      if (previousArgv1 === undefined) delete process.argv[1];
      else process.argv[1] = previousArgv1;
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The process may already have stopped.
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  'user shutting down the session without ps stops a background bash job',
  { timeout: 10000 },
  async () => {
    const { root, binDir, projectDir } = createNoPsDirectory(true);
    const pidFile = path.join(projectDir, 'pid');
    const previousPath = process.env['PATH'];
    const previousArgv1 = process.argv[1];
    process.env['PATH'] = binDir;
    process.argv[1] = path.join(root, 'missing');
    let pid: number | undefined;
    try {
      const { tools, handlers, sent } = loadSubagentExtension(['background_bash']);
      await tools.get('background_bash').execute(
        '1',
        {
          command: `echo $$ > ${JSON.stringify(pidFile)}; exec node -e 'setInterval(() => {}, 1000)'`,
        },
        undefined,
        undefined,
        makeContext(projectDir),
      );
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(pidFile), 'the background command did not start');
      pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await Promise.race([
        Promise.all((handlers['session_shutdown'] ?? []).map((handler) => handler())),
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error('shutdown did not finish')), 2000),
        ),
      ]);
      assert.equal(isProcessRunning(pid), false, 'the background command survived shutdown');
      assert.equal(sent.length, 0);
    } finally {
      process.env['PATH'] = previousPath;
      if (previousArgv1 === undefined) delete process.argv[1];
      else process.argv[1] = previousArgv1;
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The process may already have stopped.
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
