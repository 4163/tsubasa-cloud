import type { CliContext } from '../context.js';
import { CliError, EXIT_CODES, mapErrorCodeToExitCode, type ExitCode } from './errors.js';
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
  errorCode?: string | null;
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
  errorCode?: string | null;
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
  entries: readonly RedactedTargetAccountSummaryEntry[]
): string {
  if (entries.length === 0) return '';
  return renderTable(
    entries.map((entry) => ({ ...entry })),
    [
      { key: 'accountRef', header: 'TARGET REF', format: (r) => r.accountRef ?? '-' },
      {
        key: 'accountId',
        header: 'TARGET ACCOUNT',
        format: (r) => r.accountId ?? '-',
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

function emitLocalRunNotice(ctx: CliContext, label: string): void {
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripPathsFromErrorText(
  text: string,
  knownPaths: readonly string[]
): string {
  let cleaned = text;
  for (const candidate of knownPaths) {
    if (candidate.length === 0) continue;
    cleaned = cleaned.replace(new RegExp(escapeRegExp(candidate), 'gi'), ' ');
  }
  cleaned = cleaned.replace(/(^|[\s'"(])(?:[A-Za-z]:)?(?:\/|\\)[^\s'",;:()]+/g, '$1 ');
  return cleaned;
}

const STRUCTURED_CODE_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  code: string;
  exitCode: ExitCode;
}> = [
  { pattern: /\bPATH_TOO_LONG\b/, code: 'PATH_TOO_LONG', exitCode: EXIT_CODES.USAGE },
  {
    pattern: /\b(?:TRANSFER_QUOTA_EXCEEDED|DAILY_TRANSFER_CAP)\b/,
    code: 'TRANSFER_QUOTA_EXCEEDED',
    exitCode: EXIT_CODES.QUOTA,
  },
  {
    pattern: /\b(?:QUOTA_EXCEEDED|INSUFFICIENT_STORAGE|EXCEEDS_CEILING|STORAGE_QUOTA_EXCEEDED)\b/,
    code: 'QUOTA_EXCEEDED',
    exitCode: EXIT_CODES.QUOTA,
  },
  {
    pattern: /\b(?:MOVE_CONFLICT|ITEM_EXISTS|LOCAL_FILE_CHANGED|EVACUATION_IN_PROGRESS|CONFLICT)\b/,
    code: 'CONFLICT',
    exitCode: EXIT_CODES.CONFLICT,
  },
  {
    pattern: /\b(?:AUTH_ERROR|UPSTREAM_ERROR|UNAUTHORIZED|INVALID_GRANT|RATE_LIMIT_EXCEEDED|USER_RATE_LIMIT_EXCEEDED)\b/,
    code: 'UPSTREAM_ERROR',
    exitCode: EXIT_CODES.AUTH_UPSTREAM,
  },
];

export function classifyJobFailure(input: TerminalJobCheckInput): { code: string; exitCode: ExitCode } {
  if (input.status === 'paused') {
    if (input.pauseReason === 'DAILY_TRANSFER_CAP') {
      return { code: 'TRANSFER_QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA };
    }
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (input.status === 'cancelled') {
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  const explicitCode =
    input.errorCode?.trim() ||
    (input.failedItems ?? []).find((f) => typeof f.errorCode === 'string' && f.errorCode.trim().length > 0)
      ?.errorCode?.trim();
  if (explicitCode) {
    const normalized = explicitCode.toUpperCase();
    return { code: normalized, exitCode: mapErrorCodeToExitCode(normalized) };
  }

  const knownPaths: string[] = [];
  for (const item of input.failedItems ?? []) {
    if (item.virtualPath) knownPaths.push(item.virtualPath);
    if (item.fileName) knownPaths.push(item.fileName);
  }
  knownPaths.sort((a, b) => b.length - a.length);

  const rawJoined = [
    input.lastError ?? '',
    ...(input.failedItems ?? []).map((f) => f.lastError ?? ''),
  ].join(' ');
  const sanitized = stripPathsFromErrorText(rawJoined, knownPaths);

  for (const rule of STRUCTURED_CODE_PATTERNS) {
    if (rule.pattern.test(sanitized)) {
      return { code: rule.code, exitCode: rule.exitCode };
    }
  }

  const errText = sanitized.toLowerCase();

  if (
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
    errText.includes('daily transfer') ||
    errText.includes('storage quota') ||
    errText.includes('quota exceeded') ||
    errText.includes('storagequotaexceeded')
  ) {
    return { code: 'QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA };
  }

  if (/\bconflict\b/.test(errText) || errText.includes('already exists')) {
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (
    errText.includes('google drive api') ||
    errText.includes('google api') ||
    errText.includes('googleapis') ||
    errText.includes('drive api') ||
    errText.includes('oauth') ||
    errText.includes('invalid_grant') ||
    errText.includes('unauthorized') ||
    errText.includes('rate limit') ||
    errText.includes('ratelimitexceeded') ||
    errText.includes('userratelimitexceeded') ||
    /\bhttp\s+(?:401|403|502|503|504)\b/.test(errText)
  ) {
    return { code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM };
  }

  return { code: 'RUNTIME_ERROR', exitCode: EXIT_CODES.RUNTIME };
}

function assertJobSucceeded(ctx: CliContext, input: TerminalJobCheckInput): void {
  const hasFailure = input.status !== 'completed' || input.failedItemsCount > 0;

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
        `\nTarget Accounts:\n${renderTargetAccountSummaryTable(redactedTargets)}\n`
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
      `${jobLabel} paused${input.pauseReason ? ` (${input.pauseReason})` : ''}: ${input.completedItems}/${input.totalItems} completed.`;
  } else if (input.status === 'cancelled') {
    message = `${jobLabel} was cancelled (${input.completedItems}/${input.totalItems} completed).`;
  } else {
    message = `${jobLabel} finished with status '${input.status}' (${input.completedItems}/${input.totalItems} completed, ${input.failedItemsCount} failed)${safeLastError ? `: ${safeLastError}` : ''}`;
  }

  let hint: string | null = null;
  if (input.jobId) {
    if (input.status === 'paused') {
      if (input.pauseReason === 'DAILY_TRANSFER_CAP') {
        hint = `Run 'tsubasa job resume ${input.jobId}' after the 24h transfer window resets.`;
      } else if (input.pauseReason === 'SESSION_EXPIRED') {
        hint = `Run 'tsubasa job resume ${input.jobId}' to restart the expired Drive session.`;
      } else {
        hint = `Run 'tsubasa job resume ${input.jobId}' to continue.`;
      }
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

export interface InlineJobResultLike {
  status: string;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems?: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason?: string | null;
  lastError?: string | null;
  errorCode?: string | null;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItemDetails?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

export interface InlineJobFallback {
  status: string;
  totalItems: number;
  completedItems: number;
  failedItemsCount: number;
  skippedItems?: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason?: string | null;
  lastError?: string | null;
  errorCode?: string | null;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItems?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

export function buildInlineJobFallback(res: InlineJobResultLike): InlineJobFallback {
  return {
    status: res.status,
    totalItems: res.totalItems,
    completedItems: res.completedItems,
    failedItemsCount: res.failedItems,
    skippedItems: res.skippedItems,
    totalBytes: res.totalBytes,
    transferredBytes: res.transferredBytes,
    pauseReason: res.pauseReason ?? null,
    lastError: res.lastError ?? null,
    errorCode: res.errorCode,
    targetAccountSummary: res.targetAccountSummary,
    failedItems: res.failedItemDetails,
    failedItemsTotal: res.failedItemsTotal ?? res.failedItems,
  };
}

export interface ResolvedJobOutcome {
  jobId: string | null;
  kind: string;
  status: string;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason: string | null;
  lastError: string | null;
  detail: JobDetailResponse | null;
  targetAccountSummary: RedactedTargetAccountSummaryEntry[];
}

export interface RunAndWaitJobOptions<TStart> {
  localNoticeLabel?: string;
  wait: boolean;
  start: (waitInPlace: boolean) => Promise<TStart>;
  getJobId: (startResult: TStart) => string | null;
  kind: string | ((startResult: TStart, detail: JobDetailResponse | null) => string);
  eventName: string;
  labelPrefix: string | ((startResult: TStart) => string);
  pollIntervalMs?: number;
  queryString?: string;
  getInlineFallback?: (startResult: TStart) => InlineJobFallback;
  isDetached?: (startResult: TStart) => boolean;
  extraDetails?:
    | Record<string, unknown>
    | ((startResult: TStart, detail: JobDetailResponse | null) => Record<string, unknown>);
}

export type RunAndWaitJobResult<TStart> =
  | { detached: true; startResult: TStart }
  | { detached: false; startResult: TStart; outcome: ResolvedJobOutcome };

export async function runAndWaitJob<TStart>(
  ctx: CliContext,
  options: RunAndWaitJobOptions<TStart>
): Promise<RunAndWaitJobResult<TStart>> {
  const waitInPlace = ctx.transport.mode === 'local';
  if (waitInPlace && options.localNoticeLabel) {
    emitLocalRunNotice(ctx, options.localNoticeLabel);
  }

  const startResult = await options.start(waitInPlace);
  const detached = options.isDetached ? options.isDetached(startResult) : !options.wait;
  if (detached) {
    return { detached: true, startResult };
  }

  const jobId = options.getJobId(startResult);
  let detail: JobDetailResponse | null = null;
  let status = 'failed';
  let totalItems = 0;
  let completedItems = 0;
  let failedItemsCount = 0;
  let skippedItems = 0;
  let totalBytes = 0;
  let transferredBytes = 0;
  let pauseReason: string | null = null;
  let lastError: string | null = null;
  let errorCode: string | null | undefined;
  let targetAccountSummary: TargetAccountSummaryEntry[] | undefined;
  let failedItems: FailedJobItemEntry[] | undefined;
  let failedItemsTotal = 0;

  if (!waitInPlace && jobId) {
    const labelPrefix =
      typeof options.labelPrefix === 'function'
        ? options.labelPrefix(startResult)
        : options.labelPrefix;
    detail = await pollJobUntilTerminal(ctx, jobId, {
      eventName: options.eventName,
      labelPrefix,
      pollIntervalMs: options.pollIntervalMs,
      queryString: options.queryString,
    });
    status = detail.job.status;
    totalItems = detail.job.totalItems;
    completedItems = detail.job.completedItems;
    failedItemsCount = detail.job.failedItems;
    skippedItems = detail.job.skippedItems;
    totalBytes = detail.job.totalBytes;
    transferredBytes = detail.job.transferredBytes;
    pauseReason = detail.job.pauseReason;
    lastError = detail.job.lastError;
    targetAccountSummary = detail.targetAccountSummary;
    failedItems = detail.failedItems;
    failedItemsTotal = detail.failedItemsTotal ?? detail.job.failedItems;
  } else if (options.getInlineFallback) {
    const fallback = options.getInlineFallback(startResult);
    status = fallback.status;
    totalItems = fallback.totalItems;
    completedItems = fallback.completedItems;
    failedItemsCount = fallback.failedItemsCount;
    skippedItems = fallback.skippedItems ?? 0;
    totalBytes = fallback.totalBytes;
    transferredBytes = fallback.transferredBytes;
    pauseReason = fallback.pauseReason ?? null;
    lastError = fallback.lastError ?? null;
    errorCode = fallback.errorCode;
    targetAccountSummary = fallback.targetAccountSummary;
    failedItems = fallback.failedItems;
    failedItemsTotal = fallback.failedItemsTotal ?? failedItemsCount;

    if (
      jobId &&
      (status !== 'completed' || failedItemsCount > 0) &&
      (!failedItems || failedItems.length === 0)
    ) {
      const qs = options.queryString ? `?${options.queryString}` : '';
      detail = await ctx.transport.requestJson<JobDetailResponse>(
        `/api/jobs/${encodeURIComponent(jobId)}${qs}`
      );
      pauseReason = pauseReason ?? detail.job.pauseReason;
      lastError = lastError ?? detail.job.lastError;
      targetAccountSummary = targetAccountSummary ?? detail.targetAccountSummary;
      failedItems = detail.failedItems;
      failedItemsTotal = detail.failedItemsTotal ?? failedItemsCount;
    }
  } else if (jobId) {
    const qs = options.queryString ? `?${options.queryString}` : '';
    detail = await ctx.transport.requestJson<JobDetailResponse>(
      `/api/jobs/${encodeURIComponent(jobId)}${qs}`
    );
    status = detail.job.status;
    totalItems = detail.job.totalItems;
    completedItems = detail.job.completedItems;
    failedItemsCount = detail.job.failedItems;
    skippedItems = detail.job.skippedItems;
    totalBytes = detail.job.totalBytes;
    transferredBytes = detail.job.transferredBytes;
    pauseReason = detail.job.pauseReason;
    lastError = detail.job.lastError;
    targetAccountSummary = detail.targetAccountSummary;
    failedItems = detail.failedItems;
    failedItemsTotal = detail.failedItemsTotal ?? detail.job.failedItems;
  }

  const kind =
    typeof options.kind === 'function' ? options.kind(startResult, detail) : options.kind;
  const extraDetails =
    typeof options.extraDetails === 'function'
      ? options.extraDetails(startResult, detail)
      : options.extraDetails;

  assertJobSucceeded(ctx, {
    jobId,
    kind,
    status,
    totalItems,
    completedItems,
    failedItemsCount,
    skippedItems,
    totalBytes,
    transferredBytes,
    pauseReason,
    lastError,
    errorCode,
    targetAccountSummary,
    failedItems,
    failedItemsTotal,
    extraDetails,
  });

  const safeLastError =
    lastError && !ctx.flags.showEmails ? scrubEmailsInString(lastError) : lastError;

  return {
    detached: false,
    startResult,
    outcome: {
      jobId,
      kind,
      status,
      totalItems,
      completedItems,
      failedItems: failedItemsCount,
      skippedItems,
      totalBytes,
      transferredBytes,
      pauseReason,
      lastError: safeLastError,
      detail,
      targetAccountSummary: redactTargetAccountSummary(targetAccountSummary, ctx.flags.showEmails),
    },
  };
}
