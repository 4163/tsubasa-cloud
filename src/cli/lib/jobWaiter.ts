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
  phase?: string | null;
  errorCode?: string | null;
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
  itemSummary?: Record<string, number>;
  activeShareCount: number;
  items?: Array<Record<string, unknown>>;
  itemsPagination?: ItemsPagination;
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItems?: FailedJobItemEntry[];
  failedItemsTotal?: number;
}

export interface TerminalJobCheckInput {
  jobId: string | null;
  kind: string;
  status: string;
  phase?: string | null;
  totalItems: number;
  completedItems: number;
  failedItemsCount: number;
  skippedItems?: number;
  totalBytes: number;
  transferredBytes: number;
  pauseReason?: string | null;
  lastError?: string | null;
  errorCode?: string | null;
  retryAfterMs?: number | null;
  activeShareCount?: number;
  warnings?: string[];
  targetAccountSummary?: TargetAccountSummaryEntry[];
  failedItems?: FailedJobItemEntry[];
  failedItemsTotal?: number;
  extraDetails?: Record<string, unknown>;
}

const ACTIVE_JOB_STATUSES = new Set(['pending', 'queued', 'running']);

const RATE_LIMIT_ERROR_CODES = new Set([
  'DRIVE_RATE_LIMITED',
  'SHARE_RATE_LIMITED',
  'SHARING_RATE_LIMIT_EXCEEDED',
  'SOURCE_QUOTA_EXCEEDED',
]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isTransientPollError(err: unknown): boolean {
  if (err instanceof CliError) {
    return (
      err.code === 'SERVER_UNREACHABLE' ||
      err.code === 'UPSTREAM_ERROR' ||
      err.code === 'SERVER_SHUTTING_DOWN'
    );
  }
  if (err instanceof Error) {
    return err.name === 'TypeError' || err.name === 'TimeoutError';
  }
  return false;
}

function extractStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function extractNumericRecord(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

function extractMetadataErrorCode(job: JobRecord): string | null {
  if (typeof job.errorCode === 'string' && job.errorCode.trim().length > 0) {
    return job.errorCode.trim();
  }
  const metaCode = job.metadata?.errorCode;
  return typeof metaCode === 'string' && metaCode.trim().length > 0 ? metaCode.trim() : null;
}

function extractMetadataPhase(job: JobRecord): string | null {
  if (typeof job.phase === 'string' && job.phase.trim().length > 0) {
    return job.phase.trim();
  }
  const metaPhase = job.metadata?.phase;
  return typeof metaPhase === 'string' && metaPhase.trim().length > 0 ? metaPhase.trim() : null;
}

function extractMetadataRetryAfterMs(job: JobRecord | null | undefined): number | null {
  const val = job?.metadata?.retryAfterMs;
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

interface PauseResponseShape {
  jobId?: string;
  status?: string;
  phase?: string | null;
  errorCode?: string | null;
  pauseReason?: string | null;
  activeShareCount?: number;
  warnings?: string[];
  lastError?: string | null;
}

const DEFAULT_POLL_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 15_000, 15_000] as const;

async function handleJobInterrupt(
  ctx: CliContext,
  jobId: string,
  pauseOnInterrupt: boolean
): Promise<never> {
  if (ctx.transport.mode === 'local' && pauseOnInterrupt) {
    let pauseStatus = 'paused';
    let pauseReason: string | null = null;
    let activeShareCount = 0;
    let warnings: string[] = [];
    try {
      const paused = await ctx.transport.requestJson<PauseResponseShape>(
        `/api/jobs/${encodeURIComponent(jobId)}/pause`,
        { method: 'POST' }
      );
      pauseStatus = paused.status ?? 'paused';
      pauseReason = paused.pauseReason ?? null;
      activeShareCount = typeof paused.activeShareCount === 'number' ? paused.activeShareCount : 0;
      warnings = extractStringArray(paused.warnings);
    } catch {
      await ctx.transport.quiesceJobs?.().catch(() => {});
    }
    const shareNote = activeShareCount > 0 ? `, activeShareCount=${activeShareCount}` : '';
    throw new CliError(
      'INTERRUPTED',
      `Paused local job ${jobId} (status=${pauseStatus}${shareNote}).`,
      {
        exitCode: EXIT_CODES.RUNTIME,
        details: {
          jobId,
          paused: true,
          status: pauseStatus,
          pauseReason,
          activeShareCount,
          warnings,
        },
        hint: `Run 'tsubasa job resume ${jobId}' to continue.`,
      }
    );
  }

  const serverStillRunning = ctx.transport.mode === 'http';
  throw new CliError(
    'INTERRUPTED',
    serverStillRunning
      ? `Stopped waiting for job ${jobId}; the job is still running on the server.`
      : `Stopped following job ${jobId} without modifying job state.`,
    {
      exitCode: EXIT_CODES.RUNTIME,
      details: {
        jobId,
        serverStillRunning,
        paused: false,
      },
      hint: `Check with 'tsubasa job status ${jobId} --items-limit 0', pause with 'tsubasa job pause ${jobId}', or resume with 'tsubasa job resume ${jobId}'.`,
    }
  );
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

async function fetchJobWithRetry(
  ctx: CliContext,
  jobId: string,
  url: string,
  options: {
    retryLimit: number;
    retryBaseMs?: number;
    retryMaxMs: number;
    pauseOnInterrupt: boolean;
  }
): Promise<JobDetailResponse> {
  let attempt = 0;
  for (;;) {
    if (ctx.signal?.aborted) {
      await handleJobInterrupt(ctx, jobId, options.pauseOnInterrupt);
    }
    try {
      return await ctx.transport.requestJson<JobDetailResponse>(url, { signal: ctx.signal });
    } catch (err) {
      if (ctx.signal?.aborted) {
        await handleJobInterrupt(ctx, jobId, options.pauseOnInterrupt);
      }
      if (!isTransientPollError(err) || attempt >= options.retryLimit) {
        if (err instanceof CliError) {
          throw new CliError(
            err.code,
            `Failed to poll job ${jobId}: ${err.message}`,
            {
              exitCode: err.exitCode,
              details: { ...(typeof err.details === 'object' && err.details && !Array.isArray(err.details) ? err.details : {}), jobId },
              hint: err.hint ?? `Run 'tsubasa job status ${jobId} --items-limit 0' to inspect job progress.`,
              cause: err,
            }
          );
        }
        throw new CliError(
          'SERVER_UNREACHABLE',
          `Lost connection while polling job ${jobId}: ${err instanceof Error ? err.message : String(err)}`,
          {
            exitCode: EXIT_CODES.AUTH_UPSTREAM,
            details: { jobId },
            hint: `Run 'tsubasa job status ${jobId} --items-limit 0' to inspect job progress.`,
            cause: err,
          }
        );
      }
      attempt += 1;
      const delayMs = options.retryBaseMs !== undefined
        ? Math.min(options.retryMaxMs, options.retryBaseMs * (2 ** (attempt - 1)))
        : Math.min(
            options.retryMaxMs,
            DEFAULT_POLL_RETRY_DELAYS_MS[Math.min(attempt - 1, DEFAULT_POLL_RETRY_DELAYS_MS.length - 1)]
          );
      await sleep(delayMs, ctx.signal);
    }
  }
}

export async function pollJobUntilTerminal(
  ctx: CliContext,
  jobId: string,
  options?: {
    eventName?: string;
    labelPrefix?: string;
    pollIntervalMs?: number;
    queryString?: string;
    pauseOnInterrupt?: boolean;
    pollRetryLimit?: number;
    pollRetryBaseMs?: number;
    pollRetryMaxMs?: number;
  }
): Promise<JobDetailResponse> {
  const eventName = options?.eventName ?? 'job_progress';
  const requestedIntervalMs = options?.pollIntervalMs;
  const suppressProgress = requestedIntervalMs === 0;
  const pollDelayMs = requestedIntervalMs !== undefined && requestedIntervalMs > 0
    ? requestedIntervalMs
    : 1000;
  const pauseOnInterrupt = options?.pauseOnInterrupt === true;
  const retryOptions = {
    retryLimit: options?.pollRetryLimit ?? DEFAULT_POLL_RETRY_DELAYS_MS.length,
    retryBaseMs: options?.pollRetryBaseMs,
    retryMaxMs: options?.pollRetryMaxMs ?? 15_000,
    pauseOnInterrupt,
  };
  const encodedId = encodeURIComponent(jobId);
  const summaryUrl = `/api/jobs/${encodedId}?summary=1`;
  const finalQs = options?.queryString ? `?${options.queryString}` : '';
  const finalUrl = `/api/jobs/${encodedId}${finalQs}`;

  let detail = await fetchJobWithRetry(ctx, jobId, summaryUrl, retryOptions);
  let lastNonTtyKey = '';
  let lastNonTtyEmitAt = 0;

  while (ACTIVE_JOB_STATUSES.has(detail.job.status)) {
    if (ctx.signal?.aborted) {
      await handleJobInterrupt(ctx, jobId, pauseOnInterrupt);
    }
    if (!ctx.flags.quiet && !suppressProgress) {
      const j = detail.job;
      const phase = extractMetadataPhase(j);
      const activeShareCount = detail.activeShareCount ?? 0;
      if (ctx.flags.json) {
        ctx.stderr.write(
          formatStderrEvent({
            event: eventName,
            jobId: j.id,
            kind: j.kind,
            status: j.status,
            phase,
            completedItems: j.completedItems,
            totalItems: j.totalItems,
            failedItems: j.failedItems,
            skippedItems: j.skippedItems,
            transferredBytes: j.transferredBytes,
            totalBytes: j.totalBytes,
            activeShareCount,
          })
        );
      } else if (ctx.stderr.isTTY) {
        const prefix = options?.labelPrefix ?? j.kind;
        const phaseSuffix = phase ? ` ${phase}` : '';
        const sharesSuffix = activeShareCount > 0 ? ` sharesOpen=${activeShareCount}` : '';
        const label = `${prefix} ${j.id}:${j.completedItems}/${j.totalItems}${phaseSuffix}${sharesSuffix}`;
        ctx.stderr.write(
          `\r${renderProgressBar({
            current: j.transferredBytes,
            total: j.totalBytes,
            label,
          })}`
        );
      } else {
        const processed = j.completedItems + j.failedItems + j.skippedItems;
        const progressKey = `${j.status}:${phase ?? ''}:${processed}/${j.totalItems}:${j.transferredBytes}:${activeShareCount}`;
        const now = Date.now();
        if (progressKey !== lastNonTtyKey || now - lastNonTtyEmitAt >= 5000) {
          lastNonTtyKey = progressKey;
          lastNonTtyEmitAt = now;
          const prefix = options?.labelPrefix ?? j.kind;
          const statusLabel = phase ? `${j.status} (${phase})` : j.status;
          const sharesSuffix = activeShareCount > 0 ? ` sharesOpen=${activeShareCount}` : '';
          ctx.stderr.write(
            `[${prefix}] ${j.id} ${statusLabel}: ${j.completedItems}/${j.totalItems} completed, ${j.failedItems} failed (${formatBytes(j.transferredBytes)} / ${formatBytes(j.totalBytes)})${sharesSuffix}\n`
          );
        }
      }
    }

    await sleep(pollDelayMs, ctx.signal);
    if (ctx.signal?.aborted) {
      await handleJobInterrupt(ctx, jobId, pauseOnInterrupt);
    }
    detail = await fetchJobWithRetry(ctx, jobId, summaryUrl, retryOptions);
  }

  if (!ctx.flags.quiet && !suppressProgress && !ctx.flags.json && ctx.stderr.isTTY) {
    ctx.stderr.write('\n');
  }

  return fetchJobWithRetry(ctx, jobId, finalUrl, retryOptions);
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
  const explicitCode =
    input.errorCode?.trim() ||
    (input.failedItems ?? []).find((f) => typeof f.errorCode === 'string' && f.errorCode.trim().length > 0)
      ?.errorCode?.trim();
  const normalizedExplicit = explicitCode ? explicitCode.toUpperCase() : null;

  if (
    normalizedExplicit === 'SHARES_NOT_REVOKED' ||
    (input.status === 'completed' && (input.activeShareCount ?? 0) > 0)
  ) {
    return {
      code: 'SHARES_NOT_REVOKED',
      exitCode: mapErrorCodeToExitCode('SHARES_NOT_REVOKED'),
    };
  }

  if (normalizedExplicit) {
    return {
      code: normalizedExplicit,
      exitCode: mapErrorCodeToExitCode(normalizedExplicit),
    };
  }

  if (input.status === 'paused') {
    if (input.pauseReason === 'DAILY_TRANSFER_CAP') {
      return { code: 'TRANSFER_QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA };
    }
    if (input.pauseReason === 'TARGET_STORAGE_EXCEEDED' || input.pauseReason === 'INSUFFICIENT_STORAGE') {
      return { code: input.pauseReason, exitCode: EXIT_CODES.QUOTA };
    }
    if (input.pauseReason === 'SERVER_RESTART_RECOVERY') {
      return { code: 'SERVER_RESTART_RECOVERY', exitCode: EXIT_CODES.CONFLICT };
    }
    if (input.pauseReason === 'USER_PAUSED') {
      return { code: 'USER_PAUSED', exitCode: EXIT_CODES.CONFLICT };
    }
    if (input.pauseReason && RATE_LIMIT_ERROR_CODES.has(input.pauseReason.toUpperCase())) {
      const code = input.pauseReason.toUpperCase();
      return { code, exitCode: mapErrorCodeToExitCode(code) };
    }
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
  }

  if (input.status === 'cancelled') {
    return { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT };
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

function buildJobFailureHint(input: TerminalJobCheckInput, code: string): string | null {
  const jobId = input.jobId;
  if (code === 'STREAM_FALLBACK_REQUIRED') {
    return "Rerun the import with '--mode stream' (or start a new import job in stream mode).";
  }
  if (!jobId) {
    return null;
  }
  if (code === 'SHARES_NOT_REVOKED') {
    if (input.status === 'cancelled') {
      return 'Cancelled jobs cannot be resumed. Restart the server to trigger share recovery, or revoke remaining temporary Drive permissions directly.';
    }
    if (input.status === 'failed') {
      return `Run 'tsubasa job resume ${jobId}' to retry failed items and share cleanup.`;
    }
    if (input.status === 'paused') {
      return `Run 'tsubasa job resume ${jobId}' to resume pending items and retry share cleanup.`;
    }
    return `Run 'tsubasa job resume ${jobId}' to retry cleanup. Files will not be copied again.`;
  }
  if (code === 'DAILY_TRANSFER_CAP' || code === 'TRANSFER_QUOTA_EXCEEDED') {
    return `Run 'tsubasa job resume ${jobId}' after the 24h transfer window resets.`;
  }
  if (code === 'INSUFFICIENT_STORAGE' || code === 'TARGET_STORAGE_EXCEEDED') {
    return `Add storage capacity or free space in the target pool, then run 'tsubasa job resume ${jobId}'.`;
  }
  if (RATE_LIMIT_ERROR_CODES.has(code)) {
    const waitSec =
      typeof input.retryAfterMs === 'number' && input.retryAfterMs > 0
        ? `wait ${Math.ceil(input.retryAfterMs / 1000)}s and `
        : 'wait briefly and ';
    return `Transient Drive rate limit hit; ${waitSec}run 'tsubasa job resume ${jobId}'.`;
  }
  if (code === 'SOURCE_AUTH_REQUIRED') {
    return `Run 'tsubasa import auth --source-auth "<cred.json>"' to re-authorize the source account, then run 'tsubasa job resume ${jobId}'.`;
  }
  if (code === 'SOURCE_IDENTITY_MISMATCH') {
    return `Cached source token belongs to a different Google account. Run 'tsubasa import auth --source-auth "<cred.json>"' with the original source account, then run 'tsubasa job resume ${jobId}'.`;
  }
  if (code === 'TARGET_AUTH_UNAVAILABLE' || code === 'TARGET_UNAVAILABLE') {
    return `Run 'tsubasa auth check' to verify target account authorization, then run 'tsubasa job resume ${jobId}'.`;
  }
  if (code === 'SERVER_RESTART_RECOVERY') {
    return `Job was paused during server restart recovery. Run 'tsubasa job resume ${jobId}' to continue.`;
  }
  if (input.status === 'paused') {
    if (input.pauseReason === 'DAILY_TRANSFER_CAP') {
      return `Run 'tsubasa job resume ${jobId}' after the 24h transfer window resets.`;
    }
    if (input.pauseReason === 'SESSION_EXPIRED') {
      return `Run 'tsubasa job resume ${jobId}' to restart the expired Drive session.`;
    }
    return `Run 'tsubasa job resume ${jobId}' to continue.`;
  }
  if (input.status !== 'cancelled') {
    return `Run 'tsubasa job status ${jobId} --failed' to inspect failures or 'tsubasa job resume ${jobId}' to retry failed items.`;
  }
  return null;
}

export function assertJobSucceeded(ctx: CliContext, input: TerminalJobCheckInput): void {
  const hasUnrevokedShares =
    input.errorCode?.toUpperCase() === 'SHARES_NOT_REVOKED' ||
    (input.status === 'completed' && (input.activeShareCount ?? 0) > 0);
  const hasFailure = input.status !== 'completed' || input.failedItemsCount > 0 || hasUnrevokedShares;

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
  if (hasUnrevokedShares && input.status === 'completed') {
    const count = input.activeShareCount ?? 0;
    const noun =
      input.kind === 'cross_pool_copy'
        ? 'Copy'
        : input.kind === 'cross_pool_move'
          ? 'Move'
          : input.kind === 'account_evacuate'
            ? 'Evacuation'
            : input.kind === 'import_drive'
              ? 'Import'
              : jobLabel;
    const countText = count > 0 ? String(count) : 'remaining';
    const baseMessage = `${noun} completed, but ${countText} temporary Drive share(s) are still open.`;
    message =
      safeLastError && safeLastError.includes('Account removal deferred until shares are revoked.')
        ? `${baseMessage} Account removal deferred until shares are revoked.`
        : baseMessage;
  } else if (input.status === 'paused') {
    message =
      safeLastError ??
      `${jobLabel} paused${input.pauseReason ? ` (${input.pauseReason})` : ''}: ${input.completedItems}/${input.totalItems} completed.`;
  } else if (input.status === 'cancelled') {
    message = `${jobLabel} was cancelled (${input.completedItems}/${input.totalItems} completed).`;
  } else {
    message = `${jobLabel} finished with status '${input.status}' (${input.completedItems}/${input.totalItems} completed, ${input.failedItemsCount} failed)${safeLastError ? `: ${safeLastError}` : ''}`;
  }

  const hint = buildJobFailureHint(input, code);

  throw new CliError(code, message, {
    exitCode,
    details: {
      jobId: input.jobId,
      kind: input.kind,
      status: input.status,
      phase: input.phase ?? null,
      errorCode: code,
      totalItems: input.totalItems,
      completedItems: input.completedItems,
      failedItemsCount: input.failedItemsCount,
      skippedItems: input.skippedItems ?? 0,
      totalBytes: input.totalBytes,
      transferredBytes: input.transferredBytes,
      activeShareCount: input.activeShareCount ?? 0,
      warnings: input.warnings ?? [],
      pauseReason: input.pauseReason ?? null,
      lastError: safeLastError,
      retryAfterMs: input.retryAfterMs ?? null,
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
  phase?: string | null;
  activeShareCount?: number;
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
  phase?: string | null;
  activeShareCount?: number;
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
    phase: res.phase,
    activeShareCount: res.activeShareCount,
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
  phase: string | null;
  errorCode: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  copiedBytes: number;
  streamedBytes: number;
  totalSkippedBytes: number;
  skipCounts: Record<string, number> | null;
  skippedBytesByReason: Record<string, number> | null;
  activeShareCount: number;
  warnings: string[];
  pauseReason: string | null;
  lastError: string | null;
  detail: JobDetailResponse | null;
  targetAccountSummary: RedactedTargetAccountSummaryEntry[];
}

export interface RunAndWaitJobOptions<TStart> {
  localNoticeLabel?: string;
  alwaysAsyncStart?: boolean;
  wait: boolean;
  start: (waitInPlace: boolean) => Promise<TStart>;
  getJobId: (startResult: TStart) => string | null;
  getInitialStatus?: (startResult: TStart) => string | null | undefined;
  getInitialPhase?: (startResult: TStart) => string | null | undefined;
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
  const waitInPlace = !options.alwaysAsyncStart && ctx.transport.mode === 'local';
  if (waitInPlace && options.localNoticeLabel) {
    emitLocalRunNotice(ctx, options.localNoticeLabel);
  }

  const startResult = await options.start(waitInPlace);
  const detached = options.isDetached ? options.isDetached(startResult) : !options.wait;
  if (detached) {
    return { detached: true, startResult };
  }

  const jobId = options.getJobId(startResult);
  const labelPrefix =
    typeof options.labelPrefix === 'function'
      ? options.labelPrefix(startResult)
      : options.labelPrefix;

  if (!waitInPlace && jobId && !ctx.flags.quiet) {
    const initialStatus = options.getInitialStatus?.(startResult) ?? 'running';
    const initialPhase = options.getInitialPhase?.(startResult) ?? null;
    if (ctx.flags.json) {
      ctx.stderr.write(
        formatStderrEvent({
          event: options.eventName,
          jobId,
          kind: typeof options.kind === 'string' ? options.kind : labelPrefix,
          status: initialStatus,
          phase: initialPhase,
          queued: true,
        })
      );
    } else {
      const phaseSuffix = initialPhase ? ` (${initialPhase})` : '';
      ctx.stderr.write(`Started ${labelPrefix} job ${jobId}: ${initialStatus}${phaseSuffix}\n`);
    }
  }

  let detail: JobDetailResponse | null = null;
  let status = 'failed';
  let phase: string | null = null;
  let totalItems = 0;
  let completedItems = 0;
  let failedItemsCount = 0;
  let skippedItems = 0;
  let totalBytes = 0;
  let transferredBytes = 0;
  let activeShareCount = 0;
  let warnings: string[] = [];
  let pauseReason: string | null = null;
  let lastError: string | null = null;
  let errorCode: string | null | undefined;
  let retryAfterMs: number | null = null;
  let targetAccountSummary: TargetAccountSummaryEntry[] | undefined;
  let failedItems: FailedJobItemEntry[] | undefined;
  let failedItemsTotal = 0;

  if (!waitInPlace && jobId) {
    detail = await pollJobUntilTerminal(ctx, jobId, {
      eventName: options.eventName,
      labelPrefix,
      pollIntervalMs: options.pollIntervalMs,
      pauseOnInterrupt: true,
      queryString: options.queryString,
    });
    status = detail.job.status;
    phase = extractMetadataPhase(detail.job);
    errorCode = extractMetadataErrorCode(detail.job);
    retryAfterMs = extractMetadataRetryAfterMs(detail.job);
    totalItems = detail.job.totalItems;
    completedItems = detail.job.completedItems;
    failedItemsCount = detail.job.failedItems;
    skippedItems = detail.job.skippedItems;
    totalBytes = detail.job.totalBytes;
    transferredBytes = detail.job.transferredBytes;
    activeShareCount = detail.activeShareCount ?? 0;
    warnings = extractStringArray(detail.job.metadata?.warnings);
    pauseReason = detail.job.pauseReason;
    lastError = detail.job.lastError;
    targetAccountSummary = detail.targetAccountSummary;
    failedItems = detail.failedItems;
    failedItemsTotal = detail.failedItemsTotal ?? detail.job.failedItems;
  } else if (options.getInlineFallback) {
    const fallback = options.getInlineFallback(startResult);
    status = fallback.status;
    phase = fallback.phase ?? null;
    activeShareCount = fallback.activeShareCount ?? 0;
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

    const needsDetailForShares =
      errorCode === 'SHARES_NOT_REVOKED' && fallback.activeShareCount === undefined;
    if (
      jobId &&
      (needsDetailForShares ||
        ((status !== 'completed' || failedItemsCount > 0) &&
          (!failedItems || failedItems.length === 0)))
    ) {
      const qs = options.queryString ? `?${options.queryString}` : '';
      detail = await ctx.transport.requestJson<JobDetailResponse>(
        `/api/jobs/${encodeURIComponent(jobId)}${qs}`
      );
      phase = phase ?? extractMetadataPhase(detail.job);
      errorCode = errorCode ?? extractMetadataErrorCode(detail.job);
      retryAfterMs = extractMetadataRetryAfterMs(detail.job);
      activeShareCount = detail.activeShareCount ?? activeShareCount;
      warnings = extractStringArray(detail.job.metadata?.warnings);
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
    phase = extractMetadataPhase(detail.job);
    errorCode = extractMetadataErrorCode(detail.job);
    retryAfterMs = extractMetadataRetryAfterMs(detail.job);
    totalItems = detail.job.totalItems;
    completedItems = detail.job.completedItems;
    failedItemsCount = detail.job.failedItems;
    skippedItems = detail.job.skippedItems;
    totalBytes = detail.job.totalBytes;
    transferredBytes = detail.job.transferredBytes;
    activeShareCount = detail.activeShareCount ?? 0;
    warnings = extractStringArray(detail.job.metadata?.warnings);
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
    phase,
    totalItems,
    completedItems,
    failedItemsCount,
    skippedItems,
    totalBytes,
    transferredBytes,
    pauseReason,
    lastError,
    errorCode,
    retryAfterMs,
    activeShareCount,
    warnings,
    targetAccountSummary,
    failedItems,
    failedItemsTotal,
    extraDetails,
  });

  const safeLastError =
    lastError && !ctx.flags.showEmails ? scrubEmailsInString(lastError) : lastError;
  const meta = detail?.job.metadata;

  return {
    detached: false,
    startResult,
    outcome: {
      jobId,
      kind,
      status,
      phase,
      errorCode: errorCode ?? null,
      totalItems,
      completedItems,
      failedItems: failedItemsCount,
      skippedItems,
      totalBytes,
      transferredBytes,
      copiedBytes: typeof meta?.copiedBytes === 'number' ? meta.copiedBytes : 0,
      streamedBytes: typeof meta?.streamedBytes === 'number' ? meta.streamedBytes : 0,
      totalSkippedBytes: typeof meta?.totalSkippedBytes === 'number' ? meta.totalSkippedBytes : 0,
      skipCounts: extractNumericRecord(meta?.skipCounts),
      skippedBytesByReason: extractNumericRecord(meta?.skippedBytesByReason),
      activeShareCount,
      warnings,
      pauseReason,
      lastError: safeLastError,
      detail,
      targetAccountSummary: redactTargetAccountSummary(targetAccountSummary, ctx.flags.showEmails),
    },
  };
}
