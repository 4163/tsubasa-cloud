import {
  emitSuccess,
  normalizePosixPath,
  readFlagValue,
  readInlineFlagValue,
  readStdinLines,
  resolveBatchTargets,
  resolvePoolArg,
  resolveRemoteTarget,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { CliError, EXIT_CODES } from './errors.js';
import {
  formatBytes,
  redactPlannedTargetAccounts,
  renderPathLimitViolationsTable,
  renderPlannedTargetAccountsTable,
  renderTable,
  type PathLimitViolationEntry,
  type PlannedTargetAccountEntry,
} from './format.js';
import {
  buildInlineJobFallback,
  renderTargetAccountSummaryTable,
  runAndWaitJob,
  type FailedJobItemEntry,
  type TargetAccountSummaryEntry,
} from './jobWaiter.js';
import { maskEmail, toAccountRef } from './redact.js';
import { statOptional, statRequired } from './remoteFiles.js';
import { parseRemoteSelector } from './selectors.js';

const TRANSFER_CONFLICT_MODES = new Set(['reject', 'skip', 'keep_both', 'overwrite']);

export interface PlanConflictEntry {
  sourcePath: string;
  destPath: string;
  existingKind: 'file' | 'folder';
}

export interface SelfNestingWarningEntry {
  sourcePath: string;
  destPath: string;
  message: string;
}

export interface TemporaryAccessSummary {
  role: 'reader';
  scope: 'source_pool_root';
  pairCount: number;
  sourceAccountCount: number;
  targetAccountCount: number;
}

export const ZERO_TEMPORARY_ACCESS: TemporaryAccessSummary = {
  role: 'reader',
  scope: 'source_pool_root',
  pairCount: 0,
  sourceAccountCount: 0,
  targetAccountCount: 0,
};

interface CrossPoolTransferPlanResponse {
  temporaryAccess: TemporaryAccessSummary;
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
  pathLimitViolations: PathLimitViolationEntry[];
  targetAccountSummary: PlannedTargetAccountEntry[];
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

interface CrossPoolTransferResponse {
  jobId: string;
  status: string;
  phase?: string | null;
  errorCode?: string | null;
  activeShareCount?: number;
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
  failedItemsTotal?: number;
}

export function renderPlanWarningsAndErrors(
  lines: string[],
  data: {
    blockedReason?: string | null;
    selfNestingWarnings?: readonly SelfNestingWarningEntry[];
    conflicts?: readonly PlanConflictEntry[];
    pathLimitViolations?: readonly PathLimitViolationEntry[];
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
    lines.push(renderPathLimitViolationsTable(data.pathLimitViolations));
  }
}

export async function resolveFileTransfer(ctx: CliContext, args: string[], command: 'mv' | 'cp') {
  const operation = command === 'cp' ? 'copy' : 'move';
  let useStdin = false;
  let conflictFlag: string | undefined;
  let toPoolSelector: string | undefined;
  let wait = true;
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
      toPoolSelector = readInlineFlagValue(token, '--to-pool');
      continue;
    }
    if (token === '--wait') {
      wait = true;
      continue;
    }
    if (token === '--detach') {
      wait = false;
      continue;
    }
    if (token === '--conflict') {
      conflictFlag = readFlagValue(args, i, '--conflict').toLowerCase();
      i += 1;
      continue;
    }
    if (token.startsWith('--conflict=')) {
      conflictFlag = token.slice('--conflict='.length).toLowerCase();
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for ${command}.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (ctx.transport.mode === 'local' && !wait) {
    throw new CliError('USAGE_ERROR', 'Cannot use --detach in standalone --local mode.', {
      exitCode: EXIT_CODES.USAGE,
      hint: 'Start the Tsubasa server for detached background jobs, or omit --detach.',
    });
  }

  const conflictMode = conflictFlag ?? 'reject';
  if (!TRANSFER_CONFLICT_MODES.has(conflictMode)) {
    throw new CliError(
      'USAGE_ERROR',
      "Flag --conflict must be 'reject', 'skip', 'keep_both', or 'overwrite'.",
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const stdinLines = useStdin ? await readStdinLines() : [];
  if (useStdin && positionals.length < 1) {
    throw new CliError('USAGE_ERROR', `Usage: tsubasa ${command} --stdin <dest>`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!useStdin && positionals.length < 2) {
    throw new CliError('USAGE_ERROR', `Usage: tsubasa ${command} <src...> <dest>`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const destRaw = positionals[positionals.length - 1];
  const srcRaws = [...positionals.slice(0, -1), ...stdinLines];
  if (srcRaws.length === 0) {
    throw new CliError('USAGE_ERROR', `At least one source path is required for ${command}.`, {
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

  if (command === 'cp' && pool.id === destPool.id) {
    const flag = merge ? '--merge' : conflictFlag !== undefined ? '--conflict' : !wait ? '--detach' : null;
    if (flag) {
      throw new CliError('USAGE_ERROR', `Flag ${flag} requires a cross-pool copy.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  }

  for (const srcPath of srcPaths) {
    if (srcPath === '/') {
      throw new CliError('USAGE_ERROR', `Cannot ${operation} root directory '/'.`, {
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
          hint: `Example: tsubasa ${command} poolA:/Photos poolB:/Photos --merge`,
        }
      );
    }
  }

  return {
    pool, destPool, destRaw, srcPaths, srcStats, destPath, destStat,
    merge, conflictMode, wait, command, operation,
  };
}

export async function runCrossPoolTransfer(
  ctx: CliContext,
  transfer: Awaited<ReturnType<typeof resolveFileTransfer>>
): Promise<void> {
  const {
    pool, destPool, destRaw, srcPaths, srcStats, destPath, destStat,
    merge, conflictMode, wait, command, operation,
  } = transfer;
  const endpoint = `/api/transfers/cross-pool-${operation}`;
  const action = `cross_pool_${operation}`;
  const sourceNote = command === 'cp' ? '. Source files kept.' : '';
  if (pool.isSharePool || destPool.isSharePool) {
    throw new CliError(
      'SHARE_POOL_READ_ONLY',
      `Cross-pool ${operation} cannot target or originate from Share Pool.`,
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

  const request = {
    sourcePoolId: pool.id,
    destPoolId: destPool.id,
    items,
    ...(useDestDir ? { destDir: destPath } : { destPath }),
    conflictMode,
  };
  if (ctx.flags.dryRun) {
    const plan = await ctx.transport.requestJson<CrossPoolTransferPlanResponse>(
      `${endpoint}/plan`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }
    );

    const redactedTargets = redactPlannedTargetAccounts(
      plan.targetAccountSummary,
      ctx.flags.showEmails
    );
    const redactedResolved = (plan.resolvedItems ?? []).map((it) => ({
      ...it,
      targetAccountRef: it.targetAccountId ? toAccountRef(it.targetAccountId) : null,
      targetAccountId:
        it.targetAccountId && !ctx.flags.showEmails
          ? maskEmail(it.targetAccountId)
          : it.targetAccountId,
    }));

    const lines = [
      `[dry-run] cross-pool ${command === 'cp' ? 'copy' : 'mv'} (${pool.slug} -> ${destPool.slug}:${destPath}${merge ? ', merge' : ''})${sourceNote}`,
      `Can Proceed: ${plan.canProceed ? 'yes' : 'no'} | Conflict Policy: ${plan.conflictMode}`,
      `Scope:       ${plan.totalFiles} file(s), ${plan.totalFolders} folder(s), ${formatBytes(plan.totalBytes)} (skipped=${plan.skippedFiles})`,
      `Headroom:    ${formatBytes(plan.availablePoolHeadroomBytes)} (sufficient=${plan.hasSufficientHeadroom}) | 24h Budget: ${formatBytes(plan.availableDailyBudgetBytes)} (pauseExpected=${plan.dailyCapPauseExpected})`,
    ];

    if (plan.temporaryAccess && plan.temporaryAccess.pairCount > 0) {
      const pairLabel = plan.temporaryAccess.pairCount === 1 ? 'pair' : 'pairs';
      lines.push(
        `Temporary access: reader on source pool folders (${plan.temporaryAccess.pairCount} account ${pairLabel}), revoked when the job ends`
      );
    }

    renderPlanWarningsAndErrors(lines, plan);

    if (redactedTargets.length > 0) {
      lines.push('', 'Planned Destination Accounts:');
      lines.push(renderPlannedTargetAccountsTable(redactedTargets));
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
        action,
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
    localNoticeLabel: `cross-pool ${operation}`,
    wait,
    start: (waitInPlace) =>
      ctx.transport.requestJson<CrossPoolTransferResponse>(
        endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...request, wait: waitInPlace }),
        }
      ),
    getJobId: (res) => res.jobId,
    kind: action,
    eventName: `${command}_progress`,
    labelPrefix: command,
    getInlineFallback: buildInlineJobFallback,
    extraDetails: {
      sourcePoolId: pool.id,
      sourcePoolSlug: pool.slug,
      destPoolId: destPool.id,
      destPoolSlug: destPool.slug,
    },
  });

  if (jobResult.detached) {
    const { startResult } = jobResult;
    emitSuccess(
      ctx,
      {
        action,
        sourcePoolSlug: pool.slug,
        destPoolSlug: destPool.slug,
        ...startResult,
      },
      `Cross-pool ${operation} job ${startResult.jobId} (${startResult.status}): ${startResult.completedItems}/${startResult.totalItems} item(s), ${formatBytes(startResult.transferredBytes)}${startResult.queued ? ' [queued]' : ''}${sourceNote}`
    );
    return;
  }

  const { outcome } = jobResult;
  const lines = [
    `Cross-pool ${operation} job ${outcome.jobId} (${outcome.status}): ${outcome.completedItems}/${outcome.totalItems} item(s), ${formatBytes(outcome.transferredBytes)}${sourceNote}`,
  ];
  if (outcome.targetAccountSummary.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(outcome.targetAccountSummary));
  }

  emitSuccess(
    ctx,
    {
      action,
      jobId: outcome.jobId,
      status: outcome.status,
      phase: outcome.phase,
      errorCode: outcome.errorCode,
      activeShareCount: outcome.activeShareCount,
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
}
