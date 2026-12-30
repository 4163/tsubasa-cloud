import { scaleDriveDelayMs } from './endpoint.js';

export type FileContentMatchStatus = 'identical' | 'different' | 'unverified';
export type MoveConflictMode = 'reject' | 'skip' | 'keep_both' | 'overwrite';

export class ItemConflictError extends Error {}
export class ItemNotFoundError extends Error {}
export class UploadConflictError extends Error {}
export class SharePoolReadOnlyError extends Error {}
export class UploadValidationError extends Error {}

const IMPORT_DRIVE_HTTP_STATUS = {
  SOURCE_AUTH_REQUIRED: 401,
  SOURCE_IDENTITY_MISMATCH: 409,
  SOURCE_QUOTA_EXCEEDED: 429,
  DRIVE_RATE_LIMITED: 429,
  SHARING_RATE_LIMIT_EXCEEDED: 429,
  SHARE_RATE_LIMITED: 429,
  TARGET_STORAGE_EXCEEDED: 507,
  TARGET_AUTH_UNAVAILABLE: 401,
  STREAM_FALLBACK_REQUIRED: 409,
  SHARE_REVOCATION_FAILED: 502,
  SHARES_NOT_REVOKED: 409,
  IMPORT_INCOMPLETE: 409,
  IMPORT_ALREADY_ACTIVE: 409,
  IDEMPOTENCY_CONFLICT: 409,
  UPSTREAM_ERROR: 502,
} as const;

export type ImportDriveErrorCode = keyof typeof IMPORT_DRIVE_HTTP_STATUS;

export class ImportDriveError extends Error {
  readonly httpStatus: number;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;
  readonly hint?: string;

  constructor(
    readonly code: ImportDriveErrorCode,
    message: string,
    options?: { httpStatus?: number; retryAfterMs?: number; details?: Record<string, unknown>; hint?: string }
  ) {
    super(message);
    this.name = 'ImportDriveError';
    this.httpStatus = options?.httpStatus ?? IMPORT_DRIVE_HTTP_STATUS[code];
    this.retryAfterMs = options?.retryAfterMs;
    this.details = options?.details;
    this.hint = options?.hint;
  }
}

export class UploadOwnerMismatchError extends Error {
  readonly code = 'INSTANCE_NOT_ACTIVE';

  constructor() {
    super('This instance is not the active owner of the upload.');
    this.name = 'UploadOwnerMismatchError';
  }
}

export class UploadAbortedError extends Error {
  readonly code = 'UPLOAD_ABORTED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AbortError';
  }
}

export function toUploadAbortError(signal: AbortSignal): UploadAbortedError {
  const reason = signal.reason;
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === 'string' && reason.length > 0
      ? reason
      : 'The operation was aborted';
  return new UploadAbortedError(message);
}

export function isUploadAbortReason(err: unknown, signal?: AbortSignal): signal is AbortSignal {
  return signal?.aborted === true && signal.reason !== undefined &&
    (err === signal.reason || (err instanceof Error && err.cause === signal.reason));
}

export function awaitWithUploadAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(toUploadAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(toUploadAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          reject(toUploadAbortError(signal));
          return;
        }
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (isUploadAbortReason(err, signal)) {
          reject(toUploadAbortError(signal));
          return;
        }
        reject(err);
      }
    );
  });
}

export class AccountAuthUnavailableError extends Error {
  readonly code = 'AUTH_ERROR' as const;
  readonly status = 401 as const;
  readonly hint = "Run 'tsubasa auth check <account>' to inspect local credentials and authorization.";

  constructor(readonly accountId: string) {
    super(`Account ${accountId} is unavailable for Google Drive authentication.`);
    this.name = 'AccountAuthUnavailableError';
  }
}

export class UploadIntegrityError extends Error {
  readonly code = 'CHECKSUM_MISMATCH' as const;
  constructor(message: string) {
    super(message);
    this.name = 'UploadIntegrityError';
  }
}

