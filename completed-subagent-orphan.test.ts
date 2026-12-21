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
  for (let index = 0; index < 200; index++) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
    if (/^[1-9]\d*$/.test(text)) return Number(text);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`${path.basename(file)} not written`);
}

test(
  'user shutting down the session stops a process started by a completed subagent',
  { timeout: 10000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-completed-orphan-'));
    const binDir = path.join(root, 'bin');
    const projectDir = path.join(root, 'project');
    const sleepPidFile = path.join(projectDir, 'sleep.pid');
    fs.mkdirSync(binDir);
    fs.mkdirSync(projectDir);
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
    const helperPath = path.join(root, 'helper.cjs');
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
setTimeout(() => {}, 300);
`,
    );
    fs.writeFileSync(
      path.join(binDir, 'pi'),
      `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
const helper = spawn(process.execPath, [${JSON.stringify(helperPath)}], { stdio: 'ignore' });
helper.unref();
setTimeout(() => {
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: 'started the server' }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
    stopReason: 'stop',
  };
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
}, 500);
`,
      { mode: 0o755 },
    );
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
      const ctx = {
        cwd: projectDir,
        hasUI: false,
        mode: 'tui',
        model: { provider: 'p', id: 'm', contextWindow: 1000 },
        thinkingLevel: 'off',
        isProjectTrusted: () => true,
      };
      const result = await tools
        .get('subagent')
        .execute('1', { task: 'start the server' }, undefined, undefined, ctx);
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      const sleepPid = await waitForPid(sleepPidFile);
      try {
        assert.equal(
          isProcessRunning(sleepPid),
          true,
          'sleep should be running after the subagent',
        );
        for (const handler of handlers['session_shutdown'] ?? []) await handler();
        assert.equal(
          isProcessRunning(sleepPid),
          false,
          'a process started by a completed subagent survived session shutdown',
        );
      } finally {
        try {
          process.kill(sleepPid, 'SIGKILL');
        } catch {
          // The process may already have stopped.
        }
      }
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
  },
);
