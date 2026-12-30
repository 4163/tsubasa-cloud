import type { Context } from 'hono';
import type { UnofficialStatusCode } from 'hono/utils/http-status';
import { getPoolRevision } from '../db/index.js';
import { files, folders } from '../db/schema.js';
import {
  UploadConflictError,
  UploadAbortedError,
  UploadValidationError,
  SharePoolReadOnlyError,
  type UploadConflictMode,
  MoveConflictError,
  type MoveConflictMode,
  ItemConflictError,
  ItemNotFoundError,
  AccountPoolLockedError,
  isSharePoolId,
  RebalanceValidationError,
  ShareValidationError,
  SharePoolNotFoundError,
  DownloadValidationError,
  DownloadAuthError,
  type ShareTargetInput,
  EvacuationInProgressError,
  LocalFileChangedError,
  UploadIntegrityError,
  UploadJobStateError,
  UploadOwnerMismatchError,
  UploadSessionExpiredError,
  ImportDriveError,
  ServerShuttingDownError,
  classifyImportDriveError,
  getDriveErrorStatus,
  getDriveErrorReason,
  AccountAuthUnavailableError,
} from '../drive/index.js';
import { isRemoteRequest } from '../lan.js';
import {
  FileExceedsCeilingError,
  InsufficientStorageError,
} from '../storage/index.js';
import { getAccountPoolId } from '../storage/catalogQuery.js';
import { redactLocalPathsInError } from '../storage/transferJobs.js';

export { getAccountPoolId };

export const INVALID_POOL_ID_ERROR = 'poolId must be a positive integer';

export function parseStrictPoolId(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function parsePoolIdWithDefault(raw: unknown, defaultValue = 1): number | null {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return defaultValue;
  }
  return parseStrictPoolId(raw);
}

export function parseOptionalPoolId(raw: unknown): { ok: true; poolId: number | undefined } | { ok: false } {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, poolId: undefined };
  }
  const parsed = parseStrictPoolId(raw);
  if (parsed === null) return { ok: false };
  return { ok: true, poolId: parsed };
}

export function sharePoolReadOnlyError(message: string) {
  return { error: message, code: 'SHARE_POOL_READ_ONLY' } as const;
}

export const UPLOAD_CONFLICT_MODES: readonly UploadConflictMode[] = ['reject', 'replace', 'keep_both'];
export const MOVE_CONFLICT_MODES: readonly MoveConflictMode[] = ['reject', 'skip', 'keep_both', 'overwrite'];

export function parseConflictMode<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  errorMessage: string
): { ok: true; value: T | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    return { ok: false, error: errorMessage };
  }
  return { ok: true, value: raw as T };
}

function normalizeWeakEtag(tag: string): string {
  return tag.startsWith('W/') || tag.startsWith('w/') ? tag.slice(2) : tag;
}

