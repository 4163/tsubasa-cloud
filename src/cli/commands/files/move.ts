import path from 'node:path';
import {
  emitSuccess,
  normalizePosixPath,
  readFlagValue,
  readStdinLines,
  resolveBatchTargets,
  resolvePoolArg,
  resolveRemoteTarget,
  type CliContext,
  type PoolInfo,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import { formatBytes, renderTable } from '../../lib/format.js';
import {
  renderTargetAccountSummaryTable,
  runAndWaitJob,
  type FailedJobItemEntry,
  type TargetAccountSummaryEntry,
} from '../../lib/jobWaiter.js';
import { maskEmail, toAccountRef } from '../../lib/redact.js';
import { statOptional, statRequired } from '../../lib/remoteFiles.js';
import { parseRemoteSelector } from '../../lib/selectors.js';

const MOVE_CONFLICT_MODES = new Set(['reject', 'skip', 'keep_both', 'overwrite']);

interface PathLimitViolation {
  virtualPath: string;
  byteLength: number;
  maxBytes: number;
  excessBytes: number;
}

interface PlanConflictEntry {
  sourcePath: string;
  destPath: string;
  existingKind: 'file' | 'folder';
}

interface SelfNestingWarningEntry {
  sourcePath: string;
  destPath: string;
  message: string;
}

interface PlanTargetAccountEntry {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

interface CrossPoolMovePlanResponse {
  canProceed: boolean;
  blockedReason: string | null;
  sourcePoolId: number;
  destPoolId: number;
  conflictMode: string;
  totalFiles: number;
  totalFolders: number;
  totalBytes: number;
  skippedFiles: number;
  conflicts: PlanConflictEntry[];
  selfNestingWarnings: SelfNestingWarningEntry[];
  pathLimitViolations: PathLimitViolation[];
  targetAccountSummary: PlanTargetAccountEntry[];
  availablePoolHeadroomBytes: number;
  availableDailyBudgetBytes: number;
  hasSufficientHeadroom: boolean;
  dailyCapPauseExpected: boolean;
  resolvedItems: Array<{
    sourcePath: string;
    destPath: string;
    sizeBytes: number;
    action: string;
    targetAccountId: string | null;
  }>;
  resolvedItemsTruncated: boolean;
}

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
  pathLimitViolations: PathLimitViolation[];
  resolvedItems: Array<{
    kind: 'file' | 'folder';
    sourcePath: string;
    destPath: string;
    action: string;
  }>;
  resolvedItemsTruncated: boolean;
}

interface CrossPoolMoveResponse {
  jobId: string;
  status: string;
  sourcePoolId: number;
  destPoolId: number;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  queued: boolean;
  pauseReason?: string | null;
  lastError: string | null;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItemDetails?: FailedJobItemEntry[];
  failedItemsList?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

function renderPlanWarningsAndErrors(
  lines: string[],
  data: {
    blockedReason?: string | null;
    selfNestingWarnings?: readonly SelfNestingWarningEntry[];
    conflicts?: readonly PlanConflictEntry[];
    pathLimitViolations?: readonly PathLimitViolation[];
  }
): void {
  if (data.blockedReason) {
    lines.push(`Blocked:    ${data.blockedReason}`);
  }
  if (data.selfNestingWarnings && data.selfNestingWarnings.length > 0) {
    lines.push('', 'Self-Nesting Warnings:');
    for (const warning of data.selfNestingWarnings) {
      lines.push(`  - ${warning.message} (${warning.sourcePath} -> ${warning.destPath})`);
    }
  }
  if (data.conflicts && data.conflicts.length > 0) {
    lines.push('', `Conflicts (${data.conflicts.length}):`);
    lines.push(
      renderTable(
        data.conflicts.slice(0, 20).map((c) => ({ ...c })),
        [
          { key: 'sourcePath', header: 'SOURCE' },
          { key: 'destPath', header: 'DEST' },
          { key: 'existingKind', header: 'EXISTING' },
        ]
      )
    );
  }
  if (data.pathLimitViolations && data.pathLimitViolations.length > 0) {
    lines.push('', `Path Limit Violations (${data.pathLimitViolations.length}):`);
    lines.push(
      renderTable(
        data.pathLimitViolations.slice(0, 20).map((v) => ({ ...v })),
        [
          { key: 'virtualPath', header: 'PATH' },
          { key: 'byteLength', header: 'BYTES', align: 'right' },
          { key: 'excessBytes', header: 'OVER BY', align: 'right' },
        ]
      )
    );
  }
}

export async function handleMv(ctx: CliContext, args: string[]): Promise<void> {
  let useStdin = false;
  let conflictMode = 'reject';
  let toPoolSelector: string | undefined;
  let wait = true;
  let explicitDetach = false;
  let merge = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--stdin') {
      useStdin = true;
      continue;
    }
    if (token === '--merge') {
      merge = true;
      continue;
    }
    if (token === '--to-pool') {
      toPoolSelector = readFlagValue(args, i, '--to-pool');
      i += 1;
      continue;
    }
    if (token.startsWith('--to-pool=')) {
      toPoolSelector = token.slice('--to-pool='.length).trim();
      continue;
    }
    if (token === '--wait') {
      wait = true;
      explicitDetach = false;
      continue;
    }
    if (token === '--detach') {
      wait = false;
      explicitDetach = true;
      continue;
    }
    if (token === '--conflict') {
      conflictMode = readFlagValue(args, i, '--conflict').toLowerCase();
      i += 1;
      continue;
    }
    if (token.startsWith('--conflict=')) {
      conflictMode = token.slice('--conflict='.length).toLowerCase();
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for mv.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (ctx.transport.mode === 'local' && explicitDetach) {
    throw new CliError('USAGE_ERROR', 'Cannot use --detach in standalone --local mode.', {
      exitCode: EXIT_CODES.USAGE,
      hint: 'Start the Tsubasa server for detached background jobs, or omit --detach.',
    });
  }

  if (!MOVE_CONFLICT_MODES.has(conflictMode)) {
    throw new CliError(
      'USAGE_ERROR',
      "Flag --conflict must be 'reject', 'skip', 'keep_both', or 'overwrite'.",
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const stdinLines = useStdin ? await readStdinLines() : [];
  if (useStdin && positionals.length < 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa mv --stdin <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!useStdin && positionals.length < 2) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa mv <src...> <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const destRaw = positionals[positionals.length - 1];
  const srcRaws = [...positionals.slice(0, -1), ...stdinLines];
  if (srcRaws.length === 0) {
    throw new CliError('USAGE_ERROR', 'At least one source path is required for mv.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const { pool, paths: srcPaths } = await resolveBatchTargets(ctx, srcRaws);

  let destPool: PoolInfo;
  let destPath: string;
  if (toPoolSelector) {
    const parsedDest = parseRemoteSelector(destRaw);
    destPool = await resolvePoolArg(ctx, toPoolSelector);
    if (parsedDest.isRemote && parsedDest.pool) {
      const explicitPrefixPool = await resolvePoolArg(ctx, parsedDest.pool);
      if (explicitPrefixPool.id !== destPool.id) {
        throw new CliError(
          'USAGE_ERROR',
          `Conflicting destination pool selectors: '${parsedDest.pool}' vs --to-pool '${toPoolSelector}'.`,
          { exitCode: EXIT_CODES.USAGE }
        );
      }
    }
    destPath = normalizePosixPath(parsedDest.path);
  } else {
    const resolvedDest = await resolveRemoteTarget(ctx, destRaw);
    destPool = resolvedDest.pool;
    destPath = resolvedDest.path;
  }

  for (const srcPath of srcPaths) {
    if (srcPath === '/') {
      throw new CliError('USAGE_ERROR', "Cannot move root directory '/'.", {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  }

  const srcStats = await Promise.all(srcPaths.map((p) => statRequired(ctx, pool.id, p)));
  const destStat = await statOptional(ctx, destPool.id, destPath);

  if (merge) {
    if (
      srcStats.length !== 1 ||
      srcStats[0].kind !== 'folder' ||
      destPath === '/' ||
      destStat?.kind !== 'folder'
    ) {
      throw new CliError(
        'USAGE_ERROR',
        'Flag --merge requires a single source folder and an existing non-root destination folder.',
        {
          exitCode: EXIT_CODES.USAGE,
          hint: 'Example: tsubasa mv poolA:/Photos poolB:/Photos --merge',
        }
      );
    }
  }

  if (destPool.id !== pool.id) {
    if (pool.isSharePool || destPool.isSharePool) {
      throw new CliError(
        'SHARE_POOL_READ_ONLY',
        'Cross-pool move cannot target or originate from Share Pool.',
        { exitCode: EXIT_CODES.CONFLICT }
      );
    }

    const items = srcStats.map((st, idx) => ({
      kind: st.kind,
      id: st.item.id as string,
      path: srcPaths[idx],
    }));

    const useDestDir =
      !merge &&
      (items.length > 1 ||
        destPath === '/' ||
        destRaw.endsWith('/') ||
        destStat?.kind === 'folder');

    if (ctx.flags.dryRun) {
      const plan = await ctx.transport.requestJson<CrossPoolMovePlanResponse>(
        '/api/transfers/cross-pool-move/plan',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sourcePoolId: pool.id,
            destPoolId: destPool.id,
            items,
            ...(useDestDir ? { destDir: destPath } : { destPath }),
            conflictMode,
          }),
        }
      );

      const redactedTargets = (plan.targetAccountSummary ?? []).map((t) => ({
        ...t,
        accountRef: toAccountRef(t.accountId),
        accountId: ctx.flags.showEmails ? t.accountId : maskEmail(t.accountId),
      }));
      const redactedResolved = (plan.resolvedItems ?? []).map((it) => ({
        ...it,
        targetAccountRef: it.targetAccountId ? toAccountRef(it.targetAccountId) : null,
        targetAccountId:
          it.targetAccountId && !ctx.flags.showEmails
            ? maskEmail(it.targetAccountId)
            : it.targetAccountId,
      }));

      const lines = [
        `[dry-run] cross-pool mv (${pool.slug} -> ${destPool.slug}:${destPath}${merge ? ', merge' : ''})`,
        `Can Proceed: ${plan.canProceed ? 'yes' : 'no'} | Conflict Policy: ${plan.conflictMode}`,
        `Scope:       ${plan.totalFiles} file(s), ${plan.totalFolders} folder(s), ${formatBytes(plan.totalBytes)} (skipped=${plan.skippedFiles})`,
        `Headroom:    ${formatBytes(plan.availablePoolHeadroomBytes)} (sufficient=${plan.hasSufficientHeadroom}) | 24h Budget: ${formatBytes(plan.availableDailyBudgetBytes)} (pauseExpected=${plan.dailyCapPauseExpected})`,
      ];

      renderPlanWarningsAndErrors(lines, plan);

      if (redactedTargets.length > 0) {
        lines.push('', 'Planned Destination Accounts:');
        lines.push(
          renderTable(redactedTargets, [
            { key: 'accountRef', header: 'REF' },
            { key: 'accountId', header: 'ACCOUNT' },
            { key: 'filesCount', header: 'FILES', align: 'right' },
            { key: 'bytesAllocated', header: 'BYTES', align: 'right', format: (r) => formatBytes(r.bytesAllocated) },
            { key: 'headroomBeforeBytes', header: 'HEADROOM BEFORE', align: 'right', format: (r) => formatBytes(r.headroomBeforeBytes) },
            { key: 'headroomAfterBytes', header: 'HEADROOM AFTER', align: 'right', format: (r) => formatBytes(r.headroomAfterBytes) },
          ])
        );
      }

      if (redactedResolved.length > 0) {
        lines.push('', `Resolved Items (${redactedResolved.length}${plan.resolvedItemsTruncated ? '+' : ''}):`);
        lines.push(
          renderTable(
            redactedResolved.slice(0, 25),
            [
              { key: 'action', header: 'ACTION' },
              { key: 'sourcePath', header: 'SOURCE' },
              { key: 'destPath', header: 'DEST' },
              { key: 'sizeBytes', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.sizeBytes) },
              { key: 'targetAccountRef', header: 'TARGET', format: (r) => r.targetAccountRef ?? '-' },
            ]
          )
        );
        if (plan.resolvedItemsTruncated || redactedResolved.length > 25) {
          lines.push(`Showing ${Math.min(25, redactedResolved.length)} of ${plan.totalFiles} planned item(s).`);
        }
      }

      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'cross_pool_move',
          sourcePoolSlug: pool.slug,
          destPoolSlug: destPool.slug,
          merge,
          ...plan,
          targetAccountSummary: redactedTargets,
          resolvedItems: redactedResolved,
        },
        lines.join('\n')
      );
      return;
    }

    const jobResult = await runAndWaitJob(ctx, {
      localNoticeLabel: 'cross-pool move',
      wait,
      start: (waitInPlace) =>
        ctx.transport.requestJson<CrossPoolMoveResponse>(
          '/api/transfers/cross-pool-move',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: pool.id,
              destPoolId: destPool.id,
              items,
              ...(useDestDir ? { destDir: destPath } : { destPath }),
              conflictMode,
              wait: waitInPlace,
            }),
          }
        ),
      getJobId: (res) => res.jobId,
      kind: 'cross_pool_move',
      eventName: 'mv_progress',
      labelPrefix: 'mv',
      getInlineFallback: (res) => {
        const failedItemsCount = typeof res.failedItems === 'number' ? res.failedItems : 0;
        const failedItems = Array.isArray(res.failedItems)
          ? (res.failedItems as unknown as FailedJobItemEntry[])
          : res.failedItemDetails ?? res.failedItemsList;
        return {
          status: res.status,
          totalItems: res.totalItems,
          completedItems: res.completedItems,
          failedItemsCount,
          skippedItems: res.skippedItems,
          totalBytes: res.totalBytes,
          transferredBytes: res.transferredBytes,
          pauseReason: res.pauseReason ?? null,
          lastError: res.lastError,
          targetAccountSummary: res.targetAccountSummary,
          failedItems,
          failedItemsTotal: res.failedItemsTotal ?? failedItemsCount,
        };
      },
      extraDetails: {
        sourcePoolId: pool.id,
        sourcePoolSlug: pool.slug,
        destPoolId: destPool.id,
        destPoolSlug: destPool.slug,
      },
    });

    if (jobResult.detached) {
      const moveRes = jobResult.startResult;
      emitSuccess(
        ctx,
        {
          action: 'cross_pool_move',
          sourcePoolSlug: pool.slug,
          destPoolSlug: destPool.slug,
          ...moveRes,
        },
        `Cross-pool move job ${moveRes.jobId} (${moveRes.status}): ${moveRes.completedItems}/${moveRes.totalItems} item(s), ${formatBytes(moveRes.transferredBytes)}${moveRes.queued ? ' [queued]' : ''}`
      );
      return;
    }

    const { outcome } = jobResult;
    const lines = [
      `Cross-pool move job ${outcome.jobId} (${outcome.status}): ${outcome.completedItems}/${outcome.totalItems} item(s), ${formatBytes(outcome.transferredBytes)}`,
    ];
    if (outcome.targetAccountSummary.length > 0) {
      lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(outcome.targetAccountSummary));
    }

    emitSuccess(
      ctx,
      {
        action: 'cross_pool_move',
        jobId: outcome.jobId,
        status: outcome.status,
        sourcePoolId: pool.id,
        sourcePoolSlug: pool.slug,
        destPoolId: destPool.id,
        destPoolSlug: destPool.slug,
        totalItems: outcome.totalItems,
        completedItems: outcome.completedItems,
        failedItems: outcome.failedItems,
        skippedItems: outcome.skippedItems,
        totalBytes: outcome.totalBytes,
        transferredBytes: outcome.transferredBytes,
        queued: false,
        lastError: outcome.lastError,
        targetAccountSummary: outcome.targetAccountSummary,
      },
      lines.join('\n')
    );
    return;
  }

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
      if (ctx.flags.dryRun) {
        const pathLimitViolations: PathLimitViolation[] = [];
        const conflicts: PlanConflictEntry[] = destStat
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
