import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

function setupBackgroundBash(settings: Record<string, unknown>) {
  const tools = new Map<string, any>();
  const handlers: Record<string, ((...args: unknown[]) => unknown)[]> = {};
  const pi = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    sendMessage: () => {},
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
  return { bashTool, handlers };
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

function createWrapperShell(shellPath: string): string {
  fs.mkdirSync(path.dirname(shellPath), { recursive: true });
  fs.writeFileSync(
    shellPath,
    `#!/bin/sh\nBACKGROUND_SHELL_MARKER=from-configured-shell\nexport BACKGROUND_SHELL_MARKER\nexec /bin/sh "$@"\n`,
    { mode: 0o755 },
  );
  return shellPath;
}

async function runBackgroundBashWithShell(shellPath: string, home: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-shell-tilde-'));
  const { bashTool, handlers } = setupBackgroundBash({ shellPath });
  const ctx = {
    cwd: directory,
    hasUI: false,
    mode: 'tui',
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'off',
    isProjectTrusted: () => true,
  };
  const previousHome = process.env['HOME'];
  process.env['HOME'] = home;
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
    process.env['HOME'] = previousHome;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test(
  'user setting a shellPath under ~ gets a background_bash command that runs with that shell',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-shell-home-'));
    try {
      createWrapperShell(path.join(home, 'bin', 'wrapper-shell'));
      await runBackgroundBashWithShell('~/bin/wrapper-shell', home);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  'user setting a shellPath of ~ gets a background_bash command that runs with that shell',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-shell-home-'));
    const shellPath = path.join(home, 'wrapper-shell');
    try {
      createWrapperShell(shellPath);
      await runBackgroundBashWithShell('~', shellPath);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

test(
  'user setting a file URL shellPath gets a background_bash command that runs with that shell',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-shell-home-'));
    try {
      const shellPath = createWrapperShell(path.join(home, 'bin', 'wrapper-shell'));
      await runBackgroundBashWithShell(pathToFileURL(shellPath).href, home);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);