export function checkPoolEtag(c: Context, key: string, poolId: number): boolean {
  const etag = `W/"${encodeURIComponent(key)}-r${getPoolRevision(poolId)}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'no-cache');
  const ifNoneMatch = c.req.header('if-none-match');
  if (!ifNoneMatch) {
    return false;
  }
  if (ifNoneMatch.trim() === '*') {
    return true;
  }
  const target = normalizeWeakEtag(etag);
  let quoted = false;
  let start = 0;
  for (let i = 0; i <= ifNoneMatch.length; i += 1) {
    if (ifNoneMatch[i] === '"') {
      quoted = !quoted;
    } else if (i === ifNoneMatch.length || (ifNoneMatch[i] === ',' && !quoted)) {
      const candidate = ifNoneMatch.slice(start, i).trim();
      if (normalizeWeakEtag(candidate) === target) {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

function remoteSafeErrorMessage(c: Context, message: string): string {
  return isRemoteRequest(c) ? (redactLocalPathsInError(message) ?? message) : message;
}

export function mapDomainErrorToResponse(c: Context, err: unknown, options?: { sourceImport?: boolean }) {
  if (err instanceof AccountAuthUnavailableError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code,
      ...(err.hint ? { hint: err.hint } : {}) }, 401);
  }
  if (err instanceof ServerShuttingDownError) {
    return c.json({ error: err.message, code: err.code }, 503);
  }
  if (err instanceof ImportDriveError) {
    return c.json({
      error: remoteSafeErrorMessage(c, err.message),
      code: err.code,
      details: { ...err.details, ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}) },
      ...(err.hint ? { hint: err.hint } : {}),
    }, err.httpStatus as UnofficialStatusCode);
  }
  if (err instanceof SharePoolReadOnlyError) {
    return c.json(sharePoolReadOnlyError(remoteSafeErrorMessage(c, err.message)), 403);
  }
  if (err instanceof UploadValidationError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message) }, 400);
  }
  if (err instanceof UploadConflictError || err instanceof ItemConflictError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'ITEM_EXISTS' }, 409);
  }
  if (err instanceof MoveConflictError) {
    return c.json(
      {
        error: remoteSafeErrorMessage(c, err.message),
        code: 'MOVE_CONFLICT',
        conflicts: err.conflicts,
        cleanCount: err.cleanCount,
      },
      409
    );
  }
  if (err instanceof ItemNotFoundError || err instanceof SharePoolNotFoundError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'NOT_FOUND' }, 404);
  }
  if (err instanceof FileExceedsCeilingError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'EXCEEDS_CEILING' }, 400);
  }
  if (err instanceof InsufficientStorageError) {
    if (err.reason === 'DAILY_TRANSFER_CAP') {
      return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.reason }, 429);
    }
    if (err.reason === 'TARGET_UNAVAILABLE') {
      return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.reason }, 503);
    }
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'INSUFFICIENT_STORAGE' }, 507);
  }
  if (err instanceof AccountPoolLockedError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'ACCOUNT_POOL_LOCKED' }, 409);
  }
  if (err instanceof DownloadAuthError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code }, err.status);
  }
  if (
    err instanceof RebalanceValidationError ||
    err instanceof ShareValidationError ||
    err instanceof DownloadValidationError
  ) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'VALIDATION_ERROR' }, 400);
  }
  if (err instanceof Error && /^(?:Source (?:OAuth )?credential file|Invalid JSON in source OAuth credential file)/.test(err.message)) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: 'VALIDATION_ERROR' }, 400);
  }
  const status = getDriveErrorStatus(err);
  const importCode = options?.sourceImport ? classifyImportDriveError(err, 'source') : null;
  if (importCode) {
    return mapDomainErrorToResponse(c, new ImportDriveError(importCode, err instanceof Error ? err.message : String(err), {
      ...(status === 503 && importCode === 'UPSTREAM_ERROR' ? { httpStatus: 503 } : {}),
    }));
  }
  if (getDriveErrorReason(err) === 'storageQuotaExceeded') {
    return c.json({ error: remoteSafeErrorMessage(c, err instanceof Error ? err.message : String(err)),
      code: 'INSUFFICIENT_STORAGE' }, 507);
  }
  if (status !== null) {
    const message = remoteSafeErrorMessage(c, err instanceof Error ? err.message : String(err));
    if (status === 400) return c.json({ error: message, code: 'VALIDATION_ERROR' }, 400);
    if (status === 401) return c.json({ error: message, code: 'AUTH_ERROR' }, 401);
    if (status === 403) return c.json({ error: message, code: 'AUTH_ERROR' }, 403);
    if (status === 404) return c.json({ error: message, code: 'NOT_FOUND' }, 404);
    if (status === 409) return c.json({ error: message, code: 'CONFLICT' }, 409);
    if (status === 429) return c.json({ error: message, code: 'DRIVE_RATE_LIMITED' }, 429);
    if (status === 507) return c.json({ error: message, code: 'INSUFFICIENT_STORAGE' }, 507);
    if (status >= 500) return c.json({ error: message, code: 'UPSTREAM_ERROR' }, status === 503 ? 503 : 502);
  }
  console.error('[server] Unhandled route error:', err instanceof Error ? (err.stack ?? err.message) : err);
  const rawMessage = err instanceof Error ? err.message : String(err);
  return c.json({ error: remoteSafeErrorMessage(c, rawMessage) }, 500);
}

export function mapTransferError(c: Context, err: unknown, options?: { sourceImport?: boolean }) {
  if (err instanceof UploadOwnerMismatchError) {
    return c.json({ error: err.message, code: 'INSTANCE_NOT_ACTIVE' }, 409);
  }
  if (err instanceof UploadAbortedError) {
    return c.json({ error: 'Upload request aborted', code: err.code }, 499 as UnofficialStatusCode);
  }
  if (err instanceof UploadSessionExpiredError) {
    return c.json(
      {
        error: remoteSafeErrorMessage(c, err.message),
        code: err.code,
        jobId: err.jobId,
        restartRequired: true,
      },
      410
    );
  }
  if (err instanceof LocalFileChangedError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code }, 409);
  }
  if (err instanceof UploadJobStateError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code }, 409);
  }
  if (err instanceof EvacuationInProgressError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code, jobId: err.jobId }, 409);
  }
  if (err instanceof UploadIntegrityError) {
    return c.json({ error: remoteSafeErrorMessage(c, err.message), code: err.code }, 502);
  }
  return mapDomainErrorToResponse(c, err, options);
}

export function isAccountInSharePool(accountId: string): boolean {
  const poolId = getAccountPoolId(accountId);
  return poolId !== undefined && isSharePoolId(poolId);
}

export function buildContentDisposition(filename: string): string {
  const asciiSafe =
    filename
      .replace(/[\r\n"\\]/g, '_')
      .replace(/[^\x20-\x7E]/g, '_') || 'download';
  const encoded = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiSafe}"; filename*=UTF-8''${encoded}`;
}

export const projectedFileColumns = {
  id: files.id,
  poolId: files.poolId,
  virtualPath: files.virtualPath,
  name: files.name,
  sizeBytes: files.sizeBytes,
  mimeType: files.mimeType,
  accountId: files.accountId,
  folderId: files.folderId,
  isTrashed: files.isTrashed,
  trashedAt: files.trashedAt,
  createdAt: files.createdAt,
  updatedAt: files.updatedAt,
};

export const projectedFolderColumns = {
  id: folders.id,
  poolId: folders.poolId,
  virtualPath: folders.virtualPath,
  name: folders.name,
  parentFolderId: folders.parentFolderId,
  createdAt: folders.createdAt,
  updatedAt: folders.updatedAt,
};

export function parseItemTargets(raw: unknown): ShareTargetInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parsed: ShareTargetInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    if ((rec.kind !== 'file' && rec.kind !== 'folder') || typeof rec.id !== 'string' || !rec.id.trim()) {
      return null;
    }
    parsed.push({ kind: rec.kind, id: rec.id });
  }
  return parsed;
}

export function parseStringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    out.push(item);
  }
  return out;
}