export class UploadSessionExpiredError extends Error {
  readonly code = 'UPLOAD_SESSION_EXPIRED' as const;
  readonly jobId: string;
  constructor(jobId: string, message = 'Drive resumable upload session expired; resume to restart from byte 0') {
    super(message);
    this.name = 'UploadSessionExpiredError';
    this.jobId = jobId;
  }
}

export class LocalFileChangedError extends Error {
  readonly code = 'LOCAL_FILE_CHANGED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'LocalFileChangedError';
  }
}

export class UploadJobStateError extends Error {
  readonly code = 'JOB_NOT_ACTIVE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'UploadJobStateError';
  }
}

export class EvacuationInProgressError extends Error {
  readonly code = 'EVACUATION_IN_PROGRESS' as const;
  readonly jobId: string;

  constructor(jobId: string, message = 'Account evacuation is already in progress') {
    super(message);
    this.name = 'EvacuationInProgressError';
    this.jobId = jobId;
  }
}

export function validateItemName(rawName: string): string {
  const trimmed = rawName.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error('Invalid name: cannot be empty, ".", "..", or contain slashes or control characters');
  }
  return trimmed;
}

export interface MoveConflictItem {
  sourceFileId: string;
  sourcePath: string;
  sourceName: string;
  sourceSizeBytes: number;
  sourceUpdatedAt: number;
  destPath: string;
  existingFileId?: string;
  existingSizeBytes?: number;
  existingUpdatedAt?: number;
  contentMatch?: FileContentMatchStatus;
  canOverwrite?: boolean;
}

export class MoveConflictError extends Error {
  readonly conflicts: MoveConflictItem[];
  readonly cleanCount: number;

  constructor(conflicts: MoveConflictItem[], cleanCount: number) {
    super(
      conflicts.length === 1
        ? `"${conflicts[0].sourceName}" already exists in the destination folder`
        : `${conflicts.length} files already exist in the destination folder`
    );
    this.conflicts = conflicts;
    this.cleanCount = cleanCount;
  }
}

export class AccountPoolLockedError extends Error {
  constructor(message = 'Account already has files linked to its current pool and cannot be switched') {
    super(message);
    this.name = 'AccountPoolLockedError';
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const MAX_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_ERROR_LOG_ENTRIES = 100;

export interface DriveRetryErrorEvent {
  timestamp: number;
  operation: string | null;
  attempt: number;
  maxRetries: number;
  status: number | null;
  reason: string | null;
  socketCode: string | null;
  retryAfterMs: number | null;
  delayMs: number | null;
  willRetry: boolean;
  message: string;
}

const retryErrorLog: DriveRetryErrorEvent[] = [];

function pushRetryErrorEvent(event: DriveRetryErrorEvent): void {
  if (retryErrorLog.length >= MAX_RETRY_ERROR_LOG_ENTRIES) {
    retryErrorLog.shift();
  }
  retryErrorLog.push(event);
}

export function getDriveRetryErrorLogSnapshot(): DriveRetryErrorEvent[] {
  return retryErrorLog.map((entry) => ({ ...entry }));
}

export function resetDriveRetryErrorLogForTests(): void {
  retryErrorLog.length = 0;
}

interface DriveErrorLike {
  status?: unknown;
  code?: unknown;
  message?: unknown;
  cause?: { code?: unknown; message?: unknown };
  errors?: unknown;
  data?: { error?: unknown };
  response?: {
    status?: unknown;
    headers?: { get?: (name: string) => unknown } | Record<string, unknown>;
    data?: {
      error?:
        | string
        | {
            errors?: unknown;
            message?: unknown;
            status?: unknown;
          };
      error_description?: unknown;
    };
  };
}

export function getDriveErrorStatus(err: unknown): number | null {
  const e = err as DriveErrorLike | null | undefined;
  const candidates = [e?.status, e?.response?.status, e?.code];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

export function getDriveErrorReason(err: unknown): string | null {
  const e = err as DriveErrorLike | null | undefined;
  const responseError = e?.response?.data?.error;
  const lists = [
    e?.errors,
    responseError && typeof responseError === 'object' ? responseError.errors : undefined,
  ];
  for (const list of lists) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object' && typeof (item as { reason?: unknown }).reason === 'string') {
          const reason = (item as { reason: string }).reason.trim();
          if (reason) {
            return reason;
          }
        }
      }
    }
  }
  if (typeof responseError === 'string' && responseError.trim()) {
    return responseError.trim();
  }
  const dataError = e?.data?.error;
  if (typeof dataError === 'string' && dataError.trim()) {
    return dataError.trim();
  }
  const msg = typeof e?.message === 'string' ? e.message : '';
  return msg.match(/sharingRateLimitExceeded|downloadQuotaExceeded|dailyLimitExceeded|storageQuotaExceeded|userRateLimitExceeded|rateLimitExceeded|cannotCopyFile|copyRequiresWriterPermission|cannotShare/)?.[0] ?? null;
}

