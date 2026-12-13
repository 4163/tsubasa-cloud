import path from 'node:path';
import {
  emitSuccess,
  readStdinLines,
  requireConfirmation,
  resolveBatchTargets,
  resolveRemoteTarget,
  type CliContext,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import {
  listFolderDescendants,
  statOptional,
  statRequired,
} from '../../lib/remoteFiles.js';

export async function handleMkdir(ctx: CliContext, args: string[]): Promise<void> {
  const positionals: string[] = [];
  for (const token of args) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for mkdir.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa mkdir <path>', { exitCode: EXIT_CODES.USAGE });
  }

  const { pool, path: virtualPath } = await resolveRemoteTarget(ctx, positionals[0]);
  if (virtualPath === '/') {
    throw new CliError('USAGE_ERROR', "Cannot create root directory '/'.", {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  const name = path.posix.basename(virtualPath);

  if (ctx.flags.dryRun) {
    const existing = await statOptional(ctx, pool.id, virtualPath);
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'mkdir',
        poolId: pool.id,
        poolSlug: pool.slug,
        virtualPath,
        name,
        alreadyExists: Boolean(existing),
      },
      `[dry-run] mkdir ${pool.slug}:${virtualPath}${existing ? ' (already exists)' : ''}`
    );
    return;
  }

  const created = await ctx.transport.requestJson<{
    id: string;
    poolId: number;
    virtualPath: string;
    name: string;
  }>('/api/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ virtualPath, name, poolId: pool.id }),
  });

  emitSuccess(
    ctx,
    { ...created, poolSlug: pool.slug },
    `Created folder ${pool.slug}:${created.virtualPath}`
  );
}

export async function handleCp(ctx: CliContext, args: string[]): Promise<void> {
  let useStdin = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === '--stdin') {
      useStdin = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for cp.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  const stdinLines = useStdin ? await readStdinLines() : [];
  if (useStdin && positionals.length < 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa cp --stdin <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!useStdin && positionals.length < 2) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa cp <src...> <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const destRaw = positionals[positionals.length - 1];
  const srcRaws = [...positionals.slice(0, -1), ...stdinLines];
  if (srcRaws.length === 0) {
    throw new CliError('USAGE_ERROR', 'At least one source path is required for cp.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const { pool, paths: allPaths } = await resolveBatchTargets(ctx, [...srcRaws, destRaw]);
  const srcPaths = allPaths.slice(0, -1);
  const destPath = allPaths[allPaths.length - 1];

  for (const srcPath of srcPaths) {
    if (srcPath === '/') {
      throw new CliError('USAGE_ERROR', "Cannot copy root directory '/'.", {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  }

  const srcStats = await Promise.all(srcPaths.map((p) => statRequired(ctx, pool.id, p)));
  const destStat = await statOptional(ctx, pool.id, destPath);

  let targetFolderPath = destPath;
  if (destPath !== '/' && destStat?.kind !== 'folder') {
    if (
      srcPaths.length === 1 &&
      !destStat &&
      path.posix.basename(destPath) === path.posix.basename(srcPaths[0])
    ) {
      const parentDir = path.posix.dirname(destPath);
      if (parentDir !== '/') {
        const parentStat = await statOptional(ctx, pool.id, parentDir);
        if (!parentStat || parentStat.kind !== 'folder') {
          throw new CliError(
            'NOT_FOUND',
            `Destination folder '${parentDir}' not found in pool '${pool.slug}'.`,
            { exitCode: EXIT_CODES.NOT_FOUND }
          );
        }
      }
      targetFolderPath = parentDir;
    } else {
      throw new CliError(
        'NOT_FOUND',
        `Destination folder '${destPath}' not found in pool '${pool.slug}'.`,
        { exitCode: EXIT_CODES.NOT_FOUND }
      );
    }
  }

  const items = srcStats.map((st) => ({
    kind: st.kind,
    id: st.item.id as string,
  }));

  if (ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'copy',
        poolId: pool.id,
        poolSlug: pool.slug,
        sources: srcPaths,
        targetFolderPath,
      },
      `[dry-run] cp ${srcPaths.length} item(s) -> ${pool.slug}:${targetFolderPath}`
    );
    return;
  }

  const results = await ctx.transport.requestJson<unknown[]>('/api/items/copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items,
      targetFolderPath,
      poolId: pool.id,
    }),
  });

  emitSuccess(
    ctx,
    { action: 'copy', poolId: pool.id, poolSlug: pool.slug, targetFolderPath, results },
    `Copied ${items.length} item(s) -> ${pool.slug}:${targetFolderPath}`
  );
}

export async function handleRm(ctx: CliContext, args: string[]): Promise<void> {
  let permanent = false;
  let useStdin = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === '--permanent') {
      permanent = true;
      continue;
    }
    if (token === '--stdin') {
      useStdin = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for rm.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  const stdinLines = useStdin ? await readStdinLines() : [];
  const rawPaths = [...positionals, ...stdinLines];
  if (rawPaths.length === 0) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa rm [--permanent] <paths...>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const resolvedTargets = await Promise.all(rawPaths.map((p) => resolveRemoteTarget(ctx, p)));
  for (const target of resolvedTargets) {
    if (target.path === '/') {
      throw new CliError('USAGE_ERROR', "Cannot remove root directory '/'.", {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  }

  const resolvedStats = await Promise.all(
    resolvedTargets.map(async (target) => ({
      pool: target.pool,
      virtualPath: target.path,
      stat: await statRequired(ctx, target.pool.id, target.path),
    }))
  );

  if (ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      {
        dryRun: true,
        permanent,
        targets: resolvedStats.map((t) => ({
          poolId: t.pool.id,
          poolSlug: t.pool.slug,
          kind: t.stat.kind,
          virtualPath: t.virtualPath,
        })),
      },
      `[dry-run] rm${permanent ? ' --permanent' : ''} ${resolvedStats.length} target(s)`
    );
    return;
  }

  if (permanent) {
    await requireConfirmation(
      ctx,
      `permanently delete ${resolvedStats.length} item(s)`
    );
  }

  const results: Array<{
    poolId: number;
    poolSlug: string;
    kind: 'file' | 'folder';
    virtualPath: string;
    permanent: boolean;
  }> = [];

  for (const target of resolvedStats) {
    if (target.stat.kind === 'file') {
      const fileId = target.stat.item.id;
      if (permanent) {
        await ctx.transport.requestJson(`/api/files/${encodeURIComponent(fileId)}/permanent`, {
          method: 'DELETE',
        });
      } else {
        await ctx.transport.requestJson(`/api/files/${encodeURIComponent(fileId)}/trash`, {
          method: 'POST',
        });
      }
    } else {
      const descendantFileIds = permanent
        ? (await listFolderDescendants(ctx, target.pool.id, target.virtualPath, { kind: 'file' })).map(
            (item) => item.id
          )
        : [];
      await ctx.transport.requestJson(
        `/api/folders?poolId=${target.pool.id}&virtualPath=${encodeURIComponent(target.virtualPath)}`,
        { method: 'DELETE' }
      );
      for (const fileId of descendantFileIds) {
        await ctx.transport.requestJson(`/api/files/${encodeURIComponent(fileId)}/permanent`, {
          method: 'DELETE',
        });
      }
    }

    results.push({
      poolId: target.pool.id,
      poolSlug: target.pool.slug,
      kind: target.stat.kind,
      virtualPath: target.virtualPath,
      permanent,
    });
  }

  emitSuccess(
    ctx,
    { permanent, removed: results },
    `${permanent ? 'Permanently deleted' : 'Trashed'} ${results.length} item(s).`
  );
}
