import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function setupBackgroundBash() {
  const tools = new Map<string, any>();
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: () => {},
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
  return { bashTool, handlers };
}

async function waitForPid(file: string): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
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

function isProcessRunning(pid: number): boolean {
  const { stdout, error } = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
    encoding: 'utf8',
  });
  if (error) throw error;
  const state = stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

test(
  'user stopping a background_bash command by its returned pid stops the command',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-pid-'));
    const childPidFile = path.join(directory, 'child.pid');
    const { bashTool, handlers } = setupBackgroundBash();
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    let returnedPid: number | undefined;
    let childPid: number | undefined;
    try {
      const result = await bashTool.execute(
        '1',
        {
          command: `sleep 60 & echo $! > ${JSON.stringify(childPidFile)}; wait`,
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      const match = (result.content[0]?.text ?? '').match(/\(pid (\d+)\)/);
      expect(match).toBeTruthy();
      returnedPid = Number(match[1]);
      childPid = await waitForPid(childPidFile);
      expect(isProcessRunning(childPid), 'the command did not start').toBe(true);
      process.kill(returnedPid, 'SIGTERM');
      for (let attempt = 0; attempt < 100 && isProcessRunning(childPid); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        isProcessRunning(childPid),
        'the command survived when the user stopped the returned pid',
      ).toBe(false);
    } finally {
      for (const pid of [childPid, returnedPid])
        if (pid !== undefined) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may already have stopped.
          }
        }
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user running a whitespace-only background_bash command gets an exit code of 0',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-empty-'));
    const { bashTool, handlers } = setupBackgroundBash();
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'print',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    try {
      const result = await bashTool.execute('1', { command: '   \n' }, undefined, undefined, ctx);
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      expect(result.content[0]?.text ?? '').toMatch(/exited with code 0\./);
    } finally {
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user sending SIGINT to the background_bash pid stops the started command',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-int-'));
    const childPidFile = path.join(directory, 'child.pid');
    const { bashTool, handlers } = setupBackgroundBash();
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    let returnedPid: number | undefined;
    let childPid: number | undefined;
    try {
      const result = await bashTool.execute(
        '1',
        {
          command: `sh -c 'echo $$ > "$1"; exec sleep 60' sh ${JSON.stringify(childPidFile)}`,
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      const match = (result.content[0]?.text ?? '').match(/\(pid (\d+)\)/);
      expect(match).toBeTruthy();
      returnedPid = Number(match[1]);
      childPid = await waitForPid(childPidFile);
      expect(isProcessRunning(childPid), 'the command did not start').toBe(true);
      process.kill(returnedPid, 'SIGINT');
      for (let attempt = 0; attempt < 100 && isProcessRunning(childPid); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        isProcessRunning(childPid),
        'the command survived when the user sent SIGINT to the returned pid',
      ).toBe(false);
    } finally {
      for (const pid of [childPid, returnedPid])
        if (pid !== undefined) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may already have stopped.
          }
        }
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user sending SIGTERM to the background_bash pid stops a command that has a later command',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-pid-chain-'));
    const childPidFile = path.join(directory, 'child.pid');
    const { bashTool, handlers } = setupBackgroundBash();
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    let returnedPid: number | undefined;
    let childPid: number | undefined;
    try {
      const result = await bashTool.execute(
        '1',
        {
          command: `sh -c 'echo $$ > ${JSON.stringify(childPidFile)}; exec sleep 60'; echo done`,
        },
        undefined,
        undefined,
        ctx,
      );
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      const match = (result.content[0]?.text ?? '').match(/\(pid (\d+)\)/);
      expect(match).toBeTruthy();
      returnedPid = Number(match[1]);
      childPid = await waitForPid(childPidFile);
      expect(isProcessRunning(childPid), 'the command did not start').toBe(true);
      process.kill(returnedPid, 'SIGTERM');
      for (let attempt = 0; attempt < 100 && isProcessRunning(childPid); attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        isProcessRunning(childPid),
        'the command survived when the user stopped the returned pid',
      ).toBe(false);
    } finally {
      for (const pid of [childPid, returnedPid])
        if (pid !== undefined) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may already have stopped.
          }
        }
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
