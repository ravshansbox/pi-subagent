import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

test(
  'user running a completed background_bash command without ps or /proc sees the job shell record removed',
  { timeout: 10000, skip: process.platform === 'win32' },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-no-ps-cleanup-'));
    const emptyPath = path.join(root, 'empty-path');
    fs.mkdirSync(emptyPath);
    const previousPath = process.env['PATH'];
    const previousTmpdir = process.env['TMPDIR'];
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    const tools = new Map<string, any>();
    const sent: unknown[] = [];
    process.env['PATH'] = emptyPath;
    process.env['TMPDIR'] = root;
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'freebsd' });
    try {
      const pi = {
        registerTool: (tool: any) => tools.set(tool.name, tool),
        sendMessage: (message: unknown) => sent.push(message),
        on: () => {},
        getSettings: () => ({}),
        getActiveTools: () => ['background_bash'],
        getAllTools: () => [{ name: 'background_bash', exposure: 'direct' }],
      } as unknown as ExtensionAPI;
      extension(pi);
      const result = await tools
        .get('background_bash')
        .execute('1', { command: 'echo hi' }, undefined, undefined, {
          cwd: root,
          hasUI: false,
          mode: 'tui',
          model: { provider: 'p', id: 'm', contextWindow: 1000 },
          thinkingLevel: 'off',
          isProjectTrusted: () => true,
        });
      assert.equal(result.isError, undefined, result.content[0]?.text);
      for (let attempt = 0; attempt < 100 && sent.length === 0; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(sent.length, 1, 'completion notice was not sent');
      const shellRecords = () =>
        fs.readdirSync(root).filter((name) => name.startsWith('pi-subagent-shells-'));
      for (let attempt = 0; attempt < 125 && shellRecords().length > 0; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(
        shellRecords(),
        [],
        'completed background job kept its shell record temp directory',
      );
    } finally {
      process.env['PATH'] = previousPath;
      if (previousTmpdir === undefined) delete process.env['TMPDIR'];
      else process.env['TMPDIR'] = previousTmpdir;
      if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
