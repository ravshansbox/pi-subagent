import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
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

test(
  'user running a background_bash command installed in the Pi bin directory finds it on PATH',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-bg-path-'));
    const agentDir = path.join(directory, 'agent');
    const binDir = path.join(agentDir, 'bin');
    const emptyPath = path.join(directory, 'empty-path');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(emptyPath);
    fs.writeFileSync(path.join(binDir, 'pi-env-tool'), '#!/bin/sh\necho pi-env-tool-ok\n', {
      mode: 0o755,
    });
    const { bashTool, handlers } = setupBackgroundBash();
    const ctx = {
      cwd: directory,
      hasUI: false,
      mode: 'tui',
      model: { provider: 'p', id: 'm', contextWindow: 1000 },
      thinkingLevel: 'off',
      isProjectTrusted: () => true,
    };
    const previousPath = process.env['PATH'];
    const previousAgentDir = process.env['PI_CODING_AGENT_DIR'];
    process.env['PATH'] = emptyPath;
    process.env['PI_CODING_AGENT_DIR'] = agentDir;
    try {
      const result = await bashTool.execute(
        '1',
        { command: 'pi-env-tool' },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(result.isError, undefined, result.content[0]?.text);
      const match = (result.content[0]?.text ?? '').match(/Output is logged at (.*)\.$/);
      assert.ok(match, result.content[0]?.text);
      const log = await waitForLog(match[1]!, 'pi-env-tool-ok');
      assert.equal(log, 'pi-env-tool-ok\n');
      for (const handler of handlers['session_shutdown'] ?? []) await handler();
    } finally {
      if (previousPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = previousPath;
      if (previousAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
      else process.env['PI_CODING_AGENT_DIR'] = previousAgentDir;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
