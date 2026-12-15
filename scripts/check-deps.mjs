import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const depcruiseBin = path.join(
  rootDir,
  'node_modules',
  'dependency-cruiser',
  'bin',
  'dependency-cruiser.mjs'
);
const targets = ['src', 'scripts', 'vite.config.ts'];
if (fs.existsSync(path.join(rootDir, 'site', 'src'))) {
  targets.push('site/src');
}

const result = spawnSync(
  process.execPath,
  [depcruiseBin, '--config', '.dependency-cruiser.cjs', '--output-type', 'err-long', ...targets, ...process.argv.slice(2)],
  {
    cwd: rootDir,
    stdio: 'inherit',
  }
);

if (result.error) {
  console.error(result.error instanceof Error ? result.error.message : String(result.error));
  process.exit(1);
}

process.exit(result.status ?? 1);
