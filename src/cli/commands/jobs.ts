import {
  emitSuccess,
  formatTimestamp,
  readFlagValue,
  type CliContext,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatBytes, renderTable } from '../lib/format.js';
import {
  assertJobSucceeded,
  emitLocalRunNotice,
  pollJobUntilTerminal,
  redactFailedItems,
  redactTargetAccountSummary,
  renderFailedItemsTable,
  renderTargetAccountSummaryTable,
  type JobDetailResponse,
  type JobRecord,
} from '../lib/jobWaiter.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from '../lib/redact.js';
import { resumeLocalUploadJob } from './upload.js';

function formatAccount(accountId: string | null | undefined, showEmails: boolean): string {
  if (!accountId) return '-';
  const ref = toAccountRef(accountId);
  return showEmails ? `${ref} (${accountId})` : `${ref} (${maskEmail(accountId)})`;
}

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
      kind = token.slice('--kind='.length).trim();
      continue;
    }
    if (token === '--status') {
      status = readFlagValue(args, i, '--status').trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--status=')) {
      status = token.slice('--status='.length).trim();
      continue;
    }
    if (token === '--limit') {
      const parsed = Number(readFlagValue(args, i, '--limit'));
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        throw new CliError('VALIDATION_ERROR', 'Flag --limit must be an integer between 1 and 500.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      limit = parsed;
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=')) {
      const parsed = Number(token.slice('--limit='.length));
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        throw new CliError('VALIDATION_ERROR', 'Flag --limit must be an integer between 1 and 500.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      limit = parsed;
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
      { key: 'status', header: 'STATUS' },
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
        format: (r) => formatAccount(r.accountId, ctx.flags.showEmails),
      },
      { key: 'updatedAt', header: 'UPDATED', format: (r) => formatTimestamp(r.updatedAt) },
    ],
    { emptyMessage: 'No jobs found.' }
  );

  emitSuccess(ctx, { jobs }, table);
}

