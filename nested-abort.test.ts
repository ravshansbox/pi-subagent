import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function isProcessRunning(pid: number): boolean {
  const { stdout, error } = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
    encoding: 'utf8',
  });
  if (error) throw error;
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

async function waitForPid(file: string): Promise<number> {
  for (let i = 0; i < 500; i++) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (/^[1-9]\d*$/.test(text)) return Number(text);
    } catch {
      // The pid file may not exist yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${path.basename(file)} was not written`);
}

function killPid(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The process may already have stopped.
  }
}

test(
  'aborting a subagent stops a descendant started by a nested subagent',
  { timeout: 25000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-nested-'));
    const pidFile = path.join(dir, 'nested-process-pid');
    const extensionUrl = pathToFileURL(path.resolve('index.ts')).href;
    const mockPath = path.join(dir, 'mock-pi.mjs');
    fs.writeFileSync(
      mockPath,
      `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const depth = Number(process.env.PI_SUBAGENT_DEPTH ?? '0');
const readStdin = async () => { const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
const task = (await readStdin()) || process.argv[process.argv.length - 1] || '';
if (depth === 2) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { ...process.env } });
  child.unref();
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  const message = { role: 'assistant', content: [{ type: 'text', text: 'inner done' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: 'stop' };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
} else {
  const { default: extension } = await import(${JSON.stringify(extensionUrl)});
  const tools = new Map();
  const pi = {
    registerTool: (t) => tools.set(t.name, t),
    sendMessage: () => {},
    on: () => {},
    getSettings: () => ({}),
    getActiveTools: () => ['subagent'],
    getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
  };
  extension(pi);
  const ctx = { cwd: ${JSON.stringify(dir)}, hasUI: false, mode: 'json', model: { provider: 'p', id: 'm', contextWindow: 1000 }, thinkingLevel: 'off', isProjectTrusted: () => true };
  await tools.get('subagent').execute('1', { task: 'inner' }, undefined, undefined, ctx);
  setInterval(() => {}, 1000);
}
`,
    );
    delete process.env['PI_SUBAGENT_DEPTH'];
    delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    process.argv[1] = mockPath;
    const tools = new Map<string, any>();
    const pi = {
      registerTool: (t: any) => tools.set(t.name, t),
      sendMessage: () => {},
      on: () => {},
      getSettings: () => ({}),
      getActiveTools: () => ['subagent'],
      getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const tool = tools.get('subagent');
    const ctx = {
      cwd: dir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const controller = new AbortController();
    const run = tool.execute('1', { task: 'outer' }, controller.signal, undefined, ctx);
    let descendantPid = 0;
    try {
      descendantPid = await waitForPid(pidFile);
      controller.abort();
      await expect(run).rejects.toThrow(/aborted/);
      expect(isProcessRunning(descendantPid), 'nested descendant survived abort').toBe(false);
    } finally {
      controller.abort();
      await run.catch(() => {});
      killPid(descendantPid);
    }
  },
);

test(
  'aborting a nested subagent leaves an ancestor-owned process running',
  { timeout: 15000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-nested-ancestor-'));
    const ancestorPidFile = path.join(dir, 'ancestor-pid');
    const innerPidFile = path.join(dir, 'inner-pid');
    const extensionUrl = pathToFileURL(path.resolve('index.ts')).href;
    const mockPath = path.join(dir, 'mock-pi.mjs');
    fs.writeFileSync(
      mockPath,
      `
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
const depth = Number(process.env.PI_SUBAGENT_DEPTH ?? '0');
const readStdin = async () => { const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
await readStdin();
const startDetached = (pidFile) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { ...process.env } });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
};
if (depth === 2) {
  startDetached(${JSON.stringify(innerPidFile)});
  setInterval(() => {}, 1000);
} else {
  startDetached(${JSON.stringify(ancestorPidFile)});
  const { default: extension } = await import(${JSON.stringify(extensionUrl)});
  const tools = new Map();
  const pi = {
    registerTool: (t) => tools.set(t.name, t),
    sendMessage: () => {},
    on: () => {},
    getSettings: () => ({}),
    getActiveTools: () => ['subagent'],
    getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
  };
  extension(pi);
  const ctx = { cwd: ${JSON.stringify(dir)}, hasUI: false, mode: 'json', model: { provider: 'p', id: 'm', contextWindow: 1000 }, thinkingLevel: 'off', isProjectTrusted: () => true };
  const controller = new AbortController();
  const run = tools.get('subagent').execute('1', { task: 'inner' }, controller.signal, undefined, ctx);
  while (!existsSync(${JSON.stringify(innerPidFile)})) await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await run.catch(() => {});
  const message = { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: 'stop' };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
}
`,
    );
    delete process.env['PI_SUBAGENT_DEPTH'];
    delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    process.argv[1] = mockPath;
    const tools = new Map<string, any>();
    const pi = {
      registerTool: (t: any) => tools.set(t.name, t),
      sendMessage: () => {},
      on: () => {},
      getSettings: () => ({}),
      getActiveTools: () => ['subagent'],
      getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const tool = tools.get('subagent');
    const ctx = {
      cwd: dir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const result = await tool.execute('1', { task: 'outer' }, undefined, undefined, ctx);
    expect(result.isError).toBe(undefined);
    const ancestorPid = await waitForPid(ancestorPidFile);
    const innerPid = await waitForPid(innerPidFile);
    try {
      expect(isProcessRunning(innerPid), 'inner descendant survived abort').toBe(false);
      expect(isProcessRunning(ancestorPid), 'ancestor process was signalled').toBe(true);
    } finally {
      for (const pid of [ancestorPid, innerPid]) killPid(pid);
    }
  },
);