export function classifyImportDriveError(
  err: unknown,
  side: 'source' | 'target' | 'share'
): ImportDriveErrorCode | null {
  if (err instanceof ImportDriveError) return err.code;
  const status = getDriveErrorStatus(err);
  const reason = getDriveErrorReason(err);
  if (isAuthInvalidError(err) || reason === 'invalid_grant' || err instanceof AccountAuthUnavailableError) {
    return side === 'target' ? 'TARGET_AUTH_UNAVAILABLE' : 'SOURCE_AUTH_REQUIRED';
  }
  switch (reason) {
    case 'sharingRateLimitExceeded':
      return 'SHARING_RATE_LIMIT_EXCEEDED';
    case 'downloadQuotaExceeded':
    case 'dailyLimitExceeded':
      return 'SOURCE_QUOTA_EXCEEDED';
    case 'storageQuotaExceeded':
      return side === 'target' ? 'TARGET_STORAGE_EXCEEDED' : 'SOURCE_QUOTA_EXCEEDED';
    case 'userRateLimitExceeded':
    case 'rateLimitExceeded':
      return 'DRIVE_RATE_LIMITED';
    case 'cannotCopyFile':
    case 'copyRequiresWriterPermission':
    case 'cannotShare':
      if (status === 403) return 'STREAM_FALLBACK_REQUIRED';
  }
  if (status === 429) return 'DRIVE_RATE_LIMITED';
  return isRetryableDriveError(err) ? 'UPSTREAM_ERROR' : null;
}

export function getDriveErrorSocketCode(err: unknown): string | null {
  const e = err as DriveErrorLike | null | undefined;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

export function formatDriveErrorMessage(err: unknown): string {
  const baseMessage = err instanceof Error ? err.message : String(err);
  const status = getDriveErrorStatus(err);
  const reason = getDriveErrorReason(err);
  const tags: string[] = [];

  if (status !== null && !baseMessage.includes(String(status))) {
    tags.push(`HTTP ${status}`);
  }
  if (reason && !baseMessage.includes(reason)) {
    tags.push(`reason=${reason}`);
  }

  if (tags.length === 0) {
    return baseMessage;
  }
  return baseMessage ? `[${tags.join(', ')}] ${baseMessage}` : `[${tags.join(', ')}]`;
}

export function isDriveNotFoundError(err: unknown): boolean {
  const status = getDriveErrorStatus(err);
  return status === 404 || status === 410;
}

export function isAuthInvalidError(err: unknown): boolean {
  if (getDriveErrorStatus(err) === 401) {
    return true;
  }

  const e = err as DriveErrorLike | null | undefined;

  const candidates = [
    e?.message,
    e?.response?.data?.error,
    e?.response?.data?.error_description,
    e?.data?.error,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.includes('invalid_grant')) {
      return true;
    }
    if (
      val &&
      typeof val === 'object' &&
      'message' in val &&
      typeof (val as { message?: unknown }).message === 'string' &&
      (val as { message: string }).message.includes('invalid_grant')
    ) {
      return true;
    }
  }
  return false;
}