export async function handleJobStatus(ctx: CliContext, args: string[]): Promise<void> {
  let follow = false;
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
      itemStatus = token.slice('--status='.length).trim().toLowerCase();
      continue;
    }
    if (token === '--limit' || token === '--items-limit') {
      const parsed = Number(readFlagValue(args, i, token));
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        throw new CliError('VALIDATION_ERROR', `Flag ${token} must be an integer between 1 and 500.`, {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      itemsLimit = parsed;
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=') || token.startsWith('--items-limit=')) {
      const raw = token.slice(token.indexOf('=') + 1);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        throw new CliError('VALIDATION_ERROR', 'Flag --limit must be an integer between 1 and 500.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      itemsLimit = parsed;
      continue;
    }
    if (token === '--offset' || token === '--items-offset') {
      const parsed = Number(readFlagValue(args, i, token));
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new CliError('VALIDATION_ERROR', `Flag ${token} must be a non-negative integer.`, {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      itemsOffset = parsed;
      i += 1;
      continue;
    }
    if (token.startsWith('--offset=') || token.startsWith('--items-offset=')) {
      const raw = token.slice(token.indexOf('=') + 1);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new CliError('VALIDATION_ERROR', 'Flag --offset must be a non-negative integer.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      itemsOffset = parsed;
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
      'Usage: tsubasa job status <job-id> [--follow] [--limit <n>] [--offset <n>] [--status <status>|--failed]',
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
        queryString: qs || undefined,
      })
    : await ctx.transport.requestJson<JobDetailResponse>(
        `/api/jobs/${encodeURIComponent(jobId)}${qs ? `?${qs}` : ''}`
      );

  const j = detail.job;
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
    `Pool:        ${j.poolId ?? '-'}`,
    `Source Pool: ${j.sourcePoolId ?? '-'}`,
    `Account:     ${formatAccount(j.accountId, ctx.flags.showEmails)}`,
    `Items:       ${j.completedItems}/${j.totalItems} completed, ${j.skippedItems} skipped, ${j.failedItems} failed`,
    `Bytes:       ${formatBytes(j.transferredBytes)} / ${formatBytes(j.totalBytes)}`,
    `Shares Open: ${detail.activeShareCount}`,
    `Created:     ${formatTimestamp(j.createdAt)}`,
    `Updated:     ${formatTimestamp(j.updatedAt)}`,
    `Completed:   ${formatTimestamp(j.completedAt)}`,
  ];
  if (j.pauseReason) {
    lines.push(`Pause:       ${j.pauseReason}`);
  }
  if (j.lastError) {
    lines.push(
      `Last Error:  ${ctx.flags.showEmails ? j.lastError : scrubEmailsInString(j.lastError)}`
    );
  }
  if (redactedTargets.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(redactedTargets, ctx.flags.showEmails));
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

  const redactStringField = (value: unknown): unknown =>
    typeof value === 'string' && value.length > 0 && !ctx.flags.showEmails
      ? maskEmail(value)
      : value;

  const redactedMetadata = j.metadata
    ? {
        ...j.metadata,
        ...(j.metadata.accountId !== undefined
          ? { accountId: redactStringField(j.metadata.accountId) }
          : {}),
        ...(j.metadata.sourceAccountId !== undefined
          ? {
              sourceAccountRef:
                typeof j.metadata.sourceAccountId === 'string'
                  ? toAccountRef(j.metadata.sourceAccountId)
                  : null,
              sourceAccountId: redactStringField(j.metadata.sourceAccountId),
            }
          : {}),
        ...(j.metadata.targetAccountId !== undefined
          ? {
              targetAccountRef:
                typeof j.metadata.targetAccountId === 'string'
                  ? toAccountRef(j.metadata.targetAccountId)
                  : null,
              targetAccountId: redactStringField(j.metadata.targetAccountId),
            }
          : {}),
        ...(j.metadata.sourceEmail !== undefined
          ? { sourceEmail: redactStringField(j.metadata.sourceEmail) }
          : {}),
      }
    : null;

  const redactedItems = (detail.items ?? []).map((item) => ({
    ...item,
    ...(typeof item.sourceAccountId === 'string'
      ? {
          sourceAccountRef: toAccountRef(item.sourceAccountId),
          sourceAccountId: redactStringField(item.sourceAccountId),
        }
      : {}),
    ...(typeof item.targetAccountId === 'string'
      ? {
          targetAccountRef: toAccountRef(item.targetAccountId),
          targetAccountId: redactStringField(item.targetAccountId),
        }
      : {}),
  }));

  emitSuccess(
    ctx,
    {
      ...detail,
      items: redactedItems,
      itemsPagination: pagination,
      targetAccountSummary: redactedTargets,
      failedItems: redactedFailed,
      failedItemsTotal: failedTotal,
      job: {
        ...j,
        accountRef: j.accountId ? toAccountRef(j.accountId) : null,
        metadata: redactedMetadata,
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

  if (detail.job.kind === 'upload' && typeof detail.job.metadata?.localPath === 'string') {
    const resumed = await resumeLocalUploadJob(ctx, jobId);
    emitSuccess(ctx, resumed, `Resumed upload job ${jobId}: status=${String(resumed.status)}`);
    return;
  }

  const waitInPlace = ctx.transport.mode === 'local';
  if (waitInPlace) {
    emitLocalRunNotice(ctx, `${detail.job.kind} job resume`);
  }

  const res = await ctx.transport.requestJson<Record<string, unknown>>(
    `/api/jobs/${encodeURIComponent(jobId)}/resume`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wait: waitInPlace }),
    }
  );

  if (!wait) {
    const sanitizedRes: Record<string, unknown> = {
      ...res,
      ...(typeof res.sourceAccountId === 'string'
        ? {
            accountRef: toAccountRef(res.sourceAccountId),
            sourceAccountId: ctx.flags.showEmails ? res.sourceAccountId : maskEmail(res.sourceAccountId),
          }
        : {}),
    };
    emitSuccess(
      ctx,
      sanitizedRes,
      `Job ${jobId} resume: status=${String(res.status ?? 'ok')}${res.queued ? ' (queued)' : ''}`
    );
    return;
  }

  const finalDetail = !waitInPlace
    ? await pollJobUntilTerminal(ctx, jobId, {
        eventName: 'job_resume_progress',
        labelPrefix: `resume:${detail.job.kind}`,
      })
    : await ctx.transport.requestJson<JobDetailResponse>(
        `/api/jobs/${encodeURIComponent(jobId)}`
      );

  const fj = finalDetail.job;
  assertJobSucceeded(ctx, {
    jobId: fj.id,
    kind: fj.kind,
    status: fj.status,
    totalItems: fj.totalItems,
    completedItems: fj.completedItems,
    failedItemsCount: fj.failedItems,
    skippedItems: fj.skippedItems,
    totalBytes: fj.totalBytes,
    transferredBytes: fj.transferredBytes,
    pauseReason: fj.pauseReason,
    lastError: fj.lastError,
    targetAccountSummary: finalDetail.targetAccountSummary,
    failedItems: finalDetail.failedItems,
    failedItemsTotal: finalDetail.failedItemsTotal ?? fj.failedItems,
  });

  const redactedTargets = redactTargetAccountSummary(
    finalDetail.targetAccountSummary,
    ctx.flags.showEmails
  );
  const lines = [
    `Job ${fj.id} (${fj.kind}) resumed and finished: status=${fj.status}, ${fj.completedItems}/${fj.totalItems} completed, ${formatBytes(fj.transferredBytes)}.`,
  ];
  if (redactedTargets.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(redactedTargets, ctx.flags.showEmails));
  }

  emitSuccess(
    ctx,
    {
      jobId: fj.id,
      kind: fj.kind,
      status: fj.status,
      totalItems: fj.totalItems,
      completedItems: fj.completedItems,
      failedItems: fj.failedItems,
      skippedItems: fj.skippedItems,
      totalBytes: fj.totalBytes,
      transferredBytes: fj.transferredBytes,
      queued: false,
      targetAccountSummary: redactedTargets,
    },
    lines.join('\n')
  );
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
  emitSuccess(ctx, res, `Cancelled job ${jobId}.`);
}

export async function handleJob(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa job <list|status|resume|cancel>', {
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
    case 'cancel':
      return handleJobCancel(ctx, rest);
    default:
      throw new CliError(
        'USAGE_ERROR',
        `Unknown job subcommand '${subcommand}'. Expected list, status, resume, or cancel.`,
        { exitCode: EXIT_CODES.USAGE }
      );
  }
}
