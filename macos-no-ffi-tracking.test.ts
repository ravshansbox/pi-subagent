import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

test(
  'user on macOS without node:ffi aborting or shutting down still stops detached system binaries',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-experimental-ffi',
        '--test',
        fileURLToPath(new URL('./detached-system-binary.test.ts', import.meta.url)),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  },
);

test(
  'user on macOS without node:ffi or ps aborting or shutting down still stops processes',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-experimental-ffi',
        '--test',
        fileURLToPath(new URL('./stop-without-ps.test.ts', import.meta.url)),
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  },
);
