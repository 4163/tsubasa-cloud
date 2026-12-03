import type { CliContext } from '../context.js';
import { CliError, EXIT_CODES, type ExitCode } from './errors.js';
import {
  formatBytes,
  formatStderrEvent,
  renderProgressBar,
  renderTable,
} from './format.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from './redact.js';

export interface TargetAccountSummaryEntry {
  accountId: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  pendingItems: number;
  totalBytes: number;
  transferredBytes: number;
}

export interface RedactedTargetAccountSummaryEntry extends TargetAccountSummaryEntry {
  accountRef: string | null;
}

export interface FailedJobItemEntry {
  id: string;
  virtualPath: string;
  fileName: string;
  sourceAccountId: string | null;
  targetAccountId: string | null;
  sizeBytes: number;
  lastError: string | null;
}

export interface RedactedFailedJobItemEntry extends FailedJobItemEntry {
  sourceAccountRef: string | null;
  targetAccountRef: string | null;
}

export interface ItemsPagination {
  limit: number;
  offset: number;
  total: number;
  returned: number;
  truncated: boolean;
}

export interface JobRecord {
  id: string;
  kind: string;
  status: string;
  source?: 'persisted' | 'memory';
  poolId: number | null;
  sourcePoolId?: number | null;
  accountId?: string | null;
  conflictPolicy?: string | null;
  mode?: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason: string | null;
  lastError: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface JobDetailResponse {
  job: JobRecord;
  itemSummary: Record<string, number>;
  activeShareCount: number;
  items: Array<Record<string, unknown>>;
  itemsPagination?: ItemsPagination;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItems?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

export interface TerminalJobCheckInput {
  jobId: string | null;
  kind: string;
  status: string;
  totalItems: number;
  completedItems: number;
  failedItemsCount: number;
  skippedItems?: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason?: string | null;
  lastError?: string | null;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItems?: FailedJobItemEntry[];
  failedItemsTotal?: number;
  extraDetails?: Record<string, unknown>;
}

const ACTIVE_JOB_STATUSES = new Set(['pending', 'queued', 'running']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactAccountId(accountId: string | null | undefined, showEmails: boolean): string | null {
  if (!accountId) return null;
  return showEmails ? accountId : maskEmail(accountId);
}

export function redactTargetAccountSummary(
  entries: readonly TargetAccountSummaryEntry[] | undefined,
  showEmails: boolean
): RedactedTargetAccountSummaryEntry[] {
  return (entries ?? []).map((entry) => ({
    ...entry,
    accountRef: entry.accountId ? toAccountRef(entry.accountId) : null,
    accountId: redactAccountId(entry.accountId, showEmails),
  }));
}

export function redactFailedItems(
  entries: readonly FailedJobItemEntry[] | undefined,
  showEmails: boolean
): RedactedFailedJobItemEntry[] {
  return (entries ?? []).map((entry) => ({
    ...entry,
    sourceAccountRef: entry.sourceAccountId ? toAccountRef(entry.sourceAccountId) : null,
    sourceAccountId: redactAccountId(entry.sourceAccountId, showEmails),
    targetAccountRef: entry.targetAccountId ? toAccountRef(entry.targetAccountId) : null,
    targetAccountId: redactAccountId(entry.targetAccountId, showEmails),
    lastError:
      entry.lastError && !showEmails ? scrubEmailsInString(entry.lastError) : entry.lastError,
  }));
}

export function renderTargetAccountSummaryTable(
  entries: readonly RedactedTargetAccountSummaryEntry[],
  showEmails: boolean
): string {
  if (entries.length === 0) return '';
  return renderTable(
    entries.map((entry) => ({ ...entry })),
    [
      { key: 'accountRef', header: 'TARGET REF', format: (r) => r.accountRef ?? '-' },
      {
        key: 'accountId',
        header: 'TARGET ACCOUNT',
        format: (r) => (r.accountId ? (showEmails ? r.accountId : r.accountId) : '-'),
      },
      {
        key: 'completedItems',
        header: 'ITEMS',
        align: 'right',
        format: (r) => `${r.completedItems}/${r.totalItems}`,
      },
      { key: 'failedItems', header: 'FAILED', align: 'right' },
      { key: 'skippedItems', header: 'SKIPPED', align: 'right' },
      {
        key: 'transferredBytes',
        header: 'TRANSFERRED',
        align: 'right',
        format: (r) => `${formatBytes(r.transferredBytes)} / ${formatBytes(r.totalBytes)}`,
      },
    ]
  );
}

export function renderFailedItemsTable(
  entries: readonly RedactedFailedJobItemEntry[],
  totalFailed: number
): string {
  if (entries.length === 0) return '';
  const table = renderTable(
    entries.map((entry) => ({ ...entry })),
    [
      { key: 'virtualPath', header: 'PATH' },
      { key: 'sizeBytes', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.sizeBytes) },
      { key: 'sourceAccountRef', header: 'FROM', format: (r) => r.sourceAccountRef ?? '-' },
      { key: 'targetAccountRef', header: 'TO', format: (r) => r.targetAccountRef ?? '-' },
      { key: 'lastError', header: 'ERROR', format: (r) => r.lastError ?? '-' },
    ]
  );
  if (totalFailed > entries.length) {
    return `${table}\nShowing ${entries.length} of ${totalFailed} failed item(s).`;
  }
  return table;
}

export function emitLocalRunNotice(ctx: CliContext, label: string): void {
  if (ctx.transport.mode !== 'local' || ctx.flags.quiet || ctx.flags.json) {
    return;
  }
  ctx.stderr.write(`Running ${label} locally...\n`);
}

export async function pollJobUntilTerminal(
  ctx: CliContext,
  jobId: string,
  options?: {
    eventName?: string;
    labelPrefix?: string;
    pollIntervalMs?: number;
    queryString?: string;
  }
): Promise<JobDetailResponse> {
  const eventName = options?.eventName ?? 'job_progress';
  const pollIntervalMs = options?.pollIntervalMs ?? 1000;
  const qs = options?.queryString ? `?${options.queryString}` : '';
  const url = `/api/jobs/${encodeURIComponent(jobId)}${qs}`;

  let detail = await ctx.transport.requestJson<JobDetailResponse>(url);
  let lastNonTtyKey = '';
  let lastNonTtyEmitAt = 0;

  while (ACTIVE_JOB_STATUSES.has(detail.job.status)) {
    if (!ctx.flags.quiet) {
      const j = detail.job;
      if (ctx.flags.json) {
        ctx.stderr.write(
          formatStderrEvent({
            event: eventName,
            jobId: j.id,
            kind: j.kind,
            status: j.status,
            completedItems: j.completedItems,
            totalItems: j.totalItems,
            failedItems: j.failedItems,
            skippedItems: j.skippedItems,
            transferredBytes: j.transferredBytes,
            totalBytes: j.totalBytes,
          })
        );
      } else if (ctx.stderr.isTTY) {
        const prefix = options?.labelPrefix ?? j.kind;
        ctx.stderr.write(
          `\r${renderProgressBar({
            current: j.transferredBytes,
            total: j.totalBytes,
            label: `${prefix}:${j.completedItems}/${j.totalItems}`,
          })}`
        );
      } else {
        const processed = j.completedItems + j.failedItems + j.skippedItems;
        const progressKey = `${j.status}:${processed}/${j.totalItems}:${j.transferredBytes}`;
        const now = Date.now();
        if (progressKey !== lastNonTtyKey || now - lastNonTtyEmitAt >= 5000) {
          lastNonTtyKey = progressKey;
          lastNonTtyEmitAt = now;
          const prefix = options?.labelPrefix ?? j.kind;
          ctx.stderr.write(
            `[${prefix}] ${j.status}: ${j.completedItems}/${j.totalItems} completed, ${j.failedItems} failed (${formatBytes(j.transferredBytes)} / ${formatBytes(j.totalBytes)})\n`
          );
        }
      }
    }

    await sleep(pollIntervalMs);
    detail = await ctx.transport.requestJson<JobDetailResponse>(url);
  }

  if (!ctx.flags.quiet && !ctx.flags.json && ctx.stderr.isTTY) {
    ctx.stderr.write('\n');
  }

  return detail;
}

function classifyJobFailure(input: TerminalJobCheckInput): { code: string; exitCode: ExitCode } {
  const errText = `${input.lastError ?? ''} ${(input.failedItems ?? []).map((f) => f.lastError ?? '').join(' ')}`.toLowerCase();

  if (input.status === 'paused') {
    if (input.pauseReason === 'DAILY_TRANSFER_CAP') {
      return { code: 'TRANSFER_QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA };
    }
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (input.status === 'cancelled') {
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (
    errText.includes('path_too_long') ||
    errText.includes('124 bytes') ||
    errText.includes('appproperties') ||
    errText.includes('exceeds 104')
  ) {
    return { code: 'PATH_TOO_LONG', exitCode: EXIT_CODES.USAGE };
  }

  if (
    errText.includes('insufficient storage') ||
    errText.includes('exceeds ceiling') ||
    errText.includes('headroom') ||
    errText.includes('daily upload') ||
    errText.includes('quota')
  ) {
    return { code: 'QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA };
  }

  if (errText.includes('conflict') || errText.includes('already exists')) {
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (
    errText.includes('google') ||
    errText.includes('drive') ||
    errText.includes('oauth') ||
    errText.includes('unauthorized') ||
    errText.includes('rate limit')
  ) {
    return { code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM };
  }

  return { code: 'RUNTIME_ERROR', exitCode: EXIT_CODES.RUNTIME };
}

export function assertJobSucceeded(ctx: CliContext, input: TerminalJobCheckInput): void {
  const hasFailure =
    input.status === 'failed' ||
    input.status === 'cancelled' ||
    input.status === 'paused' ||
    input.failedItemsCount > 0;

  if (!hasFailure) {
    return;
  }

  const safeLastError =
    input.lastError && !ctx.flags.showEmails
      ? scrubEmailsInString(input.lastError)
      : input.lastError ?? null;
  const redactedTargets = redactTargetAccountSummary(
    input.targetAccountSummary,
    ctx.flags.showEmails
  );
  const redactedFailures = redactFailedItems(input.failedItems, ctx.flags.showEmails);
  const failedTotal = input.failedItemsTotal ?? input.failedItemsCount;

  if (!ctx.flags.json && !ctx.flags.quiet) {
    if (redactedTargets.length > 0) {
      ctx.stderr.write(
        `\nTarget Accounts:\n${renderTargetAccountSummaryTable(redactedTargets, ctx.flags.showEmails)}\n`
      );
    }
    if (redactedFailures.length > 0) {
      ctx.stderr.write(
        `\nFailed Items (${failedTotal}):\n${renderFailedItemsTable(redactedFailures, failedTotal)}\n`
      );
    }
  }

  const { code, exitCode } = classifyJobFailure(input);
  const jobLabel = input.jobId ? `${input.kind} job ${input.jobId}` : `${input.kind} job`;

  let message: string;
  if (input.status === 'paused') {
    message =
      safeLastError ??
      `${jobLabel} paused (${input.pauseReason ?? 'DAILY_TRANSFER_CAP'}): ${input.completedItems}/${input.totalItems} completed.`;
  } else if (input.status === 'cancelled') {
    message = `${jobLabel} was cancelled (${input.completedItems}/${input.totalItems} completed).`;
  } else {
    message = `${jobLabel} finished with status '${input.status}' (${input.completedItems}/${input.totalItems} completed, ${input.failedItemsCount} failed)${safeLastError ? `: ${safeLastError}` : ''}`;
  }

  let hint: string | null = null;
  if (input.jobId) {
    if (input.status === 'paused') {
      hint = `Run 'tsubasa job resume ${input.jobId}' after the 24h transfer window resets.`;
    } else if (input.status !== 'cancelled') {
      hint = `Run 'tsubasa job status ${input.jobId} --failed' to inspect failures or 'tsubasa job resume ${input.jobId}' to retry failed items.`;
    }
  }

  throw new CliError(code, message, {
    exitCode,
    details: {
      jobId: input.jobId,
      kind: input.kind,
      status: input.status,
      totalItems: input.totalItems,
      completedItems: input.completedItems,
      failedItemsCount: input.failedItemsCount,
      skippedItems: input.skippedItems ?? 0,
      totalBytes: input.totalBytes,
      transferredBytes: input.transferredBytes,
      pauseReason: input.pauseReason ?? null,
      lastError: safeLastError,
      targetAccountSummary: redactedTargets,
      failedItems: redactedFailures,
      failedItemsTotal: failedTotal,
      ...(input.extraDetails ?? {}),
    },
    hint,
  });
}
