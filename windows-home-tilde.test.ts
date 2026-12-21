import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

test(
  'user on Windows delegating with a backslash home cwd gets a subagent in that home folder',
  { timeout: 10000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-win-home-'));
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const project = path.join(home, 'project');
    const work = path.join(root, 'work');
    const cwdFile = path.join(root, 'child-cwd');
    fs.mkdirSync(binDir);
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(work);
    fs.writeFileSync(
      path.join(binDir, 'pi'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(cwdFile)}, process.cwd() + '\\n');
const message = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Done' }],
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  stopReason: 'stop',
};
process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n');
`,
      { mode: 0o755 },
    );
    const previousPath = process.env['PATH'];
    const previousHome = process.env['HOME'];
    const previousArgv = process.argv;
    const previousDepth = process.env['PI_SUBAGENT_DEPTH'];
    const previousMaxDepth = process.env['PI_SUBAGENT_MAX_DEPTH'];
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    process.env['PATH'] = `${binDir}${path.delimiter}${previousPath ?? ''}`;
    process.env['HOME'] = home;
    delete process.env['PI_SUBAGENT_DEPTH'];
    delete process.env['PI_SUBAGENT_MAX_DEPTH'];
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    try {
      process.argv = [previousArgv[0] ?? '', path.join(root, 'missing')];
      const tools = new Map<string, any>();
      const pi = {
        registerTool: (tool: any) => tools.set(tool.name, tool),
        sendMessage: () => {},
        on: () => {},
        getSettings: () => ({}),
        getActiveTools: () => ['subagent'],
        getAllTools: () => [{ name: 'subagent', exposure: 'direct' }],
      } as unknown as ExtensionAPI;
      extension(pi);
      const result = await tools
        .get('subagent')
        .execute('1', { task: 'Say hello', cwd: '~\\project' }, undefined, undefined, {
          cwd: work,
          hasUI: false,
          mode: 'tui',
          model: { provider: 'p', id: 'm', contextWindow: 1000 },
          thinkingLevel: 'off',
          isProjectTrusted: () => true,
        });
      assert.equal(result.isError, undefined, result.content[0]?.text);
      assert.equal(fs.readFileSync(cwdFile, 'utf8').trim(), fs.realpathSync(project));
    } finally {
      process.argv = previousArgv;
      if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
      process.env['PATH'] = previousPath ?? '';
      if (previousHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previousHome;
      if (previousDepth === undefined) delete process.env['PI_SUBAGENT_DEPTH'];
      else process.env['PI_SUBAGENT_DEPTH'] = previousDepth;
      if (previousMaxDepth === undefined) delete process.env['PI_SUBAGENT_MAX_DEPTH'];
      else process.env['PI_SUBAGENT_MAX_DEPTH'] = previousMaxDepth;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
