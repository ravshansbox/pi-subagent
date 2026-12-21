import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';

const runPi = fileURLToPath(new URL('./run-pi.mjs', import.meta.url));

test('run-pi prints the underlying error when the Pi package cannot be found', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-subagent-run-pi-'));
  try {
    const cli = join(directory, 'cli.js');
    writeFileSync(cli, '');
    const result = spawnSync(process.execPath, [runPi, cli], {
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Could not start the subagent Pi session\./);
    expect(result.stderr).toMatch(/@earendil-works\/pi-coding-agent/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