function isRateLimit403(err: unknown): boolean {
  const e = err as DriveErrorLike | null | undefined;
  const responseError = e?.response?.data?.error;
  const lists = [
    e?.errors,
    responseError && typeof responseError === 'object' ? responseError.errors : undefined,
  ];
  for (const list of lists) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object') {
          const reason = (item as { reason?: unknown }).reason;
          if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') {
            return true;
          }
        }
      }
    }
  }
  const msg = String(e?.message || '');
  return msg.includes('rateLimitExceeded') || msg.includes('userRateLimitExceeded');
}

export function isRetryableDriveError(err: unknown): boolean {
  const status = getDriveErrorStatus(err);
  if (status === 429 || (status !== null && status >= 500 && status <= 599)) {
    return true;
  }
  if (status === 403 && isRateLimit403(err)) {
    return true;
  }
  const code = getDriveErrorSocketCode(err);
  return code !== null && TRANSIENT_NETWORK_CODES.has(code);
}

function parseRetryAfterMs(err: unknown): number | null {
  const e = err as DriveErrorLike | null | undefined;
  const headers = e?.response?.headers;
  if (!headers) {
    return null;
  }

  let raw: unknown;
  if ('get' in headers && typeof headers.get === 'function') {
    raw = headers.get('retry-after');
  } else {
    const record = headers as Record<string, unknown>;
    raw = record['retry-after'] ?? record['Retry-After'];
  }

  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return null;
  }

  const value = String(raw).trim();
  if (!value) {
    return null;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const targetMs = Date.parse(value);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - Date.now());
  }

  return null;
}

function createAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withDriveRetry<T>(
  fn: () => Promise<T>,
  options?: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal; label?: string; retrySharingRateLimit?: boolean }
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 5;
  const baseDelayMs = options?.baseDelayMs ?? 500;
  const signal = options?.signal;
  const operation = options?.label ?? null;

  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    try {
      return await fn();
    } catch (err) {
      const status = getDriveErrorStatus(err);
      const reason = getDriveErrorReason(err);
      const socketCode = getDriveErrorSocketCode(err);
      const retryAfterMs = parseRetryAfterMs(err);
      const message = formatDriveErrorMessage(err);

      const canRetry =
        !signal?.aborted &&
        attempt < maxRetries &&
        (isRetryableDriveError(err) ||
          (options?.retrySharingRateLimit === true && status === 403 && reason === 'sharingRateLimitExceeded')) &&
        (retryAfterMs === null || retryAfterMs <= MAX_RETRY_AFTER_MS);

      if (!canRetry) {
        pushRetryErrorEvent({
          timestamp: Date.now(),
          operation,
          attempt: attempt + 1,
          maxRetries,
          status,
          reason,
          socketCode,
          retryAfterMs,
          delayMs: null,
          willRetry: false,
          message,
        });
        throw err;
      }

      let rawDelayMs: number;
      if (retryAfterMs === 0) {
        rawDelayMs = Math.round(baseDelayMs * (0.5 + Math.random() * 0.5));
      } else if (retryAfterMs !== null) {
        rawDelayMs = retryAfterMs;
      } else {
        rawDelayMs = Math.round(baseDelayMs * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5));
      }

      const delayMs = scaleDriveDelayMs(rawDelayMs);
      pushRetryErrorEvent({
        timestamp: Date.now(),
        operation,
        attempt: attempt + 1,
        maxRetries,
        status,
        reason,
        socketCode,
        retryAfterMs,
        delayMs,
        willRetry: true,
        message,
      });

      await sleepWithAbort(delayMs, signal);
    }
  }
}

export interface BoundedConcurrencyOptions {
  continueOnError?: boolean;
}

export async function runBoundedConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  options?: BoundedConcurrencyOptions
): Promise<void> {
  if (items.length === 0) {
    return;
  }

  const continueOnError = options?.continueOnError ?? false;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  const runners = Array.from({ length: limit }, async () => {
    while ((continueOnError || !hasError) && nextIndex < items.length) {
      const idx = nextIndex++;
      try {
        await worker(items[idx]);
      } catch (err) {
        if (!continueOnError) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          return;
        }
      }
    }
  });

  await Promise.allSettled(runners);
  if (!continueOnError && hasError) {
    throw firstError;
  }
}

