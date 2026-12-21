import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { terminateChildTree } from '../../scripts/package-win.mjs';
import { getPackageRootDir } from '../../src/server/paths.js';
import { trackChild } from './buildProcesses.js';

const REPO_ROOT = getPackageRootDir();
export const SITE_ROOT = path.join(REPO_ROOT, 'site');
export const HAS_SITE_WORKTREE = fs.existsSync(path.join(SITE_ROOT, 'package.json'));
export const SITE_VITE_BIN = fs.existsSync(path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'))
  ? path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  : path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

export function buildSiteEnv(origin: string | null = null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^VITE_SITE_ORIGIN$/i.test(key)) {
      delete env[key];
    }
  }
  if (origin !== null) {
    env.VITE_SITE_ORIGIN = origin;
  }
  return env;
}

function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate free loopback port')));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

export interface PreviewHandle {
  origin: string;
  close(): Promise<void>;
}

export async function startSitePreview(outDir: string, siteOrigin: string | null = null): Promise<PreviewHandle> {
  const base = siteOrigin ? new URL(siteOrigin).pathname.replace(/\/+$/, '') : '';
  const port = await getFreePort();
  const previewOrigin = `http://127.0.0.1:${port}`;
  const probeUrl = `${previewOrigin}${base}/`;
  const child = trackChild(
    spawn(
      process.execPath,
      [
        SITE_VITE_BIN,
        'preview',
        '--outDir',
        outDir,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      {
        cwd: SITE_ROOT,
        windowsHide: true,
        env: buildSiteEnv(siteOrigin),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const close = async () => {
    await terminateChildTree(child, { timeoutMs: 3_000 });
  };
  let spawnError: Error | undefined;
  child.once('error', (error) => { spawnError = error; });
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`vite preview exited early (code=${child.exitCode}, signal=${child.signalCode})`);
      }
      const response = await fetch(probeUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1_000),
      }).catch(() => null);
      if (response) {
        await response.body?.cancel();
        if (response.ok) return { origin: previewOrigin, close };
        throw new Error(`vite preview returned HTTP ${response.status} for ${probeUrl}`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for vite preview on ${probeUrl}`);
  } catch (error) {
    await close();
    throw new Error(`${String(error)}\nstdout:\n${Buffer.concat(stdoutChunks)}\nstderr:\n${Buffer.concat(stderrChunks)}`, { cause: error });
  }
}
