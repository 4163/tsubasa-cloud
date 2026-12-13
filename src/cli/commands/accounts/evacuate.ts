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
import { formatBytes, renderTable } from '../../lib/format.js';
import {
  renderTargetAccountSummaryTable,
  runAndWaitJob,
  type FailedJobItemEntry,
  type RedactedTargetAccountSummaryEntry,
  type TargetAccountSummaryEntry,
} from '../../lib/jobWaiter.js';
import { maskEmail, toAccountRef } from '../../lib/redact.js';

interface EvacuatePlanTargetEntry {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

interface EvacuatePlanResponse {
  canProceed: boolean;
  blockedReason: string | null;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  totalBytes: number;
  willDisableSource: boolean;
  targetAccountSummary: EvacuatePlanTargetEntry[];
  availableDailyBudgetBytes: number;
  dailyCapPauseExpected: boolean;
  pathLimitViolations: Array<{
    virtualPath: string;
    byteLength: number;
    maxBytes: number;
    excessBytes: number;
  }>;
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

function buildEvacuateInlineFallback(res: EvacuateResponse) {
  const failedItemsCount = typeof res.failedItems === 'number' ? res.failedItems : 0;
  const failedItems = Array.isArray(res.failedItems)
    ? (res.failedItems as unknown as FailedJobItemEntry[])
    : res.failedItemDetails;
  return {
    status: res.status,
    totalItems: res.totalItems,
    completedItems: res.filesMoved,
    failedItemsCount,
    totalBytes: res.totalBytes,
    transferredBytes: res.bytesMoved,
    pauseReason: res.pauseReason ?? null,
    lastError: res.lastError,
    targetAccountSummary: res.targetAccountSummary,
    failedItems,
    failedItemsTotal: res.failedItemsTotal ?? failedItemsCount,
  };
}

function renderEvacuatePlanHuman(
  ctx: CliContext,
  acc: ResolvedAccount,
  masked: string,
  plan: EvacuatePlanResponse,
  actionLabel: string
): {
  lines: string[];
  redactedTargets: Array<EvacuatePlanTargetEntry & { accountRef: string }>;
} {
  const redactedTargets = (plan.targetAccountSummary ?? []).map((t) => ({
    ...t,
    accountRef: toAccountRef(t.accountId),
    accountId: ctx.flags.showEmails ? t.accountId : maskEmail(t.accountId),
  }));

  const lines = [
    `[dry-run] ${actionLabel} ${acc.accountRef} (${masked}) in pool ${plan.poolId}`,
    `Can Proceed:  ${plan.canProceed ? 'yes' : 'no'} | Will Disable Source: ${plan.willDisableSource ? 'yes' : 'no'}`,
    `Scope:        ${plan.totalItems} file(s), ${formatBytes(plan.totalBytes)}`,
    `24h Budget:   ${formatBytes(plan.availableDailyBudgetBytes)} (pauseExpected=${plan.dailyCapPauseExpected})`,
  ];

  if (plan.blockedReason) {
    lines.push(`Blocked:      ${plan.blockedReason}`);
  }

  if (plan.pathLimitViolations && plan.pathLimitViolations.length > 0) {
    lines.push('', `Path Limit Violations (${plan.pathLimitViolations.length}):`);
    lines.push(
      renderTable(
        plan.pathLimitViolations.slice(0, 20).map((v) => ({ ...v })),
        [
          { key: 'virtualPath', header: 'PATH' },
          { key: 'byteLength', header: 'BYTES', align: 'right' },
          { key: 'excessBytes', header: 'OVER BY', align: 'right' },
        ]
      )
    );
  }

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
    const plan = await ctx.transport.requestJson<EvacuatePlanResponse>(
      `/api/accounts/${encodeURIComponent(acc.accountId)}/evacuate/plan`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(targetAcc ? { targetAccountId: targetAcc.accountId } : {}),
          keepEnabled,
          removeAfter: false,
        }),
      }
    );

    const { lines, redactedTargets } = renderEvacuatePlanHuman(
      ctx,
      acc,
      masked,
      plan,
      'evacuate account'
    );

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
      lines.join('\n')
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
      const plan = await ctx.transport.requestJson<EvacuatePlanResponse>(
        `/api/accounts/${encodeURIComponent(acc.accountId)}/evacuate/plan`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ removeAfter: true }),
        }
      );
      const { lines, redactedTargets } = renderEvacuatePlanHuman(
        ctx,
        acc,
        masked,
        plan,
        'remove account (with evacuation)'
      );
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
        lines.join('\n')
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
      return {
        status,
        totalItems: res.filesMoved + localFailedCount,
        completedItems: res.filesMoved,
        failedItemsCount: localFailedCount,
        totalBytes: res.bytesMoved,
        transferredBytes: res.bytesMoved,
        lastError: res.lastError ?? null,
      };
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
  if (res.queued && outcome.jobId) {
    const lines = [
      `Removed account ${acc.accountRef} (${masked}) (moved ${outcome.completedItems} file(s), ${formatBytes(outcome.transferredBytes)}).`,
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
        removed: true,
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
      'Usage: tsubasa account move-pool <account> --to <pool> [--evacuate]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const [acc, targetPool] = await Promise.all([
    resolveAccountArg(ctx, positionals[0]),
    resolvePoolArg(ctx, targetPoolSelector),
  ]);
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);

  if (ctx.flags.dryRun) {
    const canMove = (acc.canSwitchPool || evacuate) && !targetPool.isSharePool;
    const blockedReason =
      !acc.canSwitchPool && !evacuate
        ? 'Account holds indexed files; pass --evacuate or evacuate files first.'
        : targetPool.isSharePool
          ? 'Cannot move an account directly into Share Pool.'
          : null;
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
        willEvacuateFirst: evacuate && !acc.canSwitchPool,
        canMove,
        blockedReason,
      },
      `[dry-run] move account ${acc.accountRef} (${masked}) from pool ${acc.poolId} to ${targetPool.slug} (id=${targetPool.id})${evacuate && !acc.canSwitchPool ? ' [evacuate first]' : ''}${blockedReason ? ` [blocked: ${blockedReason}]` : ''}`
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

  const res = await ctx.transport.requestJson<Record<string, unknown>>(
    `/api/accounts/${encodeURIComponent(acc.accountId)}/pool`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poolId: targetPool.id }),
    }
  );

  emitSuccess(
    ctx,
    {
      accountRef: acc.accountRef,
      accountId: acc.accountId,
      toPoolSlug: targetPool.slug,
      ...(evacuation ? { evacuation } : {}),
      ...res,
    },
    `Moved account ${acc.accountRef} (${masked}) to pool "${targetPool.name}" (${targetPool.slug}, id=${targetPool.id})${evacuation ? ` after evacuating ${evacuation.filesMoved} file(s)` : ''}.`
  );
}
