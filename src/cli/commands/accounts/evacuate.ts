import type {
  AccountPoolMovePlan,
  AccountPoolMovePlanItem,
  BatchAccountPoolMovePlan,
} from '../../../shared/domainTypes.js';
import {
  emitSuccess,
  fetchAccountCandidates,
  readFlagValue,
  readInlineFlagValue,
  readStdinLines,
  requireConfirmation,
  resolveAccountArg,
  resolvePoolArg,
  type CliContext,
  type PoolInfo,
  type ResolvedAccount,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import {
  formatBytes,
  redactPlannedTargetAccounts,
  renderPathLimitViolationsTable,
  renderPlannedTargetAccountsTable,
  renderTable,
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
import { resolveAccountSelector } from '../../lib/selectors.js';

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
  phase?: string | null;
  errorCode?: string | null;
  activeShareCount?: number;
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
  phase?: string | null;
  errorCode?: string | null;
  activeShareCount?: number;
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
  phase: string | null;
  errorCode: string | null;
  activeShareCount: number;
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
    phase: res.phase,
    activeShareCount: res.activeShareCount,
    totalItems: res.totalItems,
    completedItems: res.filesMoved,
    failedItems: res.failedItems,
    totalBytes: res.totalBytes,
    transferredBytes: res.bytesMoved,
    pauseReason: res.pauseReason,
    lastError: res.lastError,
    errorCode: res.errorCode,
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
    phase: outcome.phase,
    errorCode: outcome.errorCode,
    activeShareCount: outcome.activeShareCount,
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
        phase: res.phase,
        errorCode: res.errorCode,
        activeShareCount: res.activeShareCount,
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
        phase: outcome.phase,
        errorCode: outcome.errorCode,
        activeShareCount: outcome.activeShareCount,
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

const POPULATED_MOVE_GUIDANCE =
  'Account holds indexed files. Pass --with-files to carry them into the destination pool, or --evacuate to leave them in the source pool.';

const EVACUATE_BLOCKED_HINT =
  'Use --with-files to carry this account and its files into the destination pool. Preview it with --dry-run.';

interface RedactedEvacuationPlan extends Omit<EvacuatePlanResponse, 'targetAccountSummary'> {
  targetAccountSummary: RedactedPlannedTargetAccountEntry[];
}

interface BulkDryRunAccountEntry {
  accountRef: string;
  accountId: string;
  fromPoolId: number;
  toPoolId: number;
  toPoolSlug: string;
  unchanged: boolean;
  canMove: boolean;
  blockedReason: string | null;
  fileCount?: number;
  trashedFileCount?: number;
  totalBytes?: number;
  willEvacuateFirst?: boolean;
  hint?: string;
  evacuation?: RedactedEvacuationPlan;
}

interface BulkMoveAccountResult {
  accountRef: string;
  accountId: string;
  fromPoolId: number;
  poolId: number;
  toPoolSlug: string;
  rootFolderId: string | null;
  unchanged: boolean;
  fileCount?: number;
  trashedFileCount?: number;
  totalBytes?: number;
  evacuation?: CompletedEvacuationSummary;
}

async function fetchBatchPoolMovePlan(
  ctx: CliContext,
  accountIds: readonly string[],
  poolId: number
): Promise<BatchAccountPoolMovePlan> {
  return ctx.transport.requestJson<BatchAccountPoolMovePlan>('/api/accounts/pool/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountIds, poolId, withFiles: true }),
  });
}

function findFullPoolEvacuationBlocks(
  movingAccounts: readonly ResolvedAccount[],
  allAccounts: readonly ResolvedAccount[]
): Map<number, string> {
  const populatedPools = new Set<number>();
  const movingIdsByPool = new Map<number, Set<string>>();
  for (const acc of movingAccounts) {
    let ids = movingIdsByPool.get(acc.poolId);
    if (!ids) {
      ids = new Set<string>();
      movingIdsByPool.set(acc.poolId, ids);
    }
    ids.add(acc.accountId);
    if (!acc.canSwitchPool) {
      populatedPools.add(acc.poolId);
    }
  }
  const blocks = new Map<number, string>();
  for (const poolId of populatedPools) {
    const movingIds = movingIdsByPool.get(poolId)!;
    const hasReceiver = allAccounts.some(
      (candidate) =>
        candidate.poolId === poolId &&
        candidate.authorized &&
        !candidate.isDisabled &&
        !movingIds.has(candidate.accountId)
    );
    if (!hasReceiver) {
      blocks.set(
        poolId,
        `Cannot evacuate every active account out of pool ${poolId} because no receiving account remains in that pool. Use --with-files instead.`
      );
    }
  }
  return blocks;
}

async function evacuateAccountForPoolMove(
  ctx: CliContext,
  acc: ResolvedAccount,
  targetPool: PoolInfo
): Promise<CompletedEvacuationSummary | null> {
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
  if (jobResult.detached) {
    return null;
  }
  const { startResult: res, outcome } = jobResult;
  return {
    jobId: outcome.jobId,
    status: outcome.status,
    phase: outcome.phase,
    errorCode: outcome.errorCode,
    activeShareCount: outcome.activeShareCount,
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

function postAccountPoolMove(
  ctx: CliContext,
  accountId: string,
  poolId: number,
  withFiles: boolean
): Promise<MovePoolResponse> {
  return ctx.transport.requestJson<MovePoolResponse>(
    `/api/accounts/${encodeURIComponent(accountId)}/pool`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poolId, ...(withFiles ? { withFiles: true } : {}) }),
    }
  );
}

