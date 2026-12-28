import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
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
    expect(bashTool).toBeTruthy();
    const ctx = {
      cwd: dir,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const helper = `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore',env:{...process.env}});if(!c.pid)process.exit(1);c.unref();const target=${JSON.stringify(pidFile)};fs.writeFileSync(target+'.tmp',String(c.pid));fs.renameSync(target+'.tmp',target);setTimeout(()=>{},1000);`;
    const result = await bashTool.execute(
      '1',
      { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(helper)}` },
      undefined,
      undefined,
      ctx,
    );
    expect(result.isError, JSON.stringify(result.content)).toBe(undefined);
    const sleepPid = await waitForPid(pidFile);
    for (let i = 0; i < 200 && sent.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.length > 0).toBeTruthy();
    try {
      expect(isProcessRunning(sleepPid), 'sleep should be running before shutdown').toBe(true);
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      expect(isProcessRunning(sleepPid), 'detached /bin/sleep survived session shutdown').toBe(
        false,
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
