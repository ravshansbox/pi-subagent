import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import { pathToFileURL } from 'node:url';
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
  expect.fail(`${path.basename(file)} not written`);
}

test(
  'user delegating to a subagent that spawns a nested subagent keeps a process started by the nested subagent running until session shutdown',
  { timeout: 15000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-nested-orphan-'));
    const pidFile = path.join(dir, 'nested-process-pid');
    const extensionUrl = pathToFileURL(path.resolve('index.ts')).href;
    const mockPath = path.join(dir, 'mock-pi.mjs');
    fs.writeFileSync(
      mockPath,
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const depth = Number(process.env.PI_SUBAGENT_DEPTH ?? '0');
const readStdin = async () => { const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); return Buffer.concat(chunks).toString('utf8'); };
await readStdin();
if (depth === 2) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', env: { ...process.env } });
  child.unref();
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  const message = { role: 'assistant', content: [{ type: 'text', text: 'inner done' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: 'stop' };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
} else {
  const { default: extension } = await import(${JSON.stringify(extensionUrl)});
  const tools = new Map();
  const handlers = {};
  const pi = {
    registerTool: (t) => tools.set(t.name, t),
    sendMessage: () => {},
    on: (e, h) => (handlers[e] ??= []).push(h),
    getSettings: () => ({}),
    getActiveTools: () => ['subagent'],
    getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
  };
  extension(pi);
  const ctx = { cwd: ${JSON.stringify(dir)}, hasUI: false, mode: 'json', model: { provider: 'p', id: 'm', contextWindow: 1000 }, thinkingLevel: 'off', isProjectTrusted: () => true };
  const result = await tools.get('subagent').execute('1', { task: 'inner' }, undefined, undefined, ctx);
  if (result.isError) throw new Error(result.content[0].text);
  for (const handler of handlers['session_shutdown'] ?? []) await handler();
  const message = { role: 'assistant', content: [{ type: 'text', text: 'outer done' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: 'stop' };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
}
`,
    );
    delete process.env['PI_SUBAGENT_DEPTH'];
    delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    process.argv[1] = mockPath;
    const tools = new Map<string, any>();
    const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
    const pi = {
      registerTool: (t: any) => tools.set(t.name, t),
      sendMessage: () => {},
      on: (e: string, h: (...args: unknown[]) => unknown) => (handlers[e] ??= []).push(h),
      getSettings: () => ({}),
      getActiveTools: () => ['subagent'],
      getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
    } as unknown as ExtensionAPI;
    extension(pi);
    const ctx = {
      cwd: dir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const result = await tools
      .get('subagent')
      .execute('1', { task: 'outer' }, undefined, undefined, ctx);
    expect(result.isError, result.content[0]?.text).toBe(undefined);
    const descendantPid = await waitForPid(pidFile);
    try {
      expect(
        isProcessRunning(descendantPid),
        'process started by a completed nested subagent stopped before session shutdown',
      ).toBe(true);
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      expect(
        isProcessRunning(descendantPid),
        'process started by a completed nested subagent survived session shutdown',
      ).toBe(false);
    } finally {
      try {
        process.kill(descendantPid, 'SIGKILL');
      } catch {
        // The process may already have stopped.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