function resolveUniqueAccountsFromSelectors(
  selectors: readonly string[],
  candidates: readonly ResolvedAccount[]
): ResolvedAccount[] {
  const seen = new Set<string>();
  const resolved: ResolvedAccount[] = [];
  for (const selector of selectors) {
    const matched = resolveAccountSelector(selector, candidates);
    if (!matched) {
      throw new CliError('ACCOUNT_NOT_FOUND', `Account '${selector}' not found.`, {
        exitCode: EXIT_CODES.NOT_FOUND,
        hint: 'Run `tsubasa account list` to see available accountRef values and accounts.',
      });
    }
    if (seen.has(matched.accountId)) {
      continue;
    }
    seen.add(matched.accountId);
    resolved.push(matched);
  }
  return resolved;
}

async function handleSingleAccountMovePool(
  ctx: CliContext,
  acc: ResolvedAccount,
  targetPool: PoolInfo,
  options: { withFiles: boolean; evacuate: boolean }
): Promise<void> {
  const { withFiles, evacuate } = options;
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);
  const unchanged = acc.poolId === targetPool.id;
  const needsEvacuation = evacuate && !acc.canSwitchPool && !unchanged;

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
        blockedReason = POPULATED_MOVE_GUIDANCE;
      }
    }
    const canMove =
      blockedReason === null && (movePlan?.canMove ?? evacuation?.canProceed ?? true);
    const hint = evacuation && !canMove ? EVACUATE_BLOCKED_HINT : null;
    const lines = [
      `[dry-run] move account ${acc.accountRef} (${masked}) from pool ${acc.poolId} to ${targetPool.slug} (id=${targetPool.id})`,
      `Can Move: ${canMove ? 'yes' : 'no'}`,
    ];
    let redactedEvacuation: RedactedEvacuationPlan | null = null;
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
    throw new CliError('ACCOUNT_POOL_LOCKED', POPULATED_MOVE_GUIDANCE, {
      exitCode: EXIT_CODES.CONFLICT,
      hint: 'Preview either choice with --dry-run before moving the account.',
    });
  }

  const evacuation =
    evacuate && !acc.canSwitchPool
      ? await evacuateAccountForPoolMove(ctx, acc, targetPool)
      : null;

  const res = await postAccountPoolMove(ctx, acc.accountId, targetPool.id, withFiles);
  const lines = [
    `Moved account ${acc.accountRef} (${masked}) to pool "${targetPool.name}" (${targetPool.slug}, id=${targetPool.id}).`,
  ];
  if (
    withFiles &&
    res.fileCount !== undefined &&
    res.totalBytes !== undefined &&
    res.trashedFileCount !== undefined
  ) {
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

async function handleBulkAccountMovePool(
  ctx: CliContext,
  selectedAccounts: readonly ResolvedAccount[],
  targetPool: PoolInfo,
  options: {
    sourcePool: PoolInfo | null;
    allAccounts: readonly ResolvedAccount[];
    withFiles: boolean;
    evacuate: boolean;
  }
): Promise<void> {
  const { sourcePool, allAccounts, withFiles, evacuate } = options;
  const fromPoolId = sourcePool?.id ?? null;
  const fromPoolSlug = sourcePool?.slug ?? null;

  if (selectedAccounts.length === 0) {
    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'account move-pool',
          fromPoolId,
          fromPoolSlug,
          toPoolId: targetPool.id,
          toPoolSlug: targetPool.slug,
          withFiles,
          evacuate,
          canMove: true,
          blockedReason: null,
          totalCount: 0,
          movableCount: 0,
          unchangedCount: 0,
          blockedCount: 0,
          fileCount: 0,
          trashedFileCount: 0,
          totalBytes: 0,
          accounts: [],
        },
        sourcePool
          ? `[dry-run] No accounts in pool "${sourcePool.name}" (${sourcePool.slug}, id=${sourcePool.id}). Nothing to move.`
          : '[dry-run] No accounts selected. Nothing to move.'
      );
      return;
    }

    emitSuccess(
      ctx,
      {
        action: 'account move-pool',
        fromPoolId,
        fromPoolSlug,
        toPoolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        withFiles,
        evacuate,
        totalCount: 0,
        movedCount: 0,
        unchangedCount: 0,
        fileCount: 0,
        trashedFileCount: 0,
        totalBytes: 0,
        accounts: [],
      },
      sourcePool
        ? `No accounts in pool "${sourcePool.name}" (${sourcePool.slug}, id=${sourcePool.id}). Nothing to move.`
        : 'No accounts selected. Nothing to move.'
    );
    return;
  }

  const unchangedAccounts = selectedAccounts.filter((acc) => acc.poolId === targetPool.id);
  const movingAccounts = selectedAccounts.filter((acc) => acc.poolId !== targetPool.id);
  const fullPoolEvacBlocks =
    evacuate && movingAccounts.length > 0
      ? findFullPoolEvacuationBlocks(movingAccounts, allAccounts)
      : new Map<number, string>();

  if (ctx.flags.dryRun) {
    let batchPlanById: Map<string, AccountPoolMovePlanItem> | null = null;
    let batchPlanSummary: BatchAccountPoolMovePlan | null = null;
    if (!targetPool.isSharePool && withFiles && movingAccounts.length > 0) {
      batchPlanSummary = await fetchBatchPoolMovePlan(
        ctx,
        movingAccounts.map((acc) => acc.accountId),
        targetPool.id
      );
      batchPlanById = new Map(batchPlanSummary.accounts.map((item) => [item.accountId, item]));
    }

    const entries: BulkDryRunAccountEntry[] = [];
    for (const acc of selectedAccounts) {
      const unchanged = acc.poolId === targetPool.id;
      if (unchanged) {
        entries.push({
          accountRef: acc.accountRef,
          accountId: acc.accountId,
          fromPoolId: acc.poolId,
          toPoolId: targetPool.id,
          toPoolSlug: targetPool.slug,
          unchanged: true,
          canMove: true,
          blockedReason: null,
        });
        continue;
      }

      if (targetPool.isSharePool) {
        entries.push({
          accountRef: acc.accountRef,
          accountId: acc.accountId,
          fromPoolId: acc.poolId,
          toPoolId: targetPool.id,
          toPoolSlug: targetPool.slug,
          unchanged: false,
          canMove: false,
          blockedReason: 'Cannot move an account directly into Share Pool.',
        });
        continue;
      }

      if (withFiles) {
        const plan = batchPlanById?.get(acc.accountId);
        entries.push({
          accountRef: acc.accountRef,
          accountId: acc.accountId,
          fromPoolId: acc.poolId,
          toPoolId: targetPool.id,
          toPoolSlug: targetPool.slug,
          unchanged: false,
          canMove: plan?.canMove ?? false,
          blockedReason: plan?.blockedReason ?? 'Missing move plan for account.',
          fileCount: plan?.fileCount ?? 0,
          trashedFileCount: plan?.trashedFileCount ?? 0,
          totalBytes: plan?.totalBytes ?? 0,
        });
        continue;
      }

      if (evacuate) {
        const poolEvacBlockReason = fullPoolEvacBlocks.get(acc.poolId);
        if (!acc.canSwitchPool && poolEvacBlockReason) {
          entries.push({
            accountRef: acc.accountRef,
            accountId: acc.accountId,
            fromPoolId: acc.poolId,
            toPoolId: targetPool.id,
            toPoolSlug: targetPool.slug,
            unchanged: false,
            canMove: false,
            blockedReason: poolEvacBlockReason,
            willEvacuateFirst: false,
            hint: EVACUATE_BLOCKED_HINT,
          });
          continue;
        }
        if (!acc.canSwitchPool) {
          const evPlan = await fetchEvacuationPlan(ctx, acc.accountId, { removeAfter: false });
          const rendered = renderEvacuatePlanDetails(ctx, evPlan);
          const canMove = evPlan.blockedReason === null && evPlan.canProceed;
          entries.push({
            accountRef: acc.accountRef,
            accountId: acc.accountId,
            fromPoolId: acc.poolId,
            toPoolId: targetPool.id,
            toPoolSlug: targetPool.slug,
            unchanged: false,
            canMove,
            blockedReason: evPlan.blockedReason,
            willEvacuateFirst: canMove,
            ...(canMove ? {} : { hint: EVACUATE_BLOCKED_HINT }),
            evacuation: { ...evPlan, targetAccountSummary: rendered.redactedTargets },
          });
          continue;
        }
        entries.push({
          accountRef: acc.accountRef,
          accountId: acc.accountId,
          fromPoolId: acc.poolId,
          toPoolId: targetPool.id,
          toPoolSlug: targetPool.slug,
          unchanged: false,
          canMove: true,
          blockedReason: null,
          willEvacuateFirst: false,
        });
        continue;
      }

      const blockedReason = acc.canSwitchPool ? null : POPULATED_MOVE_GUIDANCE;
      entries.push({
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        fromPoolId: acc.poolId,
        toPoolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        unchanged: false,
        canMove: blockedReason === null,
        blockedReason,
      });
    }

    const blockedEntries = entries.filter((entry) => !entry.canMove);
    const movableCount = entries.filter((entry) => !entry.unchanged && entry.canMove).length;
    const canMove = blockedEntries.length === 0 && (batchPlanSummary?.canMove ?? true);
    const blockedReason = canMove
      ? null
      : (batchPlanSummary?.blockedReason ?? blockedEntries[0]?.blockedReason ?? null);
    const fileCount = batchPlanSummary?.fileCount ?? 0;
    const trashedFileCount = batchPlanSummary?.trashedFileCount ?? 0;
    const totalBytes = batchPlanSummary?.totalBytes ?? 0;

    const lines = [
      `[dry-run] move ${selectedAccounts.length} account(s)${sourcePool ? ` from pool "${sourcePool.name}" (${sourcePool.slug}, id=${sourcePool.id})` : ''} to ${targetPool.slug} (id=${targetPool.id})`,
      `Can Move: ${canMove ? 'yes' : 'no'} (${movableCount} to move, ${unchangedAccounts.length} unchanged, ${blockedEntries.length} blocked)`,
    ];
    if (withFiles && movingAccounts.length > 0) {
      lines.push(
        `Carry Files: ${fileCount} file(s), ${formatBytes(totalBytes)}, including ${trashedFileCount} trashed file(s).`
      );
    }
    if (blockedReason) {
      lines.push(`Blocked: ${blockedReason}`);
    }
    lines.push(
      '',
      renderTable(
        entries.map((entry) => ({
          accountRef: entry.accountRef,
          fromPoolId: entry.fromPoolId,
          status: entry.unchanged ? 'unchanged' : entry.canMove ? 'move' : 'blocked',
          files: entry.fileCount ?? '-',
          bytes: entry.totalBytes !== undefined ? formatBytes(entry.totalBytes) : '-',
          note: entry.blockedReason ?? (entry.willEvacuateFirst ? 'evacuate first' : ''),
        })),
        [
          { key: 'accountRef', header: 'REF' },
          { key: 'fromPoolId', header: 'FROM', align: 'right' },
          { key: 'status', header: 'STATUS' },
          { key: 'files', header: 'FILES', align: 'right' },
          { key: 'bytes', header: 'BYTES', align: 'right' },
          { key: 'note', header: 'NOTE' },
        ]
      )
    );

    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'account move-pool',
        fromPoolId,
        fromPoolSlug,
        toPoolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        withFiles,
        evacuate,
        canMove,
        blockedReason,
        totalCount: selectedAccounts.length,
        movableCount,
        unchangedCount: unchangedAccounts.length,
        blockedCount: blockedEntries.length,
        fileCount,
        trashedFileCount,
        totalBytes,
        accounts: entries,
      },
      lines.join('\n')
    );
    return;
  }

  if (movingAccounts.length > 0) {
    if (targetPool.isSharePool) {
      throw new CliError(
        'SHARE_POOL_READ_ONLY',
        'Cannot move an account directly into Share Pool.',
        { exitCode: EXIT_CODES.CONFLICT }
      );
    }

    if (withFiles) {
      const plan = await fetchBatchPoolMovePlan(
        ctx,
        movingAccounts.map((acc) => acc.accountId),
        targetPool.id
      );
      if (!plan.canMove) {
        throw new CliError(
          'ACCOUNT_POOL_LOCKED',
          plan.blockedReason ?? 'One or more accounts cannot move with files.',
          {
            exitCode: EXIT_CODES.CONFLICT,
            details: plan,
            hint: 'Run with --dry-run --json to inspect per-account blockers.',
          }
        );
      }
    } else if (evacuate) {
      if (fullPoolEvacBlocks.size > 0) {
        const blockedPools = Array.from(fullPoolEvacBlocks, ([poolId, reason]) => ({
          poolId,
          reason,
        }));
        throw new CliError('ACCOUNT_POOL_LOCKED', blockedPools[0].reason, {
          exitCode: EXIT_CODES.CONFLICT,
          details: {
            poolId: blockedPools[0].poolId,
            reason: blockedPools[0].reason,
            blockedPools,
          },
          hint: EVACUATE_BLOCKED_HINT,
        });
      }
    } else {
      const populated = movingAccounts.filter((acc) => !acc.canSwitchPool);
      if (populated.length > 0) {
        throw new CliError('ACCOUNT_POOL_LOCKED', POPULATED_MOVE_GUIDANCE, {
          exitCode: EXIT_CODES.CONFLICT,
          details: {
            blockedAccounts: populated.map((acc) => ({
              accountRef: acc.accountRef,
              accountId: acc.accountId,
              fromPoolId: acc.poolId,
            })),
          },
          hint: 'Preview either choice with --dry-run before moving these accounts.',
        });
      }
    }
  }

  const results: BulkMoveAccountResult[] = [];
  const moved: BulkMoveAccountResult[] = [];
  let fileCount = 0;
  let trashedFileCount = 0;
  let totalBytes = 0;

  for (let i = 0; i < selectedAccounts.length; i += 1) {
    const acc = selectedAccounts[i];
    if (acc.poolId === targetPool.id) {
      results.push({
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        fromPoolId: acc.poolId,
        poolId: targetPool.id,
        toPoolSlug: targetPool.slug,
        rootFolderId: null,
        unchanged: true,
      });
      continue;
    }

    try {
      const evacuation =
        evacuate && !acc.canSwitchPool
          ? await evacuateAccountForPoolMove(ctx, acc, targetPool)
          : null;
      const res = await postAccountPoolMove(ctx, acc.accountId, targetPool.id, withFiles);
      const entry: BulkMoveAccountResult = {
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        fromPoolId: acc.poolId,
        poolId: res.poolId,
        toPoolSlug: targetPool.slug,
        rootFolderId: res.rootFolderId,
        unchanged: false,
        ...(res.fileCount !== undefined ? { fileCount: res.fileCount } : {}),
        ...(res.trashedFileCount !== undefined ? { trashedFileCount: res.trashedFileCount } : {}),
        ...(res.totalBytes !== undefined ? { totalBytes: res.totalBytes } : {}),
        ...(evacuation ? { evacuation } : {}),
      };
      fileCount += res.fileCount ?? 0;
      trashedFileCount += res.trashedFileCount ?? 0;
      totalBytes += res.totalBytes ?? 0;
      moved.push(entry);
      results.push(entry);
    } catch (err) {
      const remaining = selectedAccounts
        .slice(i + 1)
        .filter((item) => item.poolId !== targetPool.id)
        .map((item) => ({
          accountRef: item.accountRef,
          accountId: item.accountId,
          fromPoolId: item.poolId,
        }));
      const failed = {
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        fromPoolId: acc.poolId,
        code: err instanceof CliError ? err.code : 'RUNTIME_ERROR',
        message: err instanceof Error ? err.message : String(err),
      };
      throw new CliError(
        failed.code,
        `Failed while moving account ${acc.accountRef} to pool ${targetPool.slug}: ${failed.message}`,
        {
          exitCode: err instanceof CliError ? err.exitCode : EXIT_CODES.RUNTIME,
          hint: err instanceof CliError ? err.hint : null,
          details: {
            moved,
            failed,
            remaining,
            toPoolId: targetPool.id,
            toPoolSlug: targetPool.slug,
          },
          cause: err,
        }
      );
    }
  }

  const lines = [
    `Moved ${moved.length} account(s) to pool "${targetPool.name}" (${targetPool.slug}, id=${targetPool.id})${unchangedAccounts.length > 0 ? ` (${unchangedAccounts.length} unchanged)` : ''}.`,
  ];
  if (withFiles && moved.length > 0) {
    lines.push(
      `Carried ${fileCount} file(s), ${formatBytes(totalBytes)}, including ${trashedFileCount} trashed file(s).`
    );
  }
  lines.push(
    '',
    renderTable(
      results.map((entry) => ({
        accountRef: entry.accountRef,
        fromPoolId: entry.fromPoolId,
        status: entry.unchanged ? 'unchanged' : 'moved',
        files: entry.fileCount ?? '-',
        bytes: entry.totalBytes !== undefined ? formatBytes(entry.totalBytes) : '-',
      })),
      [
        { key: 'accountRef', header: 'REF' },
        { key: 'fromPoolId', header: 'FROM', align: 'right' },
        { key: 'status', header: 'STATUS' },
        { key: 'files', header: 'FILES', align: 'right' },
        { key: 'bytes', header: 'BYTES', align: 'right' },
      ]
    )
  );

  emitSuccess(
    ctx,
    {
      action: 'account move-pool',
      fromPoolId,
      fromPoolSlug,
      toPoolId: targetPool.id,
      toPoolSlug: targetPool.slug,
      withFiles,
      evacuate,
      totalCount: selectedAccounts.length,
      movedCount: moved.length,
      unchangedCount: unchangedAccounts.length,
      fileCount,
      trashedFileCount,
      totalBytes,
      accounts: results,
    },
    lines.join('\n')
  );
}

