import {
  emitSuccess,
  formatTimestamp,
  parseBoundedInt,
  readFlagValue,
  readInlineFlagValue,
  type CliContext,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatAccountCell, formatBytes, parseProgressIntervalMs, renderTable } from '../lib/format.js';
import {
  assertJobSucceeded,
  pollJobUntilTerminal,
  redactFailedItems,
  redactTargetAccountSummary,
  renderFailedItemsTable,
  renderTargetAccountSummaryTable,
  runAndWaitJob,
  type JobDetailResponse,
  type JobRecord,
} from '../lib/jobWaiter.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from '../lib/redact.js';
import { resumeLocalUploadJob } from '../lib/uploadEngine.js';

export async function handleJobList(ctx: CliContext, args: string[]): Promise<void> {
  let kind: string | undefined;
  let status: string | undefined;
  let limit: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--kind') {
      kind = readFlagValue(args, i, '--kind').trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--kind=')) {
      kind = readInlineFlagValue(token, '--kind');
      continue;
    }
    if (token === '--status') {
      status = readFlagValue(args, i, '--status').trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--status=')) {
      status = readInlineFlagValue(token, '--status');
      continue;
    }
    if (token === '--limit') {
      limit = parseBoundedInt(readFlagValue(args, i, '--limit'), '--limit', { max: 500 });
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=')) {
      limit = parseBoundedInt(token.slice('--limit='.length), '--limit', { max: 500 });
      continue;
    }
    throw new CliError('USAGE_ERROR', `Unknown argument '${token}' for job list.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (status) params.set('status', status);
  if (limit !== undefined) params.set('limit', String(limit));
  const qs = params.toString();

  const res = await ctx.transport.requestJson<{ jobs: JobRecord[] }>(
    `/api/jobs${qs ? `?${qs}` : ''}`
  );
  const jobs = (res.jobs ?? []).map((j) => ({
    ...j,
    accountRef: j.accountId ? toAccountRef(j.accountId) : null,
  }));

  const table = renderTable(
    jobs,
    [
      { key: 'id', header: 'ID' },
      { key: 'kind', header: 'KIND' },
      {
        key: 'status',
        header: 'STATUS',
        format: (j) => j.status === 'paused' && j.pauseReason ? `paused (${j.pauseReason})` : j.status,
      },
      {
        key: 'completedItems',
        header: 'ITEMS',
        align: 'right',
        format: (r) => `${r.completedItems}/${r.totalItems}`,
      },
      {
        key: 'transferredBytes',
        header: 'BYTES',
        align: 'right',
        format: (r) => `${formatBytes(r.transferredBytes)}/${formatBytes(r.totalBytes)}`,
      },
      {
        key: 'accountRef',
        header: 'ACCOUNT',
        format: (r) => formatAccountCell(r.accountId, ctx.flags.showEmails),
      },
      { key: 'updatedAt', header: 'UPDATED', format: (r) => formatTimestamp(r.updatedAt) },
    ],
    { emptyMessage: 'No jobs found.' }
  );

  emitSuccess(ctx, { jobs }, table);
}

export async function handleJobStatus(ctx: CliContext, args: string[]): Promise<void> {
  let follow = false;
  let pollIntervalMs: number | undefined;
  let itemsLimit: number | undefined;
  let itemsOffset: number | undefined;
  let itemStatus: string | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--follow' || token === '-f') {
      follow = true;
      continue;
    }
    if (token === '--progress-interval') {
      pollIntervalMs = parseProgressIntervalMs(readFlagValue(args, i, '--progress-interval'));
      i += 1;
      continue;
    }
    if (token.startsWith('--progress-interval=')) {
      pollIntervalMs = parseProgressIntervalMs(readInlineFlagValue(token, '--progress-interval'));
      continue;
    }
    if (token === '--failed') {
      itemStatus = 'failed';
      continue;
    }
    if (token === '--status') {
      itemStatus = readFlagValue(args, i, '--status').trim().toLowerCase();
      i += 1;
      continue;
    }
    if (token.startsWith('--status=')) {
      itemStatus = readInlineFlagValue(token, '--status').toLowerCase();
      continue;
    }
    if (token === '--limit' || token === '--items-limit') {
      itemsLimit = parseBoundedInt(readFlagValue(args, i, token), token, { min: 0, max: 500 });
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=') || token.startsWith('--items-limit=')) {
      const flagName = token.slice(0, token.indexOf('='));
      itemsLimit = parseBoundedInt(token.slice(flagName.length + 1), flagName, { min: 0, max: 500 });
      continue;
    }
    if (token === '--offset' || token === '--items-offset') {
      itemsOffset = parseBoundedInt(readFlagValue(args, i, token), token, { min: 0 });
      i += 1;
      continue;
    }
    if (token.startsWith('--offset=') || token.startsWith('--items-offset=')) {
      const flagName = token.slice(0, token.indexOf('='));
      itemsOffset = parseBoundedInt(token.slice(flagName.length + 1), flagName, { min: 0 });
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for job status.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length !== 1) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa job status <job-id> [--follow] [--progress-interval <ms|s>] [--limit <n>] [--offset <n>] [--status <status>|--failed]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const jobId = positionals[0];
  const params = new URLSearchParams();
  if (itemsLimit !== undefined) params.set('itemsLimit', String(itemsLimit));
  if (itemsOffset !== undefined) params.set('itemsOffset', String(itemsOffset));
  if (itemStatus) params.set('itemStatus', itemStatus);
  const qs = params.toString();

  const detail = follow
    ? await pollJobUntilTerminal(ctx, jobId, {
        eventName: 'job_progress',
        pollIntervalMs,
        pauseOnInterrupt: false,
        queryString: qs || undefined,
      })
    : await ctx.transport.requestJson<JobDetailResponse>(
        `/api/jobs/${encodeURIComponent(jobId)}${qs ? `?${qs}` : ''}`
      );

  const j = detail.job;
  const phase = typeof j.phase === 'string'
    ? j.phase
    : typeof j.metadata?.phase === 'string'
      ? j.metadata.phase
      : null;
  const errorCode = typeof j.errorCode === 'string'
    ? j.errorCode
    : typeof j.metadata?.errorCode === 'string'
      ? j.metadata.errorCode
      : null;
  const warnings = Array.isArray(j.metadata?.warnings)
    ? j.metadata.warnings.filter((w): w is string => typeof w === 'string')
    : [];
  const retryAfterMs = typeof j.metadata?.retryAfterMs === 'number' ? j.metadata.retryAfterMs : null;

  if (follow) {
    assertJobSucceeded(ctx, {
      jobId: j.id,
      kind: j.kind,
      status: j.status,
      phase,
      totalItems: j.totalItems,
      completedItems: j.completedItems,
      failedItemsCount: j.failedItems,
      skippedItems: j.skippedItems,
      totalBytes: j.totalBytes,
      transferredBytes: j.transferredBytes,
      pauseReason: j.pauseReason,
      lastError: j.lastError,
      errorCode,
      retryAfterMs,
      activeShareCount: detail.activeShareCount ?? 0,
      warnings,
      targetAccountSummary: detail.targetAccountSummary,
      failedItems: detail.failedItems,
      failedItemsTotal: detail.failedItemsTotal ?? j.failedItems,
    });
  }

  const redactedTargets = redactTargetAccountSummary(
    detail.targetAccountSummary,
    ctx.flags.showEmails
  );
  const redactedFailed = redactFailedItems(detail.failedItems, ctx.flags.showEmails);
  const failedTotal = detail.failedItemsTotal ?? j.failedItems;
  const pagination = detail.itemsPagination ?? {
    limit: itemsLimit ?? 100,
    offset: itemsOffset ?? 0,
    total: j.totalItems,
    returned: (detail.items ?? []).length,
    truncated: (detail.items ?? []).length < j.totalItems,
  };

  const lines = [
    `Job ID:      ${j.id}`,
    `Kind:        ${j.kind} (${j.source ?? 'persisted'})`,
    `Status:      ${j.status}`,
  ];
  if (phase) {
    lines.push(`Phase:       ${phase}`);
  }
  if (errorCode) {
    lines.push(`Error Code:  ${errorCode}`);
  }
  lines.push(
    `Pool:        ${j.poolId ?? '-'}`,
    `Source Pool: ${j.sourcePoolId ?? '-'}`,
    `Account:     ${formatAccountCell(j.accountId, ctx.flags.showEmails)}`,
    `Items:       ${j.completedItems}/${j.totalItems} completed, ${j.skippedItems} skipped, ${j.failedItems} failed`,
    `Bytes:       ${formatBytes(j.transferredBytes)} / ${formatBytes(j.totalBytes)}`,
    `Shares Open: ${detail.activeShareCount}`,
    `Created:     ${formatTimestamp(j.createdAt)}`,
    `Updated:     ${formatTimestamp(j.updatedAt)}`,
    `Completed:   ${formatTimestamp(j.completedAt)}`
  );
  if (j.pauseReason) {
    lines.push(`Pause:       ${j.pauseReason}`);
  }
  if (j.lastError) {
    lines.push(
      `Last Error:  ${ctx.flags.showEmails ? j.lastError : scrubEmailsInString(j.lastError)}`
    );
  }
  for (const warning of warnings) {
    lines.push(`Warning:     ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}`);
  }
  if (redactedTargets.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(redactedTargets));
  }
  if (redactedFailed.length > 0) {
    lines.push('', `Failed Items (${failedTotal}):`, renderFailedItemsTable(redactedFailed, failedTotal));
  }
  if (pagination.truncated) {
    lines.push(
      '',
      `Showing ${pagination.returned} of ${pagination.total} matching item(s) (offset=${pagination.offset}, limit=${pagination.limit}). Pass --limit / --offset or --failed to inspect more.`
    );
  }

  emitSuccess(
    ctx,
    {
      ...detail,
      items: detail.items ?? [],
      itemsPagination: pagination,
      targetAccountSummary: redactedTargets,
      failedItems: redactedFailed,
      failedItemsTotal: failedTotal,
      job: {
        ...j,
        phase,
        errorCode,
        accountRef: j.accountId ? toAccountRef(j.accountId) : null,
        metadata: j.metadata,
      },
    },
    lines.join('\n')
  );
}

export async function handleJobResume(ctx: CliContext, args: string[]): Promise<void> {
  let wait = true;
  let explicitDetach = false;
  const positionals: string[] = [];

  for (const token of args) {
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
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for job resume.`, {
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
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa job resume <job-id> [--wait|--detach]', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const jobId = positionals[0];
  const detail = await ctx.transport.requestJson<JobDetailResponse>(
    `/api/jobs/${encodeURIComponent(jobId)}`
  );

  if (ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'job resume',
        jobId,
        kind: detail.job.kind,
        status: detail.job.status,
      },
      `[dry-run] resume ${detail.job.kind} job ${jobId} (status=${detail.job.status})`
    );
    return;
  }

  if (detail.job.kind === 'upload') {
    if (explicitDetach) {
      throw new CliError(
        'USAGE_ERROR',
        'Upload resume runs locally and does not support --detach.',
        {
          exitCode: EXIT_CODES.USAGE,
          hint: 'Omit --detach to resume the upload job in the foreground.',
        }
      );
    }
    const resumed = await resumeLocalUploadJob(ctx, jobId, detail.job);
    emitSuccess(ctx, resumed, `Resumed upload job ${jobId}: status=${String(resumed.status)}`);
    return;
  }

  const isImportDrive = detail.job.kind === 'import_drive';
  const result = await runAndWaitJob<Record<string, unknown>>(ctx, {
    localNoticeLabel: `${detail.job.kind} job resume`,
    alwaysAsyncStart: isImportDrive,
    wait,
    start: (waitInPlace) =>
      ctx.transport.requestJson<Record<string, unknown>>(
        `/api/jobs/${encodeURIComponent(jobId)}/resume`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ wait: isImportDrive ? false : waitInPlace }),
          signal: ctx.signal,
        }
      ),
    getJobId: () => jobId,
    getInitialStatus: (startResult) =>
      typeof startResult.status === 'string' ? startResult.status : null,
    getInitialPhase: (startResult) =>
      typeof startResult.phase === 'string' ? startResult.phase : null,
    kind: (_startResult, finalDetail) => finalDetail?.job.kind ?? detail.job.kind,
    eventName: 'job_resume_progress',
    labelPrefix: `resume:${detail.job.kind}`,
  });

  if (result.detached) {
    const res = result.startResult;
    const warnings = Array.isArray(res.warnings)
      ? res.warnings.filter((w): w is string => typeof w === 'string')
      : [];
    const sanitizedRes: Record<string, unknown> = {
      ...res,
      ...(typeof res.sourceAccountId === 'string'
        ? {
            accountRef: toAccountRef(res.sourceAccountId),
            sourceAccountId: ctx.flags.showEmails ? res.sourceAccountId : maskEmail(res.sourceAccountId),
          }
        : {}),
    };
    const shareSuffix =
      typeof res.activeShareCount === 'number' && res.activeShareCount > 0
        ? `, sharesOpen=${res.activeShareCount}`
        : '';
    const phaseSuffix = typeof res.phase === 'string' ? `, phase=${res.phase}` : '';
    const lines = [
      `Job ${jobId} resume: status=${String(res.status ?? 'ok')}${phaseSuffix}${shareSuffix}${res.queued ? ' (queued)' : ''}`,
    ];
    for (const warning of warnings) {
      lines.push(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}`);
    }
    emitSuccess(ctx, sanitizedRes, lines.join('\n'));
    return;
  }

  const { outcome } = result;
  const resolvedJobId = outcome.jobId ?? jobId;
  const phaseSuffix = outcome.phase ? `, phase=${outcome.phase}` : '';
  const shareSuffix = outcome.activeShareCount > 0 ? `, sharesOpen=${outcome.activeShareCount}` : '';
  const lines = [
    `Job ${resolvedJobId} (${outcome.kind}) resumed and finished: status=${outcome.status}${phaseSuffix}, ${outcome.completedItems}/${outcome.totalItems} completed, ${formatBytes(outcome.transferredBytes)}${shareSuffix}.`,
  ];
  for (const warning of outcome.warnings) {
    lines.push(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}`);
  }
  if (outcome.targetAccountSummary.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(outcome.targetAccountSummary));
  }

  emitSuccess(
    ctx,
    {
      jobId: resolvedJobId,
      kind: outcome.kind,
      status: outcome.status,
      phase: outcome.phase,
      errorCode: outcome.errorCode,
      totalItems: outcome.totalItems,
      completedItems: outcome.completedItems,
      failedItems: outcome.failedItems,
      skippedItems: outcome.skippedItems,
      totalBytes: outcome.totalBytes,
      transferredBytes: outcome.transferredBytes,
      copiedBytes: outcome.copiedBytes,
      streamedBytes: outcome.streamedBytes,
      totalSkippedBytes: outcome.totalSkippedBytes,
      skipCounts: outcome.skipCounts,
      skippedBytesByReason: outcome.skippedBytesByReason,
      activeShareCount: outcome.activeShareCount,
      warnings: outcome.warnings,
      pauseReason: outcome.pauseReason,
      lastError: outcome.lastError,
      queued: false,
      targetAccountSummary: outcome.targetAccountSummary,
    },
    lines.join('\n')
  );
}

