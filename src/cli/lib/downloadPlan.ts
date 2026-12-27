import fs from 'node:fs';
import path from 'node:path';
import { resolveRemoteTarget, type CliContext, type PoolInfo } from '../context.js';
import type { DownloadTask } from './downloadEngine.js';
import { CliError } from './errors.js';
import { listFolderDescendants, statRequired, type StatResponse } from './remoteFiles.js';

export interface DownloadSource {
  pool: PoolInfo;
  virtualPath: string;
  stat: StatResponse;
}

async function mapCatalog<T, R>(
  inputs: readonly T[],
  resolve: (input: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(inputs.length);
  let next = 0;
  let failure: unknown;
  const workers = Array.from({ length: Math.min(8, inputs.length) }, async () => {
    while (!failure && next < inputs.length) {
      const index = next++;
      try {
        results[index] = await resolve(inputs[index]);
      } catch (err) {
        failure ??= err ?? new Error('Catalog lookup failed.');
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
  return results;
}

export function resolveDownloadSources(ctx: CliContext, inputs: readonly string[]): Promise<DownloadSource[]> {
  return mapCatalog(inputs, async (raw) => {
    ctx.signal?.throwIfAborted();
    const { pool, path: virtualPath } = await resolveRemoteTarget(ctx, raw);
    const stat = await statRequired(ctx, pool.id, virtualPath);
    return { pool, virtualPath, stat };
  });
}

export function localDestination(localArg?: string) {
  const destPath = path.resolve(localArg || '.');
  const directory = !localArg || /[\\/]$/.test(localArg) ||
    fs.statSync(destPath, { throwIfNoEntry: false })?.isDirectory() === true;
  return { destPath, directory };
}

export function sanitizeWindowsName(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/, '') || '_';
  return safe.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i, '$1_');
}

function localSegment(name: string): string {
  if (!name || name === '.' || name === '..' || /[\\/]/.test(name) || name.includes('\0')) {
    throw new CliError('CONFLICT', `Unsafe download name '${name}'.`);
  }
  return process.platform === 'win32' ? sanitizeWindowsName(name) : name;
}

function destinationKey(destPath: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? destPath.toLowerCase()
    : destPath;
}

interface Destination {
  remotePath: string;
  destPath: string;
}

function planDestinations() {
  const files = new Map<string, Destination>();
  const folders = new Map<string, Destination>();
  const tasks: DownloadTask[] = [];
  const conflicts: Array<{ first: Destination; second: Destination }> = [];

  function addFolder(pool: PoolInfo, virtualPath: string, destPath: string) {
    const target = { remotePath: `${pool.slug}:${virtualPath}`, destPath };
    const key = destinationKey(destPath);
    const existing = folders.get(key);
    if (!existing) folders.set(key, target);
    else if (existing.remotePath !== target.remotePath || existing.destPath !== destPath) {
      conflicts.push({ first: existing, second: target });
    }
  }

  const seen = new Set<string>();
  function addFile(task: DownloadTask) {
    const { pool, file, destPath } = task;
    const identity = JSON.stringify([pool.id, file.id, destPath]);
    if (seen.has(identity)) return;
    seen.add(identity);
    tasks.push(task);
    const remotePath = `${pool.slug}:${file.virtualPath}`;
    for (const suffix of ['', '.part', '.part.meta.json']) {
      const target = { remotePath, destPath: destPath + suffix };
      const key = destinationKey(target.destPath);
      const existing = files.get(key);
      if (existing) conflicts.push({ first: existing, second: target });
      else files.set(key, target);
    }
  }

  function finish() {
    const requiredDirs = new Map<string, { dir: string; target: Destination }>();
    for (const [key, target] of folders) {
      requiredDirs.set(key, { dir: target.destPath, target });
    }
    for (const target of [...files.values(), ...folders.values()]) {
      let parent = path.dirname(target.destPath);
      while (!requiredDirs.has(destinationKey(parent))) {
        requiredDirs.set(destinationKey(parent), { dir: parent, target });
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
    for (const [key, { target }] of requiredDirs) {
      const existing = files.get(key);
      if (existing) conflicts.push({ first: existing, second: target });
    }
    if (conflicts.length) {
      throw new CliError('CONFLICT', `Download destinations collide at '${conflicts[0].first.destPath}'.`, {
        details: { conflicts },
        hint: 'Use -o with separate destinations or --zip to keep the selection together.',
      });
    }
    for (const [key, { dir }] of requiredDirs) {
      const existing = folders.has(key)
        ? fs.lstatSync(dir, { throwIfNoEntry: false })
        : fs.statSync(dir, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) {
        throw new CliError('CONFLICT', `Expected a directory at '${dir}'.`);
      }
    }
    for (const target of files.values()) {
      const existing = fs.lstatSync(target.destPath, { throwIfNoEntry: false });
      if (existing && !existing.isFile()) {
        throw new CliError('CONFLICT', `Expected a regular file at '${target.destPath}'.`);
      }
    }
    return { tasks, directories: Array.from(folders.values(), (target) => target.destPath) };
  }

  return { addFile, addFolder, finish };
}

export async function planDownloads(
  ctx: CliContext,
  sources: readonly DownloadSource[],
  localArg: string | undefined,
  useStdin: boolean
) {
  const base = localDestination(localArg);
  const useDirectory = useStdin || sources.length > 1 || base.directory;
  const plan = planDestinations();
  for (const { pool, virtualPath, stat } of sources) {
    ctx.signal?.throwIfAborted();
    const name = virtualPath === '/' ? pool.slug : stat.item.name;
    const destPath = useDirectory ? path.join(base.destPath, localSegment(name)) : base.destPath;
    if (stat.kind === 'file') {
      plan.addFile({ pool, file: stat.item, destPath });
      continue;
    }
    plan.addFolder(pool, virtualPath, destPath);
    const entries = await listFolderDescendants(ctx, pool.id, virtualPath, { kind: 'all' });
    const prefix = virtualPath === '/' ? '/' : `${virtualPath}/`;
    const descendants = await mapCatalog(entries, async (entry) => {
      ctx.signal?.throwIfAborted();
      if (!entry.virtualPath.startsWith(prefix)) {
        throw new CliError('RUNTIME_ERROR', `Unexpected path '${entry.virtualPath}' in '${virtualPath}'.`);
      }
      const parts = entry.virtualPath.slice(prefix.length).split('/').map(localSegment);
      const childPath = path.join(destPath, ...parts);
      if (entry.kind === 'folder') return { folder: entry.virtualPath, destPath: childPath };
      const child = await statRequired(ctx, pool.id, entry.virtualPath);
      if (child.kind !== 'file' || child.item.id !== entry.id) {
        throw new CliError('CONFLICT', `Catalog entry '${entry.virtualPath}' changed during download planning.`);
      }
      return { pool, file: child.item, destPath: childPath };
    });
    for (const child of descendants) {
      if (child.folder !== undefined) plan.addFolder(pool, child.folder, child.destPath);
      else plan.addFile(child);
    }
  }
  return plan.finish();
}
