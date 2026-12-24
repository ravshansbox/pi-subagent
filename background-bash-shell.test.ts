import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, test } from 'vitest';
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
  expect(bashTool).toBeTruthy();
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
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      const match = (result.content[0]?.text ?? '').match(/Output is logged at (.*)\.$/);
      expect(match).toBeTruthy();
      const log = await waitForLog(match[1]!, 'from-configured-shell');
      expect(log).toBe('from-configured-shell\n');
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
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      const match = (result.content[0]?.text ?? '').match(/Output is logged at (.*)\.$/);
      expect(match).toBeTruthy();
      const log = await waitForLog(match[1]!, 'from-prefix');
      expect(log).toBe('from-prefix\n');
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
      expect(result.isError, result.content[0]?.text).toBe(undefined);
      childPid = await waitForPid(childPidFile);
      expect(isProcessRunning(childPid)).toBeTruthy();
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
      expect(isProcessRunning(childPid), 'child survived session shutdown').toBe(false);
      expect(sent.length).toBe(0);
      expect(fs.readFileSync(path.join(directory, 'marker'), 'utf8')).toBe(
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

async function runOneShotWithZsh(command: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-zsh-'));
  const { bashTool, handlers } = setupBackgroundBash({ shellPath: '/bin/zsh' });
  const ctx = {
    cwd: directory,
    hasUI: false,
    mode: 'print',
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'off',
    isProjectTrusted: () => true,
  };
  try {
    const result = await bashTool.execute('1', { command }, undefined, undefined, ctx);
    const text: string = result.content[0]?.text ?? '';
    const match = text.match(/Output: (.*output\.log)/);
    expect(match, text).toBeTruthy();
    return { text, log: fs.readFileSync(match![1]!, 'utf8') };
  } finally {
    for (const handler of handlers['session_shutdown'] ?? []) await handler();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test(
  'user configuring zsh as shellPath sees a successful background_bash command exit with code 0',
  { timeout: 10000, skip: !fs.existsSync('/bin/zsh') },
  async () => {
    const { text, log } = await runOneShotWithZsh('echo ok');
    expect(text).toContain('exited with code 0.');
    expect(log).toBe('ok\n');
  },
);

test(
  'user configuring zsh as shellPath sees the real exit code of a failing background_bash command',
  { timeout: 10000, skip: !fs.existsSync('/bin/zsh') },
  async () => {
    const { text, log } = await runOneShotWithZsh('exit 3');
    expect(text).toContain('exited with code 3.');
    expect(log).toBe('');
  },
);

test(
  'user configuring zsh as shellPath sees the terminating signal of a killed background_bash command',
  { timeout: 30000, skip: !fs.existsSync('/bin/zsh') },
  async () => {
    for (const name of ['TERM', 'HUP', 'QUIT']) {
      const { text } = await runOneShotWithZsh(`sh -c 'kill -${name} $$'`);
      expect(text).toContain(`was terminated by signal SIG${name}.`);
    }
  },
);
