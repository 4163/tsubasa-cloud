import type { AccountPoolMovePlan } from '../../../shared/domainTypes.js';
import {
  emitSuccess,
  readFlagValue,
  requireConfirmation,
  resolveAccountArg,
  resolvePoolArg,
  type CliContext,
  type ResolvedAccount,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import {
  formatBytes,
  redactPlannedTargetAccounts,
  renderPathLimitViolationsTable,
  renderPlannedTargetAccountsTable,
  type PathLimitViolationEntry,
  type PlannedTargetAccountEntry,
  type RedactedPlannedTargetAccountEntry,
} from '../../lib/format.js';
import {
  buildInlineJobFallback,
  renderTargetAccountSummaryTable,
  runAndWaitJob,
  type FailedJobItemEntry,
  type RedactedTargetAccountSummaryEntry,
  type TargetAccountSummaryEntry,
} from '../../lib/jobWaiter.js';
import { maskEmail } from '../../lib/redact.js';

interface EvacuatePlanResponse {
  canProceed: boolean;
  blockedReason: string | null;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  totalBytes: number;
  willDisableSource: boolean;
  targetAccountSummary: PlannedTargetAccountEntry[];
  availableDailyBudgetBytes: number;
  dailyCapPauseExpected: boolean;
  pathLimitViolations: PathLimitViolationEntry[];
}

interface EvacuateResponse {
  jobId: string | null;
  status: string;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  filesMoved: number;
  failedItems: number;
  totalBytes: number;
  bytesMoved: number;
  removed: boolean;
  queued: boolean;
  pauseReason?: string | null;
  lastError: string | null;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItemDetails?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

interface RemoveAccountResponse {
  sourceAccountId: string;
  status?: string;
  filesMoved: number;
  failedItems?: number;
  bytesMoved: number;
  transfers: unknown[];
  removed: boolean;
  queued: boolean;
  jobId?: string | null;
  filesQueued?: number;
  lastError?: string | null;
}

interface CompletedEvacuationSummary {
  jobId: string | null;
  status: string;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  filesMoved: number;
  failedItems: number;
  totalBytes: number;
  bytesMoved: number;
  removed: boolean;
  queued: false;
  lastError: string | null;
  targetAccountSummary: RedactedTargetAccountSummaryEntry[];
}

interface MovePoolResponse extends Partial<AccountPoolMovePlan> {
  accountId: string;
  poolId: number;
  rootFolderId: string | null;
}

function buildEvacuateInlineFallback(res: EvacuateResponse) {
  return buildInlineJobFallback({
    status: res.status,
    totalItems: res.totalItems,
    completedItems: res.filesMoved,
    failedItems: res.failedItems,
    totalBytes: res.totalBytes,
    transferredBytes: res.bytesMoved,
    pauseReason: res.pauseReason,
    lastError: res.lastError,
    targetAccountSummary: res.targetAccountSummary,
    failedItemDetails: res.failedItemDetails,
    failedItemsTotal: res.failedItemsTotal,
  });
}

function fetchEvacuationPlan(
  ctx: CliContext,
  accountId: string,
  options: { removeAfter: boolean; targetAccountId?: string; keepEnabled?: boolean }
): Promise<EvacuatePlanResponse> {
  return ctx.transport.requestJson<EvacuatePlanResponse>(
    `/api/accounts/${encodeURIComponent(accountId)}/evacuate/plan`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    }
  );
}

function renderEvacuatePlanDetails(
  ctx: CliContext,
  plan: EvacuatePlanResponse
): {
  lines: string[];
  redactedTargets: RedactedPlannedTargetAccountEntry[];
} {
  const redactedTargets = redactPlannedTargetAccounts(
    plan.targetAccountSummary,
    ctx.flags.showEmails
  );

  const lines = [
    `Can Proceed:  ${plan.canProceed ? 'yes' : 'no'} | Will Disable Source: ${plan.willDisableSource ? 'yes' : 'no'}`,
    `Scope:        ${plan.totalItems} file(s), ${formatBytes(plan.totalBytes)}`,
    `24h Budget:   ${formatBytes(plan.availableDailyBudgetBytes)} (pauseExpected=${plan.dailyCapPauseExpected})`,
  ];

  if (plan.blockedReason) {
    lines.push(`Blocked:      ${plan.blockedReason}`);
  }

  if (plan.pathLimitViolations && plan.pathLimitViolations.length > 0) {
    lines.push('', `Path Limit Violations (${plan.pathLimitViolations.length}):`);
    lines.push(renderPathLimitViolationsTable(plan.pathLimitViolations));
  }

  if (redactedTargets.length > 0) {
    lines.push('', 'Planned Destination Accounts:');
    lines.push(renderPlannedTargetAccountsTable(redactedTargets));
  }

  return { lines, redactedTargets };
}

export async function handleAccountEvacuate(ctx: CliContext, args: string[]): Promise<void> {
  let wait = true;
  let explicitDetach = false;
  let keepEnabled = false;
  let targetAccountSelector: string | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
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
    if (token === '--keep-enabled') {
      keepEnabled = true;
      continue;
    }
    if (token === '--to') {
      targetAccountSelector = readFlagValue(args, i, '--to');
      i += 1;
      continue;
    }
    if (token.startsWith('--to=')) {
      const value = token.slice('--to='.length).trim();
      if (!value) {
        throw new CliError('USAGE_ERROR', 'Flag --to requires a non-empty account selector.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      targetAccountSelector = value;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account evacuate.`, {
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

  if (positionals.length !== 1) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa account evacuate <account> [--to <account>] [--keep-enabled] [--wait|--detach]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const acc = await resolveAccountArg(ctx, positionals[0]);
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);

  let targetAcc: ResolvedAccount | null = null;
  if (targetAccountSelector) {
    targetAcc = await resolveAccountArg(ctx, targetAccountSelector);
    if (targetAcc.accountId === acc.accountId) {
      throw new CliError(
        'VALIDATION_ERROR',
        'Destination account (--to) must be different from the source account.',
        { exitCode: EXIT_CODES.USAGE }
      );
    }
    if (targetAcc.poolId !== acc.poolId) {
      throw new CliError(
        'VALIDATION_ERROR',
        `Destination account ${targetAcc.accountRef} belongs to pool ${targetAcc.poolId}, not pool ${acc.poolId}.`,
        { exitCode: EXIT_CODES.USAGE }
      );
    }
  }

  if (ctx.flags.dryRun) {
    const plan = await fetchEvacuationPlan(ctx, acc.accountId, {
      ...(targetAcc ? { targetAccountId: targetAcc.accountId } : {}),
      keepEnabled,
      removeAfter: false,
    });

    const { lines, redactedTargets } = renderEvacuatePlanDetails(ctx, plan);

    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'account evacuate',
        accountRef: acc.accountRef,
        ...(targetAcc ? { targetAccountRef: targetAcc.accountRef } : {}),
        keepEnabled,
        wait,
        ...plan,
        targetAccountSummary: redactedTargets,
      },
      [`[dry-run] evacuate account ${acc.accountRef} (${masked}) in pool ${plan.poolId}`, ...lines].join('\n')
    );
    return;
  }

  const jobResult = await runAndWaitJob(ctx, {
    localNoticeLabel: 'account evacuation',
    wait,
    start: (waitInPlace) =>
      ctx.transport.requestJson<EvacuateResponse>(
        `/api/accounts/${encodeURIComponent(acc.accountId)}/evacuate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            wait: waitInPlace,
            removeAfter: false,
            ...(targetAcc ? { targetAccountId: targetAcc.accountId } : {}),
            ...(keepEnabled ? { keepEnabled: true } : {}),
          }),
        }
      ),
    getJobId: (res) => res.jobId,
    kind: 'account_evacuate',
    eventName: 'evacuate_progress',
    labelPrefix: 'evacuate',
    getInlineFallback: buildEvacuateInlineFallback,
    extraDetails: (res) => ({
      accountRef: acc.accountRef,
      sourceAccountId: acc.accountId,
      poolId: res.poolId,
    }),
  });

  if (jobResult.detached) {
    const res = jobResult.startResult;
    emitSuccess(
      ctx,
      { accountRef: acc.accountRef, ...res },
      `Evacuation job ${res.jobId ?? '-'} (${res.status}) for ${acc.accountRef} (${masked}): moved ${res.filesMoved}/${res.totalItems} file(s), ${formatBytes(res.bytesMoved)}${res.queued ? ' [queued]' : ''}.`
    );
    return;
  }

  const { startResult: res, outcome } = jobResult;
  const completed: CompletedEvacuationSummary = {
    jobId: outcome.jobId,
    status: outcome.status,
    sourceAccountId: res.sourceAccountId,
    poolId: res.poolId,
    totalItems: outcome.totalItems,
    filesMoved: outcome.completedItems,
    failedItems: outcome.failedItems,
    totalBytes: outcome.totalBytes,
    bytesMoved: outcome.transferredBytes,
    removed: res.removed,
    queued: false,
    lastError: outcome.lastError,
    targetAccountSummary: outcome.targetAccountSummary,
  };

  const lines = [
    `Evacuation job ${completed.jobId ?? '-'} (${completed.status}) for ${acc.accountRef} (${masked}): moved ${completed.filesMoved}/${completed.totalItems} file(s), ${formatBytes(completed.bytesMoved)}.`,
  ];
  if (completed.targetAccountSummary.length > 0) {
    lines.push(
      '',
      'Target Accounts:',
      renderTargetAccountSummaryTable(completed.targetAccountSummary)
    );
  }

  emitSuccess(
    ctx,
    {
      accountRef: acc.accountRef,
      ...completed,
      keepEnabled,
    },
    lines.join('\n')
  );
}

export async function handleAccountRemove(ctx: CliContext, args: string[]): Promise<void> {
  let evacuate = false;
  let wait = true;
  let explicitDetach = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === '--evacuate') {
      evacuate = true;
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
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account remove.`, {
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

  if (positionals.length !== 1) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa account remove <account> [--evacuate] [--yes] [--wait|--detach]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const acc = await resolveAccountArg(ctx, positionals[0]);
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);

  if (!acc.canSwitchPool && !evacuate) {
    throw new CliError(
      'USAGE_ERROR',
      `Account ${acc.accountRef} (${masked}) still holds files; pass --evacuate --yes to evacuate and remove it.`,
      {
        exitCode: EXIT_CODES.USAGE,
        hint: 'Run `tsubasa account remove <account> --evacuate --yes` or evacuate files first.',
      }
    );
  }

  if (ctx.flags.dryRun) {
    if (!acc.canSwitchPool && evacuate) {
      const plan = await fetchEvacuationPlan(ctx, acc.accountId, { removeAfter: true });
      const { lines, redactedTargets } = renderEvacuatePlanDetails(ctx, plan);
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'account remove',
          accountRef: acc.accountRef,
          requiresEvacuation: true,
          evacuate,
          wait,
          ...plan,
          targetAccountSummary: redactedTargets,
        },
        [`[dry-run] remove account (with evacuation) ${acc.accountRef} (${masked}) in pool ${plan.poolId}`, ...lines].join('\n')
      );
      return;
    }

    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'account remove',
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        poolId: acc.poolId,
        requiresEvacuation: !acc.canSwitchPool,
        evacuate,
        wait,
      },
      `[dry-run] remove account ${acc.accountRef} (${masked})${!acc.canSwitchPool ? ' (with evacuation)' : ''}`
    );
    return;
  }

  await requireConfirmation(
    ctx,
    `remove account ${acc.accountRef} (${masked})${!acc.canSwitchPool ? ' after evacuating its files' : ''}`
  );

  const jobResult = await runAndWaitJob(ctx, {
    localNoticeLabel: !acc.canSwitchPool ? 'account evacuation and removal' : undefined,
    wait,
    start: (waitInPlace) =>
      ctx.transport.requestJson<RemoveAccountResponse>(
        `/api/accounts/${encodeURIComponent(acc.accountId)}${waitInPlace ? '?wait=true' : ''}`,
        { method: 'DELETE' }
      ),
    isDetached: (res) => Boolean(res.queued && !wait),
    getJobId: (res) => (res.queued || !res.removed ? (res.jobId ?? null) : null),
    kind: 'account_evacuate',
    eventName: 'remove_evacuate_progress',
    labelPrefix: 'remove',
    getInlineFallback: (res) => {
      const localFailedCount = typeof res.failedItems === 'number' ? res.failedItems : 0;
      const status =
        res.status ?? (localFailedCount === 0 && (res.removed || res.queued) ? 'completed' : 'failed');
      return buildInlineJobFallback({
        status,
        totalItems: res.filesMoved + localFailedCount,
        completedItems: res.filesMoved,
        failedItems: localFailedCount,
        totalBytes: res.bytesMoved,
        transferredBytes: res.bytesMoved,
        lastError: res.lastError ?? null,
      });
    },
    extraDetails: { accountRef: acc.accountRef, sourceAccountId: acc.accountId },
  });

  if (jobResult.detached) {
    const res = jobResult.startResult;
    emitSuccess(
      ctx,
      { accountRef: acc.accountRef, ...res },
      `Queued evacuation & removal for ${acc.accountRef} (${masked}), jobId=${res.jobId ?? '-'}, filesQueued=${res.filesQueued ?? 0}.`
    );
    return;
  }

  const { startResult: res, outcome } = jobResult;
  if (outcome.jobId) {
    const removed = Boolean(res.removed || outcome.status === 'completed');
    const actionLabel = removed ? 'Removed' : 'Updated';
    const lines = [
      `${actionLabel} account ${acc.accountRef} (${masked}) (moved ${outcome.completedItems} file(s), ${formatBytes(outcome.transferredBytes)}).`,
    ];
    if (outcome.targetAccountSummary.length > 0) {
      lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(outcome.targetAccountSummary));
    }

    emitSuccess(
      ctx,
      {
        accountRef: acc.accountRef,
        sourceAccountId: acc.accountId,
        jobId: outcome.jobId,
        status: outcome.status,
        filesMoved: outcome.completedItems,
        bytesMoved: outcome.transferredBytes,
        removed,
        queued: false,
        targetAccountSummary: outcome.targetAccountSummary,
      },
      lines.join('\n')
    );
    return;
  }

  emitSuccess(
    ctx,
    { accountRef: acc.accountRef, ...res },
    `Removed account ${acc.accountRef} (${masked})${res.filesMoved > 0 ? ` (moved ${res.filesMoved} file(s), ${formatBytes(res.bytesMoved)})` : ''}.`
  );
}