export async function handleJobPause(ctx: CliContext, args: string[]): Promise<void> {
  for (const token of args) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for job pause.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  }
  if (args.length !== 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa job pause <job-id>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const jobId = args[0];
  const jobUrl = `/api/jobs/${encodeURIComponent(jobId)}`;
  if (ctx.flags.dryRun) {
    const { job } = await ctx.transport.requestJson<JobDetailResponse>(jobUrl);
    if (job.kind !== 'upload' && job.kind !== 'import_drive') {
      throw new CliError('JOB_NOT_PAUSABLE', `Job '${jobId}' (${job.kind}) cannot be paused.`, {
        exitCode: EXIT_CODES.CONFLICT,
      });
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      const label = job.kind === 'upload' ? 'Upload' : 'Import drive';
      throw new CliError('JOB_NOT_ACTIVE', `${label} job '${jobId}' is ${job.status} and cannot be paused.`, {
        exitCode: EXIT_CODES.CONFLICT,
      });
    }
    emitSuccess(
      ctx,
      { dryRun: true, action: 'job pause', jobId, kind: job.kind, status: job.status },
      `[dry-run] pause ${job.kind} job ${jobId} (status=${job.status})`
    );
    return;
  }

  const res = await ctx.transport.requestJson<{
    jobId: string;
    status: string;
    offsetBytes?: number;
    totalBytes?: number;
    phase?: string | null;
    errorCode?: string | null;
    pauseReason: string | null;
    activeShareCount?: number;
    warnings?: string[];
    lastError?: string | null;
  }>(`${jobUrl}/pause`, { method: 'POST' });

  if (typeof res.offsetBytes === 'number' && typeof res.totalBytes === 'number') {
    const message = res.status === 'completed'
      ? `Upload job ${res.jobId} is already completed.`
      : `Paused upload job ${res.jobId}: ${res.offsetBytes}/${res.totalBytes} bytes${res.pauseReason ? ` (${res.pauseReason})` : ''}.`;
    emitSuccess(ctx, res, message);
    return;
  }

  const warnings = Array.isArray(res.warnings)
    ? res.warnings.filter((w): w is string => typeof w === 'string')
    : [];
  const shares = typeof res.activeShareCount === 'number' ? res.activeShareCount : 0;
  const lines = [
    res.status === 'completed'
      ? `Import drive job ${res.jobId} is already completed (sharesOpen=${shares}).`
      : `Import drive job ${res.jobId}: status=${res.status}${res.pauseReason ? ` (${res.pauseReason})` : ''}, sharesOpen=${shares}.`,
  ];
  for (const warning of warnings) {
    lines.push(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}`);
  }
  emitSuccess(ctx, res, lines.join('\n'));
}

export async function handleJobCancel(ctx: CliContext, args: string[]): Promise<void> {
  const positionals: string[] = [];
  for (const token of args) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for job cancel.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length !== 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa job cancel <job-id>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const jobId = positionals[0];
  if (ctx.flags.dryRun) {
    const detail = await ctx.transport.requestJson<JobDetailResponse>(
      `/api/jobs/${encodeURIComponent(jobId)}`
    );
    emitSuccess(
      ctx,
      { dryRun: true, action: 'job cancel', jobId, kind: detail.job.kind, status: detail.job.status },
      `[dry-run] cancel ${detail.job.kind} job ${jobId} (status=${detail.job.status})`
    );
    return;
  }

  const res = await ctx.transport.requestJson<Record<string, unknown>>(
    `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' }
  );
  const status = res.status;
  const message = status === 'cancelled'
    ? `Cancelled job ${jobId}.`
    : status === 'completed'
      ? `Job ${jobId} is already completed.`
      : status === 'running' || status === 'queued' || status === 'paused'
        ? `Cancellation requested for job ${jobId} (status=${status}).`
        : `Job ${jobId}: status=${String(status ?? 'unknown')}.`;
  emitSuccess(ctx, res, message);
}

export async function handleJob(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa job <list|status|resume|pause|cancel>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  switch (subcommand) {
    case 'list':
      return handleJobList(ctx, rest);
    case 'status':
      return handleJobStatus(ctx, rest);
    case 'resume':
      return handleJobResume(ctx, rest);
    case 'pause':
      return handleJobPause(ctx, rest);
    case 'cancel':
      return handleJobCancel(ctx, rest);
    default:
      throw new CliError(
        'USAGE_ERROR',
        `Unknown job subcommand '${subcommand}'. Expected list, status, resume, pause, or cancel.`,
        { exitCode: EXIT_CODES.USAGE }
      );
  }
}
