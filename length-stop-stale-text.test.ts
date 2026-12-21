import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { total: 0 },
};
const earlierReply = {
  role: 'assistant',
  content: [
    { type: 'text', text: 'checking files' },
    { type: 'toolCall', name: 'read', arguments: { path: 'a' } },
  ],
  usage,
  stopReason: 'toolUse',
};

async function runSubagentWithMessages(messages: object[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-subagent-stale-length-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(binDir);
  fs.mkdirSync(projectDir);
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  fs.writeFileSync(
    path.join(binDir, 'pi'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
const messages = ${JSON.stringify(messages)};
const out = messages
  .map((message) => JSON.stringify({ type: 'message_end', message }) + '\\n')
  .join('');
process.stdout.write(out, () => process.exit(0));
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
    const pi = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      sendMessage: () => {},
      on: () => {},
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
    return await tools
      .get('subagent')
      .execute('1', { task: 'run a tool then reply with no text' }, undefined, undefined, ctx);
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
}

test('user running a length-stopped subagent whose last reply has no text sees the error instead of an earlier reply', async () => {
  const result = await runSubagentWithMessages([
    earlierReply,
    {
      role: 'assistant',
      content: [{ type: 'thinking', text: 'reasoning' }],
      usage,
      stopReason: 'length',
      errorMessage: 'response cut off',
    },
  ]);
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0]?.text,
    'Agent length: response cut off',
    'a stale earlier reply must not be reported as partial output or hide the error',
  );
});

test('user running a successful subagent whose last reply has no text sees no output instead of an earlier reply', async () => {
  const result = await runSubagentWithMessages([
    earlierReply,
    {
      role: 'assistant',
      content: [{ type: 'thinking', text: 'reasoning' }],
      usage,
      stopReason: 'stop',
    },
  ]);
  assert.ok(!result.isError);
  assert.equal(
    result.content[0]?.text,
    '(no output)',
    'a stale earlier reply must not be reported as the final output',
  );
});
