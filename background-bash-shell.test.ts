import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function setupBackgroundBash(settings: Record<string, unknown>) {
  const tools = new Map<string, any>();
  const sent: string[] = [];
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: (message: { content: string }) => {
      sent.push(message.content);
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      (handlers[event] ??= []).push(handler);
    },
    getSettings: () => settings,
    getActiveTools: () => ['background_bash'],
    getAllTools: () => [{ name: 'background_bash', exposure: 'direct' }],
  } as unknown as ExtensionAPI;
  extension(pi);
  const bashTool = tools.get('background_bash');
  assert.ok(bashTool);
  return { bashTool, handlers, sent };
}

async function waitForLog(logPath: string, expected: string) {
  let log = '';
  for (let attempt = 0; attempt < 100; attempt++) {
    log = fs.readFileSync(logPath, 'utf8');
    if (log.includes(expected)) return log;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return log;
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

function createWrapperShell(directory: string): string {
  const shellPath = path.join(directory, 'wrapper-shell');
  fs.writeFileSync(
    shellPath,
    `#!/bin/sh\nBACKGROUND_SHELL_MARKER=from-configured-shell\nexport BACKGROUND_SHELL_MARKER\nexec /bin/sh "$@"\n`,
    { mode: 0o755 },
  );
  return shellPath;
}

test(
  'user configuring shellPath gets a background_bash command that runs with that shell',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-shell-'));
    const emptyPath = path.join(directory, 'empty-path');
    fs.mkdirSync(emptyPath);
    const { bashTool, handlers } = setupBackgroundBash({
      shellPath: createWrapperShell(directory),
    });
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const previousPath = process.env['PATH'];
    process.env['PATH'] = emptyPath;
    try {
      const result = await bashTool.execute(
        '1',
        { command: `printf '%s\\n' "$BACKGROUND_SHELL_MARKER"` },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, undefined, result.content[0]?.text);
      const match = (result.content[0]?.text ?? '').match(/Output is logged at (.*)\.$/);
      assert.ok(match, result.content[0]?.text);
      const log = await waitForLog(match[1]!, 'from-configured-shell');
      assert.equal(log, 'from-configured-shell\n');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
    } finally {
      process.env['PATH'] = previousPath;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user configuring shellCommandPrefix sees the prefix in a background_bash command',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-prefix-'));
    const { bashTool, handlers } = setupBackgroundBash({
      shellCommandPrefix: 'BACKGROUND_PREFIX=from-prefix',
    });
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    try {
      const result = await bashTool.execute(
        '1',
        { command: `printf '%s\\n' "$BACKGROUND_PREFIX"` },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, undefined, result.content[0]?.text);
      const match = (result.content[0]?.text ?? '').match(/Output is logged at (.*)\.$/);
      assert.ok(match, result.content[0]?.text);
      const log = await waitForLog(match[1]!, 'from-prefix');
      assert.equal(log, 'from-prefix\n');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'user shutting down the session stops a background_bash job running under a custom shell',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-custom-shutdown-'));
    const childPidFile = path.join(directory, 'child-pid');
    const { bashTool, handlers, sent } = setupBackgroundBash({
      shellPath: createWrapperShell(directory),
    });
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    let childPid: number | undefined;
    try {
      const result = await bashTool.execute(
        '1',
        {
          command: `printf '%s\\n' "$BACKGROUND_SHELL_MARKER" > ${JSON.stringify(path.join(directory, 'marker'))}; sleep 60 & echo $! > ${JSON.stringify(childPidFile)}; wait`,
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, undefined, result.content[0]?.text);
      childPid = await waitForPid(childPidFile);
      assert.ok(isProcessRunning(childPid), 'child not running before shutdown');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      assert.equal(isProcessRunning(childPid), false, 'child survived session shutdown');
      assert.equal(sent.length, 0);
      assert.equal(
        fs.readFileSync(path.join(directory, 'marker'), 'utf8'),
        'from-configured-shell\n',
      );
    } finally {
      if (childPid !== undefined) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // The process may already have stopped.
        }
      }
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