export function normalizeContentHash(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase().replace(/^(sha256-|md5-)/, '');
  return cleaned || null;
}

const GOOGLE_WORKSPACE_MIME_PREFIX = 'application/vnd.google-apps.';

export function isGoogleWorkspaceMimeType(mimeType?: string | null): boolean {
  return typeof mimeType === 'string' && mimeType.toLowerCase().startsWith(GOOGLE_WORKSPACE_MIME_PREFIX);
}

export interface LiveDriveContentMetadata {
  size?: string | number | null;
  mimeType?: string | null;
  md5Checksum?: string | null;
  sha256Checksum?: string | null;
}

function parseExplicitDriveSize(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function evaluateLiveDriveContentMatch(
  fileA: LiveDriveContentMetadata,
  fileB: LiveDriveContentMetadata
): FileContentMatchStatus {
  if (isGoogleWorkspaceMimeType(fileA.mimeType) || isGoogleWorkspaceMimeType(fileB.mimeType)) {
    return 'unverified';
  }
  const sizeA = parseExplicitDriveSize(fileA.size);
  const sizeB = parseExplicitDriveSize(fileB.size);
  if (sizeA === null || sizeB === null) {
    return 'unverified';
  }
  if (sizeA !== sizeB) {
    return 'different';
  }

  const md5A = normalizeContentHash(fileA.md5Checksum);
  const md5B = normalizeContentHash(fileB.md5Checksum);
  const sha256A = normalizeContentHash(fileA.sha256Checksum);
  const sha256B = normalizeContentHash(fileB.sha256Checksum);

  if (md5A && md5B && md5A !== md5B) {
    return 'different';
  }
  if (sha256A && sha256B && sha256A !== sha256B) {
    return 'different';
  }

  if ((md5A && md5B && md5A === md5B) || (sha256A && sha256B && sha256A === sha256B)) {
    return 'identical';
  }

  return 'unverified';
}

const MD5_HEX_RE = /^[a-f0-9]{32}$/i;

export function normalizeMd5(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return MD5_HEX_RE.test(trimmed) ? trimmed : null;
}

export function isCopiedFileIntegrityValid(params: {
  expectedSizeBytes: number;
  expectedHash: string | null;
  actualSize: number | null;
  actualMd5: string | null;
  requireObservedMetadata?: boolean;
}): boolean {
  const expectedMd5 = normalizeMd5(params.expectedHash);
  const actualMd5 = normalizeMd5(params.actualMd5);
  if (params.requireObservedMetadata && params.expectedSizeBytes > 0 &&
      (params.actualSize === null || (expectedMd5 && !actualMd5))) {
    return false;
  }
  if (expectedMd5 && actualMd5 && actualMd5 !== expectedMd5) {
    return false;
  }
  if (params.actualSize !== null && params.actualSize !== params.expectedSizeBytes) {
    return false;
  }
  return true;
}

export function evaluateFileContentMatch(
  sizeA: number,
  hashesA: Array<string | null | undefined>,
  sizeB: number,
  hashB: string | null | undefined
): FileContentMatchStatus {
  if (sizeA !== sizeB) return 'different';

  const setA = new Set<string>();
  for (const h of hashesA) {
    const nh = normalizeContentHash(h);
    if (nh) setA.add(nh);
  }
  const normB = normalizeContentHash(hashB);

  if (sizeA === 0 && setA.size === 0 && !normB) {
    return 'identical';
  }
  if (setA.size === 0 || !normB) {
    return 'unverified';
  }

  let hasSameLengthCandidate = false;
  for (const cand of setA) {
    if (cand.length === normB.length) {
      hasSameLengthCandidate = true;
      if (cand === normB) {
        return 'identical';
      }
    }
  }

  return hasSameLengthCandidate ? 'different' : 'unverified';
}
