import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveLanWebDir(projectRoot = PROJECT_ROOT) {
  return path.join(projectRoot, '.build', 'lan-web');
}

export const LAN_WEB_DIR = resolveLanWebDir();

export function buildLanWeb({ projectRoot = PROJECT_ROOT, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
      'build', '--outDir', resolveLanWebDir(projectRoot), '--emptyOutDir',
    ], { cwd: projectRoot, stdio: 'inherit', signal });
    child.once('error', reject);
    child.once('exit', (code, exitSignal) => {
      if (code === 0) resolve();
      else reject(new Error(`LAN frontend build failed (${exitSignal ?? code}).`));
    });
  });
}
