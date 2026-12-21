import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function isProcessRunning(pid: number): boolean {
  const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

async function waitForPid(file: string): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (/^[1-9]\d*$/.test(text)) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`${path.basename(file)} not written`);
}

function createMockPi(root: string, binDir: string, projectDir: string, sleepPidFile: string) {
  fs.mkdirSync(binDir);
  fs.mkdirSync(projectDir);
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  const helperPath = path.join(root, 'helper.cjs');
  const piPidFile = path.join(projectDir, 'pi.pid');
  fs.writeFileSync(
    helperPath,
    `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const child = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore', env: { ...process.env } });
if (!child.pid) process.exit(1);
child.unref();
const target = ${JSON.stringify(sleepPidFile)};
fs.writeFileSync(target + '.tmp', String(child.pid));
fs.renameSync(target + '.tmp', target);
`,
  );
  fs.writeFileSync(
    path.join(binDir, 'pi'),
    `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
const piPidTarget = ${JSON.stringify(piPidFile)};
fs.writeFileSync(piPidTarget + '.tmp', String(process.pid));
fs.renameSync(piPidTarget + '.tmp', piPidTarget);
const helper = spawn(process.execPath, [${JSON.stringify(helperPath)}], { stdio: 'ignore' });
helper.unref();
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  return piPidFile;
}

function createSubagentPi() {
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
    getActiveTools: () => ['subagent'],
    getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
  } as unknown as ExtensionAPI;
  extension(pi);
  return { tools, handlers, sent };
}

async function withMockPi(
  run: (options: {
    root: string;
    projectDir: string;
    sleepPidFile: string;
    piPidFile: string;
  }) => Promise<void>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-detached-subagent-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  const sleepPidFile = path.join(projectDir, 'sleep.pid');
  const piPidFile = createMockPi(root, binDir, projectDir, sleepPidFile);
  const previousPath = process.env['PATH'];
  const previousArgv1 = process.argv[1];
  const previousDepth = process.env['PI_SUBAGENT_DEPTH'];
  const previousMaxDepth = process.env['PI_SUBAGENT_MAX_DEPTH'];
  process.env['PATH'] = `${binDir}:${previousPath ?? ''}`;
  process.argv[1] = path.join(root, 'missing');
  delete process.env['PI_SUBAGENT_DEPTH'];
  delete process.env['PI_SUBAGENT_MAX_DEPTH'];
  try {
    await run({ root, projectDir, sleepPidFile, piPidFile });
  } finally {
    process.env['PATH'] = previousPath;
    if (previousArgv1 === undefined) delete process.argv[1];
    else process.argv[1] = previousArgv1;
    if (previousDepth === undefined) delete process.env['PI_SUBAGENT_DEPTH'];
    else process.env['PI_SUBAGENT_DEPTH'] = previousDepth;
    if (previousMaxDepth === undefined) delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    else process.env['PI_SUBAGENT_MAX_DEPTH'] = previousMaxDepth;
    for (const file of [sleepPidFile, piPidFile]) {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!/^[1-9]\d*$/.test(text)) continue;
      try {
        process.kill(Number(text), 'SIGKILL');
      } catch {
        // The process may already have stopped.
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function makeSubagentContext(cwd: string) {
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
  'user shutting down the session stops a detached system binary started by background_bash',
  { timeout: 10000, skip: process.platform !== 'darwin' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-detached-system-'));
    const pidFile = path.join(dir, 'sleep.pid');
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
      getActiveTools: () => ['background_bash'],
      getAllTools: () => [{ name: 'background_bash', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const bashTool = tools.get('background_bash');
    assert.ok(bashTool);
    const ctx = {
      cwd: dir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const helper = `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore',env:{...process.env}});if(!c.pid)process.exit(1);c.unref();const target=${JSON.stringify(pidFile)};fs.writeFileSync(target+'.tmp',String(c.pid));fs.renameSync(target+'.tmp',target);`;
    const result = await bashTool.execute(
      '1',
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(helper)}` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    const sleepPid = await waitForPid(pidFile);
    for (let i = 0; i < 200 && sent.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(sent.length > 0, 'completion notice not sent');
    try {
      assert.equal(isProcessRunning(sleepPid), true, 'sleep should be running before shutdown');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      assert.equal(
        isProcessRunning(sleepPid),
        false,
        'detached /bin/sleep survived session shutdown',
      );
    } finally {
      try {
        process.kill(sleepPid, 'SIGKILL');
      } catch {
        // The process may already have stopped.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'user aborting a subagent stops a detached system binary it started',
  { timeout: 10000, skip: process.platform !== 'darwin' },
  async () => {
    await withMockPi(async ({ projectDir, sleepPidFile, piPidFile }) => {
      const { tools } = createSubagentPi();
      const controller = new AbortController();
      const run = tools
        .get('subagent')
        .execute(
          '1',
          { task: 'start a detached system binary' },
          controller.signal,
          undefined,
          makeSubagentContext(projectDir),
        );
      await waitForPid(piPidFile);
      const sleepPid = await waitForPid(sleepPidFile);
      assert.equal(isProcessRunning(sleepPid), true, 'sleep should be running before abort');
      controller.abort();
      await assert.rejects(run, /aborted/);
      assert.equal(
        isProcessRunning(sleepPid),
        false,
        'detached /bin/sleep started by subagent survived abort',
      );
    });
  },
);

test(
  'user shutting down the session stops a detached system binary started by a background subagent',
  { timeout: 10000, skip: process.platform !== 'darwin' },
  async () => {
    await withMockPi(async ({ projectDir, sleepPidFile, piPidFile }) => {
      const { tools, handlers } = createSubagentPi();
      const result = await tools
        .get('subagent')
        .execute(
          '1',
          { task: 'start a detached system binary', background: true },
          undefined,
          undefined,
          makeSubagentContext(projectDir),
        );
      assert.match(result.content[0]?.text ?? '', /^Started background subagent job 1\./);
      await waitForPid(piPidFile);
      const sleepPid = await waitForPid(sleepPidFile);
      assert.equal(isProcessRunning(sleepPid), true, 'sleep should be running before shutdown');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      assert.equal(
        isProcessRunning(sleepPid),
        false,
        'detached /bin/sleep started by background subagent survived session shutdown',
      );
    });
  },
);
