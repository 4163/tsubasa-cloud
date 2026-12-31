import path from 'node:path';
import { emitSuccess, type CliContext } from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import {
  renderPlanWarningsAndErrors,
  resolveFileTransfer,
  runCrossPoolTransfer,
  ZERO_TEMPORARY_ACCESS,
  type PlanConflictEntry,
  type SelfNestingWarningEntry,
} from '../../lib/fileTransfer.js';
import { renderTable, type PathLimitViolationEntry } from '../../lib/format.js';
import { statOptional } from '../../lib/remoteFiles.js';

interface SamePoolMovePlanResponse {
  canProceed: boolean;
  blockedReason: string | null;
  poolId: number;
  targetFolderPath: string;
  conflictMode: string;
  totalFiles: number;
  totalFolders: number;
  conflicts: PlanConflictEntry[];
  selfNestingWarnings: SelfNestingWarningEntry[];
  pathLimitViolations: PathLimitViolationEntry[];
  resolvedItems: Array<{
    kind: 'file' | 'folder';
    sourcePath: string;
    destPath: string;
    action: string;
  }>;
  resolvedItemsTruncated: boolean;
}

export async function handleMv(ctx: CliContext, args: string[]): Promise<void> {
  const transfer = await resolveFileTransfer(ctx, args, 'mv');
  const { pool, destPool, srcPaths, srcStats, destPath, destStat, merge, conflictMode } = transfer;
  if (destPool.id !== pool.id) return runCrossPoolTransfer(ctx, transfer);

  if (srcStats.length === 1) {
    const srcStat = srcStats[0];
    const srcPath = srcPaths[0];
    const srcId = srcStat.item.id;
    if (!srcId) {
      throw new CliError('USAGE_ERROR', "Cannot move root directory '/'.", {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const srcParent = path.posix.dirname(srcPath);
    const destParent = path.posix.dirname(destPath);
    const destBasename = path.posix.basename(destPath);
    const srcBasename = path.posix.basename(srcPath);

    const isMoveIntoFolder = merge || destPath === '/' || destStat?.kind === 'folder';
    const isSameParentRename = !isMoveIntoFolder && srcParent === destParent;

    if (isSameParentRename) {
      const trimmedDestName = destBasename.trim();
      if (
        !trimmedDestName ||
        trimmedDestName === '.' ||
        trimmedDestName === '..' ||
        trimmedDestName.includes('/') ||
        trimmedDestName.includes('\\') ||
        /[\x00-\x1f\x7f]/.test(trimmedDestName)
      ) {
        throw new CliError(
          'VALIDATION_ERROR',
          'Invalid name: cannot be empty, ".", "..", or contain slashes or control characters.',
          { exitCode: EXIT_CODES.USAGE }
        );
      }
      if (ctx.flags.dryRun) {
        const pathLimitViolations: PathLimitViolationEntry[] = [];
        const conflicts: PlanConflictEntry[] =
          destStat && srcPath !== destPath
            ? [{ sourcePath: srcPath, destPath, existingKind: destStat.kind }]
            : [];
        const canProceed = conflicts.length === 0 && pathLimitViolations.length === 0;
        const lines = [`[dry-run] rename ${pool.slug}:${srcPath} -> ${destPath}`];
        lines.push(`Can Proceed: ${canProceed ? 'yes' : 'no'}`);
        renderPlanWarningsAndErrors(lines, { conflicts, pathLimitViolations });
        emitSuccess(
          ctx,
          {
            dryRun: true,
            action: 'rename',
            canProceed,
            poolId: pool.id,
            poolSlug: pool.slug,
            kind: srcStat.kind,
            oldPath: srcPath,
            newPath: destPath,
            conflicts,
            pathLimitViolations,
            temporaryAccess: ZERO_TEMPORARY_ACCESS,
          },
          lines.join('\n')
        );
        return;
      }

      const renamed = await ctx.transport.requestJson<{
        success: boolean;
        oldPath: string;
        newPath: string;
      }>('/api/items/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: srcStat.kind,
          id: srcId,
          name: destBasename,
          poolId: pool.id,
        }),
      });
      emitSuccess(
        ctx,
        { action: 'rename', poolId: pool.id, poolSlug: pool.slug, ...renamed },
        `Renamed ${pool.slug}:${renamed.oldPath} -> ${renamed.newPath}`
      );
      return;
    }

    const targetFolderPath = isMoveIntoFolder ? destPath : destParent;
    if (!isMoveIntoFolder && targetFolderPath !== '/') {
      const parentStat = await statOptional(ctx, pool.id, targetFolderPath);
      if (!parentStat || parentStat.kind !== 'folder') {
        throw new CliError(
          'NOT_FOUND',
          `Destination folder '${targetFolderPath}' not found in pool '${pool.slug}'.`,
          { exitCode: EXIT_CODES.NOT_FOUND }
        );
      }
    }

    const needsRenameAfterMove = !isMoveIntoFolder && destBasename !== srcBasename;
    if (ctx.flags.dryRun) {
      const plan = await ctx.transport.requestJson<SamePoolMovePlanResponse>(
        '/api/items/move/plan',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [{ kind: srcStat.kind, id: srcId }],
            targetFolderPath,
            poolId: pool.id,
            conflictMode,
            ...(merge ? { mergeIntoTarget: true } : {}),
          }),
        }
      );

      const lines = [
        `[dry-run] mv ${pool.slug}:${srcPath} -> ${destPath}${merge ? ' (merge)' : ''}`,
        `Can Proceed: ${plan.canProceed ? 'yes' : 'no'} | Scope: ${plan.totalFiles} file(s), ${plan.totalFolders} folder(s)`,
      ];
      renderPlanWarningsAndErrors(lines, plan);
      if (plan.resolvedItems.length > 0) {
        lines.push('', `Resolved Items (${plan.resolvedItems.length}${plan.resolvedItemsTruncated ? '+' : ''}):`);
        lines.push(
          renderTable(plan.resolvedItems.slice(0, 25), [
            { key: 'action', header: 'ACTION' },
            { key: 'kind', header: 'KIND' },
            { key: 'sourcePath', header: 'SOURCE' },
            { key: 'destPath', header: 'DEST' },
          ])
        );
      }

      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'move',
          poolSlug: pool.slug,
          sources: srcPaths,
          merge,
          renameTo: needsRenameAfterMove ? destBasename : null,
          temporaryAccess: ZERO_TEMPORARY_ACCESS,
          ...plan,
        },
        lines.join('\n')
      );
      return;
    }

    const results = await ctx.transport.requestJson<
      Array<{ success?: boolean; skipped?: boolean; newPath?: string; name?: string }>
    >(
      '/api/items/move',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ kind: srcStat.kind, id: srcId }],
          targetFolderPath,
          poolId: pool.id,
          conflictMode,
          ...(merge ? { mergeIntoTarget: true } : {}),
        }),
      }
    );

    if (needsRenameAfterMove && !results[0]?.skipped) {
      const renamed = await ctx.transport.requestJson<{
        success: boolean;
        oldPath: string;
        newPath: string;
      }>('/api/items/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: srcStat.kind,
          id: srcId,
          name: destBasename,
          poolId: pool.id,
        }),
      });
      if (results[0]) {
        results[0] = {
          ...results[0],
          newPath: renamed.newPath ?? destPath,
          ...(results[0].name !== undefined ? { name: destBasename } : {}),
        };
      }
    }

    emitSuccess(
      ctx,
      { action: 'move', poolId: pool.id, poolSlug: pool.slug, targetFolderPath, merge, results },
      `Moved ${pool.slug}:${srcPath} -> ${destPath}`
    );
    return;
  }

  if (destPath !== '/' && destStat?.kind !== 'folder') {
    throw new CliError(
      'USAGE_ERROR',
      `Destination '${destPath}' must be an existing folder when moving multiple items.`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const items = srcStats.map((st) => ({
    kind: st.kind,
    id: st.item.id as string,
  }));

  if (ctx.flags.dryRun) {
    const plan = await ctx.transport.requestJson<SamePoolMovePlanResponse>(
      '/api/items/move/plan',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items,
          targetFolderPath: destPath,
          poolId: pool.id,
          conflictMode,
        }),
      }
    );
    const lines = [
      `[dry-run] mv ${srcPaths.length} item(s) -> ${pool.slug}:${destPath}`,
      `Can Proceed: ${plan.canProceed ? 'yes' : 'no'} | Scope: ${plan.totalFiles} file(s), ${plan.totalFolders} folder(s)`,
    ];
    renderPlanWarningsAndErrors(lines, plan);
    if (plan.resolvedItems.length > 0) {
      lines.push('', `Resolved Items (${plan.resolvedItems.length}${plan.resolvedItemsTruncated ? '+' : ''}):`);
      lines.push(
        renderTable(plan.resolvedItems.slice(0, 25), [
          { key: 'action', header: 'ACTION' },
          { key: 'kind', header: 'KIND' },
          { key: 'sourcePath', header: 'SOURCE' },
          { key: 'destPath', header: 'DEST' },
        ])
      );
    }

    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'move',
        poolSlug: pool.slug,
        sources: srcPaths,
        temporaryAccess: ZERO_TEMPORARY_ACCESS,
        ...plan,
      },
      lines.join('\n')
    );
    return;
  }

  const results = await ctx.transport.requestJson<unknown[]>('/api/items/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items,
      targetFolderPath: destPath,
      poolId: pool.id,
      conflictMode,
    }),
  });

  emitSuccess(
    ctx,
    { action: 'move', poolId: pool.id, poolSlug: pool.slug, targetFolderPath: destPath, results },
    `Moved ${items.length} item(s) -> ${pool.slug}:${destPath}`
  );
}
