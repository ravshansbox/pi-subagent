import { closeSync, readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [cli, ...args] = process.argv.slice(2);
try {
  const base = cli ? pathToFileURL(realpathSync(cli)) : import.meta.url;
  const manifest = pathToFileURL(findPackageJSON('@earendil-works/pi-coding-agent', base));
  const { main: entry, bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  const { main } = await import(new URL(entry, manifest).href);
  process.argv[1] = cli || fileURLToPath(new URL(bin.pi, manifest));
  const key = readFileSync(3, 'utf8');
  closeSync(3);
  await main(['--models', '', ...args, '--api-key', key]);
} catch (error) {
  console.error('Could not start the subagent Pi session.');
  console.error(error);
  process.exitCode = 1;
}
