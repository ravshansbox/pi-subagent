import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const noFfiArguments = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi')
  ? ['--no-experimental-ffi']
  : [];

const vitest = fileURLToPath(new URL('./node_modules/vitest/vitest.mjs', import.meta.url));

test(
  'user on macOS without node:ffi aborting or shutting down still stops detached system binaries',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        ...noFfiArguments,
        vitest,
        'run',
        fileURLToPath(new URL('./detached-system-binary.test.ts', import.meta.url)),
      ],
      {
        encoding: 'utf8',
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  },
);

test(
  'user on macOS without node:ffi or ps aborting or shutting down still stops processes',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        ...noFfiArguments,
        vitest,
        'run',
        fileURLToPath(new URL('./stop-without-ps.test.ts', import.meta.url)),
      ],
      {
        encoding: 'utf8',
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  },
);