export async function handleAccountMovePool(ctx: CliContext, args: string[]): Promise<void> {
  let targetPoolSelector: string | undefined;
  let evacuate = false;
  let withFiles = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--to') {
      targetPoolSelector = readFlagValue(args, i, '--to');
      i += 1;
      continue;
    }
    if (token.startsWith('--to=')) {
      targetPoolSelector = token.slice('--to='.length).trim();
      continue;
    }
    if (token === '--evacuate') {
      evacuate = true;
      continue;
    }
    if (token === '--with-files') {
      withFiles = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account move-pool.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length !== 1 || !targetPoolSelector) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa account move-pool <account> --to <pool> [--with-files|--evacuate]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  if (evacuate && withFiles) {
    throw new CliError('USAGE_ERROR', 'Choose either --with-files or --evacuate.', {
      exitCode: EXIT_CODES.USAGE,
      hint: '--with-files carries files into the destination pool. --evacuate leaves files in the source pool.',
    });
  }

  const [acc, targetPool] = await Promise.all([
    resolveAccountArg(ctx, positionals[0]),
    resolvePoolArg(ctx, targetPoolSelector),
  ]);
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);
  const unchanged = acc.poolId === targetPool.id;
  const needsEvacuation = evacuate && !acc.canSwitchPool && !unchanged;
  const populatedGuidance =
    'Account holds indexed files. Pass --with-files to carry them into the destination pool, or --evacuate to leave them in the source pool.';

  if (ctx.flags.dryRun) {
    let blockedReason: string | null = null;
    let movePlan: AccountPoolMovePlan | null = null;
    let evacuation: EvacuatePlanResponse | null = null;
    if (!unchanged) {
      if (targetPool.isSharePool) {
        blockedReason = 'Cannot move an account directly into Share Pool.';
      } else if (withFiles) {
        movePlan = await ctx.transport.requestJson<AccountPoolMovePlan>(
          `/api/accounts/${encodeURIComponent(acc.accountId)}/pool/plan`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ poolId: targetPool.id, withFiles: true }),
          }
        );
        blockedReason = movePlan.blockedReason;
      } else if (needsEvacuation) {
        evacuation = await fetchEvacuationPlan(ctx, acc.accountId, { removeAfter: false });
        blockedReason = evacuation.blockedReason;
      } else if (!acc.canSwitchPool) {
        blockedReason = populatedGuidance;
      }
    }
    const canMove =
      blockedReason === null && (movePlan?.canMove ?? evacuation?.canProceed ?? true);
    const hint = evacuation && !canMove
      ? 'Use --with-files to carry this account and its files into the destination pool. Preview it with --dry-run.'
      : null;
    const lines = [
      `[dry-run] move account ${acc.accountRef} (${masked}) from pool ${acc.poolId} to ${targetPool.slug} (id=${targetPool.id})`,
      `Can Move: ${canMove ? 'yes' : 'no'}`,
    ];
    let redactedEvacuation: (Omit<EvacuatePlanResponse, 'targetAccountSummary'> & {
      targetAccountSummary: RedactedPlannedTargetAccountEntry[];
    }) | null = null;
    if (unchanged) {
      lines.push('Account is already in this pool. No changes.');
    }
    if (movePlan) {
      lines.push(
        `Carry Files: ${movePlan.fileCount} file(s), ${formatBytes(movePlan.totalBytes)}, including ${movePlan.trashedFileCount} trashed file(s).`,
        'Files stay on this account and keep their paths and trash state in the destination pool.'
      );
    }
    if (evacuation) {
      const rendered = renderEvacuatePlanDetails(ctx, evacuation);
      redactedEvacuation = { ...evacuation, targetAccountSummary: rendered.redactedTargets };
      lines.push(
        `Evacuation leaves files on other accounts in source pool ${acc.poolId}. The account moves after evacuation and remains disabled.`,
        ...rendered.lines
      );
    } else if (blockedReason) {
      lines.push(`Blocked: ${blockedReason}`);
    }
    if (hint) {
      lines.push(`Hint: ${hint}`);
    }
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'account move-pool',
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        fromPoolId: acc.poolId,
        toPoolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        evacuate,
        withFiles,
        unchanged,
        willEvacuateFirst: canMove && needsEvacuation,
        ...(movePlan ?? {}),
        canMove,
        blockedReason,
        ...(hint ? { hint } : {}),
        ...(redactedEvacuation ? { evacuation: redactedEvacuation } : {}),
      },
      lines.join('\n')
    );
    return;
  }

  if (unchanged) {
    emitSuccess(
      ctx,
      {
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        poolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        unchanged: true,
      },
      `Account ${acc.accountRef} (${masked}) is already in pool "${targetPool.name}" (${targetPool.slug}, id=${targetPool.id}). No changes.`
    );
    return;
  }

  if (targetPool.isSharePool) {
    throw new CliError(
      'SHARE_POOL_READ_ONLY',
      'Cannot move an account directly into Share Pool.',
      { exitCode: EXIT_CODES.CONFLICT }
    );
  }

  if (!acc.canSwitchPool && !evacuate && !withFiles) {
    throw new CliError('ACCOUNT_POOL_LOCKED', populatedGuidance, {
      exitCode: EXIT_CODES.CONFLICT,
      hint: 'Preview either choice with --dry-run before moving the account.',
    });
  }

  let evacuation: CompletedEvacuationSummary | null = null;
  if (evacuate && !acc.canSwitchPool) {
    const jobResult = await runAndWaitJob(ctx, {
      localNoticeLabel: 'account evacuation',
      wait: true,
      start: (waitInPlace) =>
        ctx.transport.requestJson<EvacuateResponse>(
          `/api/accounts/${encodeURIComponent(acc.accountId)}/evacuate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ wait: waitInPlace, removeAfter: false }),
          }
        ),
      getJobId: (res) => res.jobId,
      kind: 'account_evacuate',
      eventName: 'move_pool_evacuate_progress',
      labelPrefix: 'move-pool',
      getInlineFallback: buildEvacuateInlineFallback,
      extraDetails: (res) => ({
        accountRef: acc.accountRef,
        sourceAccountId: acc.accountId,
        poolId: res.poolId,
        targetPoolId: targetPool.id,
        targetPoolSlug: targetPool.slug,
      }),
    });
    if (!jobResult.detached) {
      const { startResult: res, outcome } = jobResult;
      evacuation = {
        jobId: outcome.jobId,
        status: outcome.status,
        sourceAccountId: res.sourceAccountId,
        poolId: res.poolId,
        totalItems: outcome.totalItems,
        filesMoved: outcome.completedItems,
        failedItems: outcome.failedItems,
        totalBytes: outcome.totalBytes,
        bytesMoved: outcome.transferredBytes,
        removed: res.removed,
        queued: false,
        lastError: outcome.lastError,
        targetAccountSummary: outcome.targetAccountSummary,
      };
    }
  }

  const res = await ctx.transport.requestJson<MovePoolResponse>(
    `/api/accounts/${encodeURIComponent(acc.accountId)}/pool`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poolId: targetPool.id, ...(withFiles ? { withFiles: true } : {}) }),
    }
  );
  const lines = [
    `Moved account ${acc.accountRef} (${masked}) to pool "${targetPool.name}" (${targetPool.slug}, id=${targetPool.id}).`,
  ];
  if (withFiles && res.fileCount !== undefined && res.totalBytes !== undefined && res.trashedFileCount !== undefined) {
    lines.push(
      `Carried ${res.fileCount} file(s), ${formatBytes(res.totalBytes)}, including ${res.trashedFileCount} trashed file(s), on the same account.`
    );
  }
  if (evacuation) {
    lines.push(
      `Left ${evacuation.filesMoved} file(s) in source pool ${acc.poolId}. The account remains disabled.`
    );
  }

  emitSuccess(
    ctx,
    {
      accountRef: acc.accountRef,
      toPoolSlug: targetPool.slug,
      withFiles,
      ...(evacuation ? { evacuation } : {}),
      ...res,
    },
    lines.join('\n')
  );
}