export async function handleAccountMovePool(ctx: CliContext, args: string[]): Promise<void> {
  let targetPoolSelector: string | undefined;
  let fromPoolSelector: string | undefined;
  let useStdin = false;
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
      targetPoolSelector = readInlineFlagValue(token, '--to');
      continue;
    }
    if (token === '--from-pool') {
      fromPoolSelector = readFlagValue(args, i, '--from-pool');
      i += 1;
      continue;
    }
    if (token.startsWith('--from-pool=')) {
      fromPoolSelector = readInlineFlagValue(token, '--from-pool');
      continue;
    }
    if (token === '--stdin') {
      useStdin = true;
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

  if (evacuate && withFiles) {
    throw new CliError('USAGE_ERROR', 'Choose either --with-files or --evacuate.', {
      exitCode: EXIT_CODES.USAGE,
      hint: '--with-files carries files into the destination pool. --evacuate leaves files in the source pool.',
    });
  }

  if (fromPoolSelector !== undefined && (positionals.length > 0 || useStdin)) {
    throw new CliError(
      'USAGE_ERROR',
      'Cannot combine --from-pool with positional accounts or --stdin.',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const stdinLines = useStdin ? await readStdinLines() : [];
  const rawSelectors = [...positionals, ...stdinLines];

  if (!targetPoolSelector || (fromPoolSelector === undefined && rawSelectors.length === 0)) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa account move-pool <account...>|--from-pool <pool>|--stdin --to <pool> [--with-files|--evacuate]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const isBulkMode = fromPoolSelector !== undefined || useStdin || rawSelectors.length > 1;
  if (!isBulkMode) {
    const [acc, targetPool] = await Promise.all([
      resolveAccountArg(ctx, rawSelectors[0]),
      resolvePoolArg(ctx, targetPoolSelector),
    ]);
    await handleSingleAccountMovePool(ctx, acc, targetPool, { withFiles, evacuate });
    return;
  }

  const [targetPool, allAccounts, sourcePool] = await Promise.all([
    resolvePoolArg(ctx, targetPoolSelector),
    fetchAccountCandidates(ctx),
    fromPoolSelector !== undefined ? resolvePoolArg(ctx, fromPoolSelector) : Promise.resolve(null),
  ]);

  const selectedAccounts = sourcePool
    ? allAccounts.filter((acc) => acc.poolId === sourcePool.id)
    : resolveUniqueAccountsFromSelectors(rawSelectors, allAccounts);

  await handleBulkAccountMovePool(ctx, selectedAccounts, targetPool, {
    sourcePool,
    allAccounts,
    withFiles,
    evacuate,
  });
}
