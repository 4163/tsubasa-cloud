import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { drive_v3 } from 'googleapis';
import { bumpPoolRevision, sqlite } from '../../db/index.js';
import {
  type CapacityRelease,
  getEligibleAccountsSync,
  type ImportBatchPlacementResult,
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  type PlacementFailureReason,
  planImportPlacement,
  selectAndReservePlacementForFile,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { redactLocalPathsInError } from '../../storage/transferJobs.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getDriveClient, markAccountSyncError, refreshAccountLiveQuota } from '../core/client.js';
import {
  classifyImportDriveError,
  getDriveErrorStatus,
  ImportDriveError,
  isCopiedFileIntegrityValid,
  ItemConflictError,
  ItemNotFoundError,
  normalizeMd5,
  SharePoolReadOnlyError,
  UploadJobStateError,
  UploadValidationError,
  withDriveRetry,
} from '../core/errors.js';
import { ensureLocalParentFolders, formatFolderId } from '../core/localIndex.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import {
  acquireSourceOAuthClient,
  parseSourceCredentialFile,
  tryLoadCachedSourceDriveNonInteractive,
  verifySourceDriveIdentity,
  type AcquiredSourceDriveClient,
  type SourceAuthScopeMode,
} from '../core/sourceAuth.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import {
  allocateUniqueVirtualPath,
  assertFolderPathNotOccupiedByFile,
  displaceTrashedFileAtPath,
} from '../operations/db.js';
import { enqueueDriveOutbox } from '../outbox/worker.js';
import {
  appendJobWarning,
  assertJobCopyAvailable,
  awaitOwnedAclMutations,
  cancelInactiveJob,
  cleanupUnreferencedJobCopy,
  copyDriveFileWithAclRetry,
  countActiveJobShares,
  ensureExternalFolderShareForJob,
  EXTERNAL_ACL_PROPAGATION_BACKOFF_MS,
  findOrVerifyExistingRemoteCopy,
  incrementTransferJobProgress,
  parseTransferJobMetadataJson,
  prepareCopyRecovery,
  reconcileTransferJobCounters,
  recordJobCopy,
  resetJobHelpersStateForTests,
  resolveObservedVerifiedHash,
  revokeExternalImportJobShares,
  revokeExternalImportJobSharesForTarget,
  updateTransferJobMetadata,
} from './helpers.js';
import {
  createEmptySkipReasonRecord,
  detectIsRootFolder,
  isImportPlanAdmissionClosed,
  parseDriveFolderIdOrUrl,
  scanExternalDriveTree,
  ServerShuttingDownError,
  setImportPlanAdmissionClosed,
  type ImportDriveConflictMode,
  type ImportDriveMode,
  type ImportDrivePlanOptions,
  type ImportSkipReason,
} from './importDriveScan.js';
import { streamExternalFileToTarget } from './importDriveStream.js';

export const IMPORT_COPY_CONCURRENCY = 3;

export type ImportDrivePhase =
  | 'scanning'
  | 'planning'
  | 'transferring'
  | 'revoking_shares'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ImportDriveStartOptions extends ImportDrivePlanOptions {
  wait?: boolean;
  idempotencyKey?: string;
  streamChunkSizeBytes?: number;
}

export interface ResumeImportDriveOptions {
  wait?: boolean;
  interactive?: boolean;
  streamChunkSizeBytes?: number;
}

export interface ImportDriveJobResult {
  jobId: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  phase: ImportDrivePhase | null;
  errorCode: string | null;
  poolId: number;
  sourceFolderId: string;
  destPath: string;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  copiedBytes: number;
  streamedBytes: number;
  totalSkippedBytes: number;
  skipCounts: Record<ImportSkipReason, number> | null;
  skippedBytesByReason: Record<ImportSkipReason, number> | null;
  activeShareCount: number;
  warnings: string[];
  pauseReason: string | null;
  lastError: string | null;
  queued: boolean;
}

export interface ImportDrivePauseResult {
  jobId: string;
  status: 'paused' | 'completed' | 'failed' | 'cancelled';
  phase: ImportDrivePhase | null;
  errorCode: string | null;
  pauseReason: string | null;
  activeShareCount: number;
  warnings: string[];
  lastError: string | null;
}

interface ImportDriveJobMetadata {
  sourceFolderId: string;
  isRootTarget: boolean;
  destPath: string;
  sourceAuthPath: string;
  sourceScopeMode: SourceAuthScopeMode;
  sourceEmail: string | null;
  sourcePermissionId?: string | null;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  homeDir?: string;
  noBrowser?: boolean;
  phase?: ImportDrivePhase;
  scanCompleted?: boolean;
  errorCode?: string | null;
  retryAfterMs?: number | null;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  skipCounts?: Record<ImportSkipReason, number>;
  skippedBytesByReason?: Record<ImportSkipReason, number>;
  totalSkippedBytes?: number;
  copiedBytes?: number;
  streamedBytes?: number;
  warnings?: string[];
  sourceAncestryIds?: string[] | null;
  packingStrategy?: 'branch' | 'bfd' | 'none';
  unplaceableCount?: number;
  unplaceableBytes?: number;
}

interface ActiveImportJobControl {
  promise: Promise<ImportDriveJobResult>;
  controller: AbortController;
  cleanupController: AbortController;
  pauseRequested: boolean;
  pauseReason: string | null;
  cancelRequested: boolean;
}

const VALID_MODES = new Set<ImportDriveMode>(['copy', 'stream']);
const VALID_CONFLICT_MODES = new Set<ImportDriveConflictMode>(['skip', 'reject', 'replace', 'keep_both']);
const SHARE_WARNING_FRAGMENT = 'temporary Drive share(s) could not be revoked';

const activeImportJobs = new Map<string, ActiveImportJobControl>();
const cancelledImportJobs = new Set<string>();
let admissionQueue: Promise<void> = Promise.resolve();

function serializeTransferAdmission<T>(fn: () => Promise<T>): Promise<T> {
  const run = admissionQueue.then(fn, fn);
  admissionQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export interface ImportDriveDebugSnapshot {
  activeJobIds: string[];
  cancelledJobIds: string[];
}

export function getImportDriveDebugSnapshot(): ImportDriveDebugSnapshot {
  return {
    activeJobIds: Array.from(activeImportJobs.keys()).sort(),
    cancelledJobIds: Array.from(cancelledImportJobs).sort(),
  };
}

export function isTransferAdmissionClosed(): boolean {
  return isImportPlanAdmissionClosed();
}

export function openTransferAdmission(): void {
  setImportPlanAdmissionClosed(false);
}

export function resetImportDriveStateForTests(): void {
  for (const control of activeImportJobs.values()) {
    control.controller.abort(new Error('Test state reset'));
    control.cleanupController.abort(new Error('Test state reset'));
  }
  activeImportJobs.clear();
  cancelledImportJobs.clear();
  admissionQueue = Promise.resolve();
  setImportPlanAdmissionClosed(false);
  resetJobHelpersStateForTests();
}

export async function quiesceTransferJobs(timeoutMs = 15_000): Promise<void> {
  setImportPlanAdmissionClosed(true);
  const controls = Array.from(activeImportJobs.values());
  if (controls.length === 0) {
    return;
  }

  for (const control of controls) {
    control.pauseRequested = true;
    control.pauseReason = control.pauseReason ?? 'SERVER_SHUTDOWN';
  }

  const abortWorkers = () => {
    for (const control of controls) {
      if (!control.controller.signal.aborted) {
        control.controller.abort(new Error('Server shutting down'));
      }
    }
  };

  const abortAllIncludingCleanup = () => {
    abortWorkers();
    for (const control of controls) {
      if (!control.cleanupController.signal.aborted) {
        control.cleanupController.abort(new Error('Server shutdown deadline exceeded'));
      }
    }
  };

  const effectiveTimeoutMs = Math.max(0, timeoutMs);
  const graceMs = Math.max(0, Math.min(Math.floor(effectiveTimeoutMs * 0.5), 2_000));
  let graceTimer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;

  if (graceMs === 0) {
    abortWorkers();
  } else {
    graceTimer = setTimeout(abortWorkers, graceMs);
    graceTimer.unref();
  }

  const allSettled = Promise.allSettled(controls.map((c) => c.promise));
  const deadlinePromise = new Promise<void>((resolve) => {
    deadlineTimer = setTimeout(() => {
      abortAllIncludingCleanup();
      resolve();
    }, Math.max(1, effectiveTimeoutMs));
    deadlineTimer.unref();
  });

  try {
    await Promise.race([allSettled, deadlinePromise]);
  } finally {
    if (graceTimer) {
      clearTimeout(graceTimer);
    }
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
    }
  }
}

function parseJobMetadata(raw: string | null | undefined): Partial<ImportDriveJobMetadata> {
  return parseTransferJobMetadataJson(raw) as Partial<ImportDriveJobMetadata>;
}

function computeRequestFingerprint(params: {
  sourceFolderId: string;
  destPath: string;
  poolId: number;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  sourceAuthPath: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        sourceFolderId: params.sourceFolderId,
        destPath: params.destPath,
        poolId: params.poolId,
        mode: params.mode,
        conflictMode: params.conflictMode,
        sourceAuthPath: path.resolve(params.sourceAuthPath),
      }),
      'utf8'
    )
    .digest('hex');
}

function computeImportItemKey(jobId: string, itemId: string): string {
  return createHash('sha256').update(`${jobId}:${itemId}`, 'utf8').digest('hex').slice(0, 32);
}

function virtualPathsIntersect(a: string, b: string): boolean {
  const normA = normalizeVirtualPath(a);
  const normB = normalizeVirtualPath(b);
  if (normA === normB || normA === '/' || normB === '/') {
    return true;
  }
  return normA.startsWith(`${normB}/`) || normB.startsWith(`${normA}/`);
}

function sameSourceIdentity(
  sourceAuth: AcquiredSourceDriveClient,
  resolvedAuthPath: string,
  otherMeta: Partial<ImportDriveJobMetadata>
): boolean {
  if (sourceAuth.sourcePermissionId && otherMeta.sourcePermissionId) {
    return sourceAuth.sourcePermissionId === otherMeta.sourcePermissionId;
  }
  if (sourceAuth.email && otherMeta.sourceEmail) {
    return sourceAuth.email.toLowerCase() === otherMeta.sourceEmail.toLowerCase();
  }
  if (otherMeta.sourceAuthPath) {
    return path.resolve(otherMeta.sourceAuthPath) === resolvedAuthPath;
  }
  return false;
}

async function resolveFolderAncestryIds(
  drive: drive_v3.Drive,
  folderId: string,
  signal?: AbortSignal
): Promise<string[] | null> {
  if (folderId === 'root') {
    return ['root'];
  }
  const ancestry: string[] = [folderId];
  const visited = new Set<string>([folderId]);
  let currentId = folderId;

  try {
    for (let depth = 0; depth < 32; depth++) {
      signal?.throwIfAborted();
      const res = await withDriveRetry(
        () =>
          drive.files.get(
            {
              fileId: currentId,
              fields: 'id, parents',
              supportsAllDrives: true,
            },
            { signal }
          ),
        { maxRetries: 2, signal, label: 'importDrive.resolveFolderAncestryIds' }
      );
      const parents = res.data.parents ?? [];
      if (parents.length === 0) {
        return ancestry;
      }
      const parentId = parents[0];
      if (!parentId || visited.has(parentId)) {
        return ancestry;
      }
      visited.add(parentId);
      ancestry.push(parentId);
      currentId = parentId;
    }
    return null;
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return null;
  }
}

function readModeTransferBytes(jobId: string): { copiedBytes: number; streamedBytes: number } {
  const rows = sqlite
    .prepare(
      `SELECT transfer_mode as transferMode, COALESCE(SUM(transferred_bytes), 0) as bytes
       FROM transfer_job_items
       WHERE job_id = ? AND status = 'completed'
       GROUP BY transfer_mode`
    )
    .all(jobId) as Array<{ transferMode: string | null; bytes: number }>;

  let copiedBytes = 0;
  let streamedBytes = 0;
  for (const row of rows) {
    if (row.transferMode === 'stream') {
      streamedBytes += Number(row.bytes ?? 0);
    } else {
      copiedBytes += Number(row.bytes ?? 0);
    }
  }
  return { copiedBytes, streamedBytes };
}

function readImportJobResult(jobId: string, queued = false): ImportDriveJobResult {
  const row = sqlite
    .prepare(
      `SELECT id, status, pool_id as poolId, conflict_policy as conflictPolicy, mode,
              total_items as totalItems, completed_items as completedItems,
              failed_items as failedItems, skipped_items as skippedItems,
              total_bytes as totalBytes, transferred_bytes as transferredBytes,
              pause_reason as pauseReason, last_error as lastError, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'import_drive'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: ImportDriveJobResult['status'];
        poolId: number | null;
        conflictPolicy: ImportDriveConflictMode;
        mode: ImportDriveMode | null;
        totalItems: number;
        completedItems: number;
        failedItems: number;
        skippedItems: number;
        totalBytes: number;
        transferredBytes: number;
        pauseReason: string | null;
        lastError: string | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Import job '${jobId}' not found`);
  }

  const meta = parseJobMetadata(row.metadataJson);
  const modeBytes = readModeTransferBytes(jobId);

  return {
    jobId: row.id,
    status: row.status,
    phase: meta.phase ?? null,
    errorCode: typeof meta.errorCode === 'string' ? meta.errorCode : null,
    poolId: row.poolId ?? 1,
    sourceFolderId: meta.sourceFolderId ?? '',
    destPath: meta.destPath ?? '/',
    mode: row.mode ?? meta.mode ?? 'copy',
    conflictMode: row.conflictPolicy ?? meta.conflictMode ?? 'skip',
    totalItems: row.totalItems,
    completedItems: row.completedItems,
    failedItems: row.failedItems,
    skippedItems: row.skippedItems,
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    copiedBytes: typeof meta.copiedBytes === 'number' ? meta.copiedBytes : modeBytes.copiedBytes,
    streamedBytes: typeof meta.streamedBytes === 'number' ? meta.streamedBytes : modeBytes.streamedBytes,
    totalSkippedBytes: typeof meta.totalSkippedBytes === 'number' ? meta.totalSkippedBytes : 0,
    skipCounts: meta.skipCounts ?? null,
    skippedBytesByReason: meta.skippedBytesByReason ?? null,
    activeShareCount: countActiveJobShares(jobId),
    warnings: Array.isArray(meta.warnings) ? meta.warnings.filter((w): w is string => typeof w === 'string') : [],
    pauseReason: row.pauseReason,
    lastError: row.lastError,
    queued,
  };
}

function updateJobMetadata(
  jobId: string,
  updater: (meta: Partial<ImportDriveJobMetadata>) => Partial<ImportDriveJobMetadata>
): void {
  updateTransferJobMetadata(jobId, (current) => updater(current as Partial<ImportDriveJobMetadata>));
}

function unwrapErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) {
    if (!err.message || err.message === 'fetch failed') {
      return unwrapErrorMessage(cause);
    }
    if (!err.message.includes(cause.message)) {
      return `${err.message}: ${unwrapErrorMessage(cause)}`;
    }
  }
  return err.message;
}

function extractRetryAfterMs(err: unknown): number | null {
  if (err instanceof ImportDriveError && typeof err.retryAfterMs === 'number') {
    return err.retryAfterMs;
  }
  const headers = (err as { response?: { headers?: { get?: (k: string) => unknown } | Record<string, unknown> } } | null)
    ?.response?.headers;
  if (!headers) return null;
  let raw: unknown;
  if ('get' in headers && typeof headers.get === 'function') {
    raw = headers.get('retry-after');
  } else {
    const rec = headers as Record<string, unknown>;
    raw = rec['retry-after'] ?? rec['Retry-After'];
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? Math.max(0, parsed - Date.now()) : null;
}

function reserveImportTarget(
  preferredAccountId: string | null,
  virtualPath: string,
  sizeBytes: number,
  poolId: number,
  excludedAccountIds: ReadonlySet<string>
): { accountId: string; release: CapacityRelease } {
  if (preferredAccountId && !excludedAccountIds.has(preferredAccountId)) {
    try {
      const { release } = validateAndReserveTargetPlacement(preferredAccountId, sizeBytes, Date.now(), poolId);
      return { accountId: preferredAccountId, release };
    } catch {
    }
  }
  const { decision, release } = selectAndReservePlacementForFile(
    { virtualPath, sizeBytes },
    Date.now(),
    poolId,
    excludedAccountIds
  );
  return { accountId: decision.accountId, release };
}

function classifyPlacementPause(
  err: InsufficientStorageError,
  poolId: number,
  excludedAccountIds: ReadonlySet<string>,
  excludedReasons: ReadonlyMap<string, 'TARGET_AUTH_UNAVAILABLE' | 'TARGET_STORAGE_EXCEEDED'>
): { pauseReason: string; errorCode: string; message: string } {
  if (err.reason === 'DAILY_TRANSFER_CAP') {
    return {
      pauseReason: 'DAILY_TRANSFER_CAP',
      errorCode: 'DAILY_TRANSFER_CAP',
      message:
        'Paused: 750 GB 24-hour rolling upload cap reached across eligible accounts. Resume later with `tsubasa job resume`.',
    };
  }
  if (err.reason === 'TARGET_UNAVAILABLE') {
    return {
      pauseReason: 'TARGET_AUTH_UNAVAILABLE',
      errorCode: 'TARGET_AUTH_UNAVAILABLE',
      message:
        'Paused: no healthy target accounts are available for authentication. Run `tsubasa auth check` and resume.',
    };
  }
  const remainingEligible = getEligibleAccountsSync(poolId, Date.now(), excludedAccountIds);
  if (
    remainingEligible.length === 0 &&
    excludedReasons.size > 0 &&
    Array.from(excludedReasons.values()).every((r) => r === 'TARGET_AUTH_UNAVAILABLE')
  ) {
    return {
      pauseReason: 'TARGET_AUTH_UNAVAILABLE',
      errorCode: 'TARGET_AUTH_UNAVAILABLE',
      message:
        'Paused: all eligible target accounts failed authentication. Re-authorize accounts and resume.',
    };
  }
  return {
    pauseReason: 'TARGET_STORAGE_EXCEEDED',
    errorCode: 'TARGET_STORAGE_EXCEEDED',
    message: `Paused: ${err.message}. Add pool capacity or free space, then resume.`,
  };
}

interface PendingImportItem {
  id: string;
  sourceFileId: string | null;
  targetAccountId: string | null;
  sourceDriveFileId: string;
  shareScopeFolderId: string | null;
  destDriveFileId: string | null;
  attempts: number;
  destVirtualPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  expectedHash: string | null;
  transferMode: ImportDriveMode | null;
  rerouteCount?: number;
}

function mapUnpackablePlacementError(failureReason: PlacementFailureReason | null): {
  errorCode: string;
  pauseReason: string;
} {
  if (failureReason === 'DAILY_TRANSFER_CAP') {
    return { errorCode: 'DAILY_TRANSFER_CAP', pauseReason: 'DAILY_TRANSFER_CAP' };
  }
  if (failureReason === 'TARGET_UNAVAILABLE') {
    return { errorCode: 'TARGET_AUTH_UNAVAILABLE', pauseReason: 'TARGET_AUTH_UNAVAILABLE' };
  }
  return { errorCode: 'INSUFFICIENT_STORAGE', pauseReason: 'INSUFFICIENT_STORAGE' };
}

function pauseJobForUnpackableBatch(
  jobId: string,
  meta: ImportDriveJobMetadata,
  placement: ImportBatchPlacementResult
): ImportDriveJobResult {
  const { errorCode, pauseReason } = mapUnpackablePlacementError(placement.failureReason);
  const lastError = `Paused before transfer: ${placement.unplaceableCount} item(s) (${placement.unplaceableBytes} bytes) cannot be packed into eligible pool accounts (${errorCode}). Run 'tsubasa plan import-drive' to inspect pool capacity and placement.`;
  const pausedMeta: ImportDriveJobMetadata = {
    ...meta,
    phase: 'paused',
    errorCode,
    packingStrategy: placement.strategyUsed,
    unplaceableCount: placement.unplaceableCount,
    unplaceableBytes: placement.unplaceableBytes,
  };
  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET status = 'paused', pause_reason = ?, last_error = ?, metadata_json = ?, updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(pauseReason, lastError, JSON.stringify(pausedMeta), jobId);
  return readImportJobResult(jobId, false);
}

function runImportDriveJob(
  jobId: string,
  sourceAuth?: AcquiredSourceDriveClient,
  runOptions?: { interactive?: boolean; streamChunkSizeBytes?: number }
): Promise<ImportDriveJobResult> {
  const controller = new AbortController();
  const cleanupController = new AbortController();
  const control: ActiveImportJobControl = {
    promise: Promise.resolve() as unknown as Promise<ImportDriveJobResult>,
    controller,
    cleanupController,
    pauseRequested: false,
    pauseReason: null,
    cancelRequested: false,
  };

  activeImportJobs.set(jobId, control);

  const worker = executeImportDriveJobInternal(jobId, control, sourceAuth, runOptions)
    .catch((err) => {
      const code = err instanceof ImportDriveError ? err.code : null;
      updateJobMetadata(jobId, (meta) => ({
        ...meta,
        phase: 'failed',
        errorCode: code ?? meta.errorCode ?? null,
      }));
      sqlite
        .prepare(
          `UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch()
           WHERE id = ? AND kind = 'import_drive' AND status = 'running'`
        )
        .run(unwrapErrorMessage(err), jobId);
      throw err;
    })
    .finally(() => {
      if (activeImportJobs.get(jobId) === control) {
        activeImportJobs.delete(jobId);
      }
      cancelledImportJobs.delete(jobId);
    });

  control.promise = worker;
  return worker;
}

async function runDiscoveryAndPlacement(params: {
  jobId: string;
  poolId: number;
  meta: ImportDriveJobMetadata;
  sourceAuth: AcquiredSourceDriveClient;
  signal: AbortSignal;
}): Promise<{ meta: ImportDriveJobMetadata; placement: ImportBatchPlacementResult }> {
  const { jobId, poolId, meta, sourceAuth, signal } = params;

  const isRootTarget = await detectIsRootFolder(sourceAuth.drive, meta.sourceFolderId, signal);
  const discovered = await scanExternalDriveTree({
    drive: sourceAuth.drive,
    sourceFolderId: meta.sourceFolderId,
    isRootTarget,
    destBasePath: meta.destPath,
    poolId,
    requestedMode: meta.mode,
    conflictMode: meta.conflictMode,
    signal,
  });

  signal.throwIfAborted();

  updateJobMetadata(jobId, (current) => ({ ...current, phase: 'planning' }));

  const skipCounts = createEmptySkipReasonRecord();
  const skippedBytesByReason = createEmptySkipReasonRecord();
  let totalSkippedBytes = 0;
  let skippedCount = 0;
  let totalBytes = 0;
  const importableIndices: number[] = [];

  for (let i = 0; i < discovered.length; i++) {
    const item = discovered[i];
    if (item.skipReason) {
      skipCounts[item.skipReason] += 1;
      skippedBytesByReason[item.skipReason] += item.sizeBytes;
      totalSkippedBytes += item.sizeBytes;
      skippedCount += 1;
    } else {
      importableIndices.push(i);
      totalBytes += item.sizeBytes;
    }
  }

  const eligible = getEligibleAccountsSync(poolId);
  const placement = await planImportPlacement(
    importableIndices.map((idx) => ({
      virtualPath: discovered[idx].destVirtualPath,
      sizeBytes: discovered[idx].sizeBytes,
    })),
    eligible,
    poolId
  );

  const plannedAccountByDiscoveredIdx = new Map<number, string | null>();
  for (let i = 0; i < importableIndices.length; i++) {
    const decision = placement.decisionByInputIndex[i];
    plannedAccountByDiscoveredIdx.set(importableIndices[i], decision ? decision.accountId : null);
  }

  const updatedMeta: ImportDriveJobMetadata = {
    ...meta,
    isRootTarget,
    sourceEmail: sourceAuth.email ?? meta.sourceEmail,
    sourcePermissionId: sourceAuth.sourcePermissionId ?? meta.sourcePermissionId ?? null,
    phase: placement.canPack ? 'transferring' : 'paused',
    scanCompleted: true,
    skipCounts,
    skippedBytesByReason,
    totalSkippedBytes,
    packingStrategy: placement.strategyUsed,
    unplaceableCount: placement.unplaceableCount,
    unplaceableBytes: placement.unplaceableBytes,
  };

  sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM transfer_job_items WHERE job_id = ?').run(jobId);

    const insertItemStmt = sqlite.prepare(
      `INSERT INTO transfer_job_items (
        id, job_id, status, target_account_id, source_drive_file_id, source_parent_id,
        virtual_path, file_name, mime_type, size_bytes, transferred_bytes,
        expected_hash, transfer_mode, skip_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, unixepoch(), unixepoch())`
    );

    for (let i = 0; i < discovered.length; i++) {
      const item = discovered[i];
      insertItemStmt.run(
        randomUUID(),
        jobId,
        item.skipReason ? 'skipped' : 'pending',
        item.skipReason ? null : (plannedAccountByDiscoveredIdx.get(i) ?? null),
        item.id,
        item.shareScopeFolderId,
        item.destVirtualPath,
        item.name,
        item.mimeType,
        item.sizeBytes,
        item.md5Checksum,
        item.effectiveMode,
        item.skipReason
      );
    }

    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET total_items = ?, skipped_items = ?, total_bytes = ?, metadata_json = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(discovered.length, skippedCount, totalBytes, JSON.stringify(updatedMeta), jobId);
  }).immediate();

  return { meta: updatedMeta, placement };
}

async function planUnassignedPendingItems(
  jobId: string,
  poolId: number,
  pendingItems: PendingImportItem[],
  excludedAccountIds: ReadonlySet<string>
): Promise<ImportBatchPlacementResult | null> {
  const hasUnassigned = pendingItems.some(
    (item) => !item.targetAccountId && !item.destDriveFileId && item.attempts === 0
  );
  if (!hasUnassigned) {
    return null;
  }

  const rePlannable = pendingItems.filter((item) => !item.destDriveFileId && item.attempts === 0);
  if (rePlannable.length === 0) {
    return null;
  }

  const eligible = getEligibleAccountsSync(poolId, Date.now(), excludedAccountIds);
  const placement = await planImportPlacement(
    rePlannable.map((item) => ({ virtualPath: item.destVirtualPath, sizeBytes: item.sizeBytes })),
    eligible,
    poolId
  );

  const updateStmt = sqlite.prepare(
    'UPDATE transfer_job_items SET target_account_id = ?, updated_at = unixepoch() WHERE id = ?'
  );

  sqlite.transaction(() => {
    for (let i = 0; i < rePlannable.length; i++) {
      const decision = placement.decisionByInputIndex[i];
      rePlannable[i].targetAccountId = decision ? decision.accountId : null;
      updateStmt.run(decision ? decision.accountId : null, rePlannable[i].id);
    }
  }).immediate();

  return placement;
}

async function executeImportDriveJobInternal(
  jobId: string,
  control: ActiveImportJobControl,
  preAcquiredSourceAuth?: AcquiredSourceDriveClient,
  runOptions?: { interactive?: boolean; streamChunkSizeBytes?: number }
): Promise<ImportDriveJobResult> {
  const signal = control.controller.signal;
  const job = sqlite
    .prepare(
      `SELECT id, pool_id as poolId, conflict_policy as conflictPolicy, mode, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'import_drive'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        poolId: number | null;
        conflictPolicy: ImportDriveConflictMode;
        mode: ImportDriveMode | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Import job '${jobId}' not found`);
  }

  const rawMeta = parseJobMetadata(job.metadataJson);
  if (!rawMeta.sourceAuthPath || !rawMeta.sourceFolderId) {
    throw new Error(`Import job '${jobId}' is missing metadata_json`);
  }
  let meta: ImportDriveJobMetadata = {
    sourceFolderId: rawMeta.sourceFolderId,
    isRootTarget: Boolean(rawMeta.isRootTarget),
    destPath: rawMeta.destPath ?? '/',
    sourceAuthPath: rawMeta.sourceAuthPath,
    sourceScopeMode: rawMeta.sourceScopeMode ?? ((job.mode ?? rawMeta.mode) === 'stream' ? 'drive.readonly' : 'drive'),
    sourceEmail: rawMeta.sourceEmail ?? null,
    sourcePermissionId: rawMeta.sourcePermissionId ?? null,
    mode: job.mode ?? rawMeta.mode ?? 'copy',
    conflictMode: job.conflictPolicy ?? rawMeta.conflictMode ?? 'skip',
    homeDir: rawMeta.homeDir,
    noBrowser: rawMeta.noBrowser,
    phase: rawMeta.phase,
    scanCompleted: rawMeta.scanCompleted,
    errorCode: rawMeta.errorCode ?? null,
    retryAfterMs: rawMeta.retryAfterMs ?? null,
    idempotencyKey: rawMeta.idempotencyKey ?? null,
    requestFingerprint: rawMeta.requestFingerprint ?? null,
    skipCounts: rawMeta.skipCounts,
    skippedBytesByReason: rawMeta.skippedBytesByReason,
    totalSkippedBytes: rawMeta.totalSkippedBytes,
    copiedBytes: rawMeta.copiedBytes,
    streamedBytes: rawMeta.streamedBytes,
    warnings: Array.isArray(rawMeta.warnings) ? [...rawMeta.warnings] : [],
    sourceAncestryIds: rawMeta.sourceAncestryIds ?? null,
    packingStrategy: rawMeta.packingStrategy,
  };

  const poolId = job.poolId ?? 1;
  const sourceAuth =
    preAcquiredSourceAuth ??
    (await acquireSourceOAuthClient({
      credPath: meta.sourceAuthPath,
      scopeMode: meta.sourceScopeMode,
      noBrowser: meta.noBrowser,
      interactive: runOptions?.interactive,
      expectedSourcePermissionId: meta.sourcePermissionId,
      expectedEmail: meta.sourceEmail,
      signal,
      homeDir: meta.homeDir,
    }));

  if (
    (sourceAuth.sourcePermissionId && sourceAuth.sourcePermissionId !== meta.sourcePermissionId) ||
    (sourceAuth.email && sourceAuth.email !== meta.sourceEmail)
  ) {
    meta.sourcePermissionId = sourceAuth.sourcePermissionId ?? meta.sourcePermissionId ?? null;
    meta.sourceEmail = sourceAuth.email ?? meta.sourceEmail;
    updateJobMetadata(jobId, (current) => ({
      ...current,
      sourcePermissionId: meta.sourcePermissionId,
      sourceEmail: meta.sourceEmail,
    }));
  }

  let pausedReason: string | null = null;
  let pausedErrorCode: string | null = null;
  let pauseMessage: string | null = null;
  let retryAfterMs: number | null = null;
  let fatalError: string | null = null;
  let fatalErrorCode: string | null = null;
  const warnings = new Set<string>(meta.warnings ?? []);

  const existingItemCountRow = sqlite
    .prepare('SELECT COUNT(*) as cnt FROM transfer_job_items WHERE job_id = ?')
    .get(jobId) as { cnt: number };
  const needsScan =
    meta.scanCompleted === false ||
    (meta.phase === 'scanning' && Number(existingItemCountRow.cnt) === 0);

  if (needsScan) {
    try {
      const discoveredResult = await runDiscoveryAndPlacement({ jobId, poolId, meta, sourceAuth, signal });
      meta = discoveredResult.meta;
      if (!discoveredResult.placement.canPack) {
        return pauseJobForUnpackableBatch(jobId, meta, discoveredResult.placement);
      }
    } catch (scanErr) {
      if (control.cancelRequested || cancelledImportJobs.has(jobId)) {
        const finalMeta: ImportDriveJobMetadata = {
          ...meta,
          phase: 'cancelled',
          errorCode: null,
          warnings: Array.from(warnings),
        };
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET status = 'cancelled', pause_reason = NULL, last_error = NULL, metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(JSON.stringify(finalMeta), jobId);
        return readImportJobResult(jobId, false);
      }
      if (control.pauseRequested || signal.aborted) {
        const reason = control.pauseReason ?? 'USER_PAUSED';
        const finalMeta: ImportDriveJobMetadata = {
          ...meta,
          phase: 'paused',
          scanCompleted: false,
          errorCode: null,
          warnings: Array.from(warnings),
        };
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET status = 'paused', pause_reason = ?, last_error = NULL, metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(reason, JSON.stringify(finalMeta), jobId);
        return readImportJobResult(jobId, false);
      }

      const classified = classifyImportDriveError(scanErr, 'source');
      if (
        classified === 'SOURCE_AUTH_REQUIRED' ||
        classified === 'SOURCE_QUOTA_EXCEEDED' ||
        classified === 'DRIVE_RATE_LIMITED'
      ) {
        const msg = unwrapErrorMessage(scanErr);
        const finalMeta: ImportDriveJobMetadata = {
          ...meta,
          phase: 'paused',
          scanCompleted: false,
          errorCode: classified,
          retryAfterMs: extractRetryAfterMs(scanErr),
          warnings: Array.from(warnings),
        };
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET status = 'paused', pause_reason = ?, last_error = ?, metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(classified, msg, JSON.stringify(finalMeta), jobId);
        return readImportJobResult(jobId, false);
      }

      throw scanErr;
    }
  } else if (meta.phase !== 'transferring') {
    meta.phase = 'transferring';
    updateJobMetadata(jobId, (current) => ({ ...current, phase: 'transferring', errorCode: null }));
  }

  await revokeExternalImportJobShares(jobId, sourceAuth.drive);

  const accountEmailMap = new Map<string, string>();
  const allAccounts = sqlite.prepare('SELECT id, email FROM accounts').all() as Array<{ id: string; email: string }>;
  for (const acc of allAccounts) {
    accountEmailMap.set(acc.id, acc.email);
  }

  const pendingItems = sqlite
    .prepare(
      `SELECT id, source_file_id as sourceFileId, target_account_id as targetAccountId,
              source_drive_file_id as sourceDriveFileId, source_parent_id as shareScopeFolderId,
              dest_drive_file_id as destDriveFileId, attempts,
              virtual_path as destVirtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, expected_hash as expectedHash, transfer_mode as transferMode
       FROM transfer_job_items
       WHERE job_id = ? AND status IN ('pending', 'running')
       ORDER BY rowid ASC`
    )
    .all(jobId) as PendingImportItem[];

  const excludedAccountIds = new Set<string>();
  const excludedReasons = new Map<string, 'TARGET_AUTH_UNAVAILABLE' | 'TARGET_STORAGE_EXCEEDED'>();
  const resumePlacement = await planUnassignedPendingItems(jobId, poolId, pendingItems, excludedAccountIds);
  if (resumePlacement && !resumePlacement.canPack) {
    return pauseJobForUnpackableBatch(jobId, meta, resumePlacement);
  }

  const touchedAccounts = new Set<string>();
  let shareRevokeWarning: string | null = null;
  let stopScheduling = false;

  const checkExistingActiveFileStmt = sqlite.prepare(
    'SELECT id, account_id as accountId, drive_file_id as driveFileId, size_bytes as sizeBytes, hash FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkExistingFolderStmt = sqlite.prepare(
    'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );
  const checkOtherActiveJobItemPathStmt = sqlite.prepare(
    `SELECT 1 FROM transfer_job_items
     WHERE job_id = ? AND id != ? AND virtual_path = ? AND status IN ('pending', 'running', 'completed')
     LIMIT 1`
  );

  const allocateKeepBothPath = (destPath: string, currentItemId: string) =>
    allocateUniqueVirtualPath({
      targetDir: path.posix.dirname(destPath),
      baseName: path.posix.basename(destPath),
      kind: 'file',
      style: 'numbered',
      startCounter: 1,
      isTaken: (cand) =>
        Boolean(checkExistingActiveFileStmt.get(poolId, cand)) ||
        Boolean(checkExistingFolderStmt.get(poolId, cand)) ||
        Boolean(checkOtherActiveJobItemPathStmt.get(jobId, currentItemId, cand)),
    });

  const isStopRequested = () =>
    stopScheduling || control.cancelRequested || control.pauseRequested || cancelledImportJobs.has(jobId) || signal.aborted;

  const requestPause = (reason: string, errorCode: string, message: string, retryAfter?: number | null) => {
    if (!pausedReason) {
      pausedReason = reason;
      pausedErrorCode = errorCode;
      pauseMessage = message;
      retryAfterMs = retryAfter ?? null;
    }
    stopScheduling = true;
  };

  const requestFatalStop = (errorCode: string, message: string) => {
    if (!fatalErrorCode) {
      fatalErrorCode = errorCode;
    }
    fatalError = fatalError ?? message;
    stopScheduling = true;
  };

  const queue: PendingImportItem[] = [...pendingItems];
  const deferredBusyItems: PendingImportItem[] = [];
  const inFlightTargetAccounts = new Set<string>();
  const sharedPairs = new Set<string>();
  const inFlightBySharePair = new Map<string, number>();
  let inFlightStreamCount = 0;

  const isItemStreamMode = (item: PendingImportItem): boolean =>
    meta.mode === 'stream' || item.transferMode === 'stream' || !item.shareScopeFolderId;

  const hasRemainingQueuedCopyForSharePair = (folderId: string, accountId: string): boolean => {
    const matches = (queuedItem: PendingImportItem) =>
      !isItemStreamMode(queuedItem) &&
      queuedItem.shareScopeFolderId === folderId &&
      queuedItem.targetAccountId === accountId;
    return queue.some(matches) || deferredBusyItems.some(matches);
  };

  const maxConcurrency = meta.mode === 'stream' ? 1 : IMPORT_COPY_CONCURRENCY;
  const maxReroutesPerItem = Math.max(allAccounts.length + 1, 4);

  const recovery = await prepareCopyRecovery(pendingItems, poolId);

  const processItem = async (
    item: PendingImportItem,
    reservedTarget: { accountId: string; release: CapacityRelease } | null,
    adoptedCopy: {
      id: string;
      size: number | null;
      md5Checksum: string | null;
      streamedMd5?: string;
      streamedBytes?: number;
    } | null,
    initialAssignedAccountId: string | null,
    onAccountSwap: (nextAccountId: string) => void
  ): Promise<boolean> => {
    let releaseCapacity: CapacityRelease | undefined = reservedTarget?.release;
    let targetAccountId: string | null = reservedTarget?.accountId ?? null;
    let usedSharePair: string | null = null;
    let usedShareFolderId: string | null = null;
    let deferred = false;

    const resetItemToPending = (clearTarget = false) => {
      if (clearTarget) {
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET status = 'pending', target_account_id = NULL, dest_drive_file_id = NULL,
                 verified_hash = NULL, verified_hash_source = NULL, last_error = NULL, updated_at = unixepoch()
             WHERE id = ? AND status != 'completed'`
          )
          .run(item.id);
      } else {
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET status = 'pending', verified_hash = NULL, verified_hash_source = NULL,
                 last_error = NULL, updated_at = unixepoch()
             WHERE id = ? AND status != 'completed'`
          )
          .run(item.id);
      }
    };

    try {
      if (isStopRequested()) {
        return false;
      }

      let currentDestVirtualPath = item.destVirtualPath;

      const existingActive = checkExistingActiveFileStmt.get(poolId, currentDestVirtualPath) as
        | { id: string; accountId: string; driveFileId: string; sizeBytes: number; hash: string | null }
        | undefined;

      if (existingActive) {
        if (meta.conflictMode === 'skip') {
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'skipped', dest_drive_file_id = NULL, verified_hash = NULL,
                     verified_hash_source = NULL, skip_reason = 'skipped_conflict', updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(item.id);
            incrementTransferJobProgress(jobId, { skippedDelta: 1 });
          }).immediate();
          return false;
        }
        if (meta.conflictMode === 'reject') {
          const msg = `Destination path already exists: ${currentDestVirtualPath}`;
          fatalError = fatalError ?? msg;
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'failed', dest_drive_file_id = NULL, verified_hash = NULL,
                     verified_hash_source = NULL, last_error = ?, updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(msg, item.id);
            incrementTransferJobProgress(jobId, { failedDelta: 1 });
          }).immediate();
          return false;
        }
        if (meta.conflictMode === 'keep_both') {
          currentDestVirtualPath = allocateKeepBothPath(currentDestVirtualPath, item.id);
          item.destVirtualPath = currentDestVirtualPath;
          item.fileName = path.posix.basename(currentDestVirtualPath);
          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET virtual_path = ?, file_name = ?, updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(currentDestVirtualPath, item.fileName, item.id);
        }
      }

      const fileId = item.sourceFileId ?? randomUUID();
      item.sourceFileId = fileId;
      const destParentDir = path.posix.dirname(currentDestVirtualPath);
      const destFileName = path.posix.basename(currentDestVirtualPath);
      const importItemKey = computeImportItemKey(jobId, item.id);
      const previousAccountId = item.destDriveFileId || item.attempts > 0 ? item.targetAccountId : null;

      let transferred = adoptedCopy;
      if (!transferred && previousAccountId && !excludedAccountIds.has(previousAccountId)) {
        transferred = await findOrVerifyExistingRemoteCopy({
          targetAccountId: previousAccountId,
          targetPoolId: poolId,
          parentDir: destParentDir,
          virtualId: fileId,
          importItemKey,
          existingDestDriveFileId: item.destDriveFileId,
          previousAttempts: item.attempts,
          expectedSizeBytes: item.sizeBytes,
          expectedHash: item.expectedHash,
          expectedTrashed: false,
          requireObservedMetadata: true,
          signal,
          contextLabel: 'Import',
        });
      }

      const adopted = Boolean(transferred);
      if (transferred && previousAccountId) {
        releaseCapacity?.();
        releaseCapacity = undefined;
        targetAccountId = previousAccountId;
      } else if (!targetAccountId) {
        recovery.releaseItem(item.id);
        const busyOtherAccounts = new Set<string>(excludedAccountIds);
        for (const inFlightId of inFlightTargetAccounts) {
          if (inFlightId !== initialAssignedAccountId) {
            busyOtherAccounts.add(inFlightId);
          }
        }
        let reserved: { accountId: string; release: CapacityRelease };
        try {
          reserved = reserveImportTarget(
            item.targetAccountId,
            currentDestVirtualPath,
            item.sizeBytes,
            poolId,
            busyOtherAccounts
          );
        } catch (reserveErr) {
          if (
            reserveErr instanceof InsufficientStorageError &&
            inFlightTargetAccounts.size > (initialAssignedAccountId ? 1 : 0)
          ) {
            const clearingStaleTarget = Boolean(
              item.targetAccountId &&
                (excludedAccountIds.has(item.targetAccountId) || item.targetAccountId === initialAssignedAccountId)
            );
            if (clearingStaleTarget) {
              item.targetAccountId = null;
            }
            resetItemToPending(clearingStaleTarget);
            deferredBusyItems.push(item);
            deferred = true;
            return true;
          }
          throw reserveErr;
        }
        targetAccountId = reserved.accountId;
        releaseCapacity = reserved.release;
        if (targetAccountId !== initialAssignedAccountId) {
          onAccountSwap(targetAccountId);
        }
      } else {
        recovery.releaseItem(item.id);
      }

      if (isStopRequested()) {
        return false;
      }

      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET status = 'running', source_file_id = ?, target_account_id = ?, dest_drive_file_id = ?,
               verified_hash = NULL, verified_hash_source = NULL,
               attempts = attempts + 1, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(fileId, targetAccountId, transferred?.id ?? null, item.id);
      item.attempts += 1;

      const driveTarget = getDriveClient(targetAccountId);
      const useStream = isItemStreamMode(item);

      if (!transferred) {
        const targetRootFolderId = await getAccountRootFolderId(targetAccountId);
        const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
          driveTarget,
          targetRootFolderId,
          destParentDir
        );

        const appProperties = {
          ...buildTsubasaAppProperties({
            virtualId: fileId,
            checksum: item.expectedHash ?? undefined,
            includeChecksum: Boolean(item.expectedHash),
          }),
          tsubasa_import_item_key: importItemKey,
        };

        if (!useStream && item.shareScopeFolderId) {
          const targetEmail = accountEmailMap.get(targetAccountId);
          if (!targetEmail) {
            throw new ImportDriveError(
              'TARGET_AUTH_UNAVAILABLE',
              `Target account '${targetAccountId}' is missing an email address for Drive sharing.`
            );
          }

          try {
            await ensureExternalFolderShareForJob({
              jobId,
              sourceDrive: sourceAuth.drive,
              sourceFolderId: item.shareScopeFolderId,
              targetAccountId,
              targetAccountEmail: targetEmail,
              signal,
              retrySharingRateLimit: true,
            });
          } catch (shareErr) {
            if (isStopRequested() || signal.aborted) {
              resetItemToPending(false);
              return false;
            }
            const shareCode = classifyImportDriveError(shareErr, 'share');
            const status = getDriveErrorStatus(shareErr);
            if (shareCode === 'SHARING_RATE_LIMIT_EXCEEDED') {
              resetItemToPending(false);
              requestPause(
                'SHARE_RATE_LIMITED',
                'SHARE_RATE_LIMITED',
                'Paused: Google Drive sharing rate limit exceeded. Resume later with `tsubasa job resume`.',
                extractRetryAfterMs(shareErr)
              );
              return false;
            }
            if (shareCode === 'STREAM_FALLBACK_REQUIRED' || (status === 403 && !shareCode)) {
              const msg = `Google Drive denied sharing folder ${item.shareScopeFolderId} in copy mode (${unwrapErrorMessage(shareErr)}). Re-run with --mode stream to transfer via local streaming.`;
              sqlite.transaction(() => {
                sqlite
                  .prepare(
                    `UPDATE transfer_job_items
                     SET status = 'failed', verified_hash = NULL, verified_hash_source = NULL, last_error = ?, updated_at = unixepoch()
                     WHERE id = ?`
                  )
                  .run(msg, item.id);
                incrementTransferJobProgress(jobId, { failedDelta: 1 });
              }).immediate();
              requestFatalStop('STREAM_FALLBACK_REQUIRED', msg);
              return false;
            }
            if (
              shareCode === 'SOURCE_AUTH_REQUIRED' ||
              shareCode === 'SOURCE_QUOTA_EXCEEDED' ||
              shareCode === 'DRIVE_RATE_LIMITED'
            ) {
              resetItemToPending(false);
              requestPause(
                shareCode,
                shareCode,
                `Paused: ${unwrapErrorMessage(shareErr)}`,
                extractRetryAfterMs(shareErr)
              );
              return false;
            }
            throw shareErr;
          }

          usedShareFolderId = item.shareScopeFolderId;
          usedSharePair = `${item.shareScopeFolderId}\0${targetAccountId}`;
          sharedPairs.add(usedSharePair);
          inFlightBySharePair.set(usedSharePair, (inFlightBySharePair.get(usedSharePair) ?? 0) + 1);
        }

        if (isStopRequested()) {
          resetItemToPending(false);
          return false;
        }

        if (useStream) {
          transferred = await streamExternalFileToTarget({
            sourceAuth,
            sourceDriveFileId: item.sourceDriveFileId,
            targetAccountId,
            poolId,
            targetRemoteFolderId,
            destFileName,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            appProperties,
            chunkSizeBytes: runOptions?.streamChunkSizeBytes,
            signal,
          });
        } else {
          transferred = await copyDriveFileWithAclRetry({
            driveTarget,
            sourceDriveFileId: item.sourceDriveFileId,
            targetRemoteFolderId,
            destFileName,
            appProperties,
            supportsAllDrives: true,
            backoffMs: EXTERNAL_ACL_PROPAGATION_BACKOFF_MS,
            signal,
            findExistingBeforeRetry: () =>
              findOrVerifyExistingRemoteCopy({
                targetAccountId: targetAccountId!,
                targetPoolId: poolId,
                parentDir: destParentDir,
                virtualId: fileId,
                importItemKey,
                targetRemoteFolderId,
                existingDestDriveFileId: null,
                previousAttempts: 1,
                expectedSizeBytes: item.sizeBytes,
                expectedHash: item.expectedHash,
                expectedTrashed: false,
                requireObservedMetadata: true,
                signal,
                contextLabel: 'Import ambiguous retry dedupe',
              }),
            cleanupDuplicatesAfterRetry: async (keepDriveFileId: string) => {
              const escapedParent = targetRemoteFolderId.replace(/'/g, "\\'");
              const escapedKey = importItemKey.replace(/'/g, "\\'");
              const listRes = await withDriveRetry(
                () =>
                  driveTarget.files.list(
                    {
                      q: `'${escapedParent}' in parents and appProperties has { key='tsubasa_import_item_key' and value='${escapedKey}' } and trashed = false`,
                      spaces: 'drive',
                      fields: 'files(id)',
                      pageSize: 10,
                      supportsAllDrives: false,
                    },
                    { signal }
                  ),
                { signal, label: 'importDrive.cleanupDuplicatesAfterRetry' }
              );
              for (const dup of listRes.data.files ?? []) {
                if (dup.id && dup.id !== keepDriveFileId) {
                  await cleanupUnreferencedJobCopy(driveTarget, {
                    accountId: targetAccountId!,
                    poolId,
                    fileId,
                    driveFileId: dup.id,
                    contextLabel: 'import ambiguous post-retry duplicate cleanup',
                  });
                }
              }
            },
          });
        }

        const expectedMd5 = normalizeMd5(item.expectedHash) ?? transferred.streamedMd5 ?? null;
        const actualSize = transferred.size ?? transferred.streamedBytes ?? null;
        const uploadedBytes = transferred.streamedBytes ?? actualSize ?? item.sizeBytes;
        recordJobCopy(targetAccountId, poolId, transferred.id, uploadedBytes);
        releaseCapacity?.accountForLoggedBytes(uploadedBytes);

        if (
          !isCopiedFileIntegrityValid({
            expectedSizeBytes: item.sizeBytes,
            expectedHash: expectedMd5,
            actualSize,
            actualMd5: transferred.md5Checksum,
            requireObservedMetadata: true,
          })
        ) {
          await cleanupUnreferencedJobCopy(driveTarget, {
            accountId: targetAccountId,
            poolId,
            fileId,
            driveFileId: transferred.id,
            contextLabel: 'import verification cleanup',
          });
          throw new Error(
            `Import verification failed for "${currentDestVirtualPath}": expected md5=${expectedMd5} size=${item.sizeBytes}, got md5=${transferred.md5Checksum} size=${actualSize}`
          );
        }
      }

      if (control.cancelRequested || control.pauseRequested || cancelledImportJobs.has(jobId) || signal.aborted) {
        if (!adopted) {
          await cleanupUnreferencedJobCopy(driveTarget, {
            accountId: targetAccountId,
            poolId,
            fileId,
            driveFileId: transferred.id,
            contextLabel: 'import pre-commit abort cleanup',
          });
          resetItemToPending(false);
          sqlite
            .prepare(
              'UPDATE transfer_job_items SET dest_drive_file_id = NULL, verified_hash = NULL, verified_hash_source = NULL, updated_at = unixepoch() WHERE id = ?'
            )
            .run(item.id);
        } else {
          resetItemToPending(false);
        }
        return false;
      }

      const expectedMd5 = normalizeMd5(item.expectedHash) ?? transferred.streamedMd5 ?? null;
      const resolvedHash = transferred.md5Checksum ?? expectedMd5;
      const { verifiedHash, verifiedHashSource } = resolveObservedVerifiedHash(transferred.md5Checksum);

      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET dest_drive_file_id = ?, verified_hash = ?, verified_hash_source = ?, transfer_mode = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(transferred.id, verifiedHash, verifiedHashSource, useStream ? 'stream' : 'copy', item.id);

      type ImportCommitOutcome =
        | { kind: 'committed' }
        | { kind: 'skipped' }
        | { kind: 'aborted' }
        | { kind: 'conflict_error'; message: string };

      const commitOutcome = sqlite.transaction((): ImportCommitOutcome => {
        if (control.cancelRequested || control.pauseRequested || cancelledImportJobs.has(jobId) || signal.aborted) {
          return { kind: 'aborted' };
        }
        assertJobCopyAvailable(targetAccountId!, poolId, transferred!.id);
        let finalDestPath = currentDestVirtualPath;
        let finalDestFileName = destFileName;

        const existingFolder = checkExistingFolderStmt.get(poolId, finalDestPath);
        if (existingFolder) {
          return {
            kind: 'conflict_error',
            message: `Destination folder already exists at "${finalDestPath}"`,
          };
        }

        const oldActive = checkExistingActiveFileStmt.get(poolId, finalDestPath) as
          | { id: string; accountId: string; driveFileId: string; sizeBytes: number; hash: string | null }
          | undefined;

        if (oldActive) {
          if (meta.conflictMode === 'skip') {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'skipped', dest_drive_file_id = NULL, verified_hash = NULL, verified_hash_source = NULL,
                     skip_reason = 'skipped_conflict', updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(item.id);
            incrementTransferJobProgress(jobId, { skippedDelta: 1 });
            return { kind: 'skipped' };
          }
          if (meta.conflictMode === 'reject') {
            return {
              kind: 'conflict_error',
              message: `Destination path already exists: ${finalDestPath}`,
            };
          }
          if (meta.conflictMode === 'keep_both') {
            finalDestPath = allocateKeepBothPath(finalDestPath, item.id);
            finalDestFileName = path.posix.basename(finalDestPath);
            enqueueDriveOutbox([
              {
                accountId: targetAccountId!,
                poolId,
                opType: 'file_rename',
                driveFileId: transferred!.id,
                payload: {
                  fileId,
                  driveFileId: transferred!.id,
                  newName: finalDestFileName,
                  newVirtualPath: finalDestPath,
                },
              },
            ]);
          } else if (oldActive.driveFileId !== transferred!.id) {
            enqueueDriveOutbox([
              {
                accountId: oldActive.accountId,
                poolId,
                opType: 'file_delete',
                driveFileId: oldActive.driveFileId,
                payload: { fileId: oldActive.id, driveFileId: oldActive.driveFileId },
              },
            ]);
          }
        }

        const finalParentDir = path.posix.dirname(finalDestPath);
        try {
          assertFolderPathNotOccupiedByFile(finalParentDir, poolId);
        } catch (conflictErr) {
          return {
            kind: 'conflict_error',
            message: unwrapErrorMessage(conflictErr),
          };
        }

        const destFolderId =
          finalParentDir === '/' || finalParentDir === '.' ? null : formatFolderId(poolId, finalParentDir);
        ensureLocalParentFolders(finalDestPath, poolId);
        displaceTrashedFileAtPath(poolId, finalDestPath, { appendShortId: true });

        sqlite
          .prepare(
            `INSERT INTO files (
              id, pool_id, virtual_path, name, size_bytes, mime_type, hash,
              account_id, drive_file_id, folder_id, is_trashed, trashed_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, unixepoch(), unixepoch())
            ON CONFLICT(pool_id, virtual_path) DO UPDATE SET
              id = excluded.id,
              name = excluded.name,
              size_bytes = excluded.size_bytes,
              mime_type = excluded.mime_type,
              hash = excluded.hash,
              account_id = excluded.account_id,
              drive_file_id = excluded.drive_file_id,
              folder_id = excluded.folder_id,
              is_trashed = 0,
              trashed_at = NULL,
              updated_at = unixepoch()`
          )
          .run(
            fileId,
            poolId,
            finalDestPath,
            finalDestFileName,
            item.sizeBytes,
            item.mimeType,
            resolvedHash,
            targetAccountId,
            transferred!.id,
            destFolderId
          );

        if (oldActive && meta.conflictMode === 'replace' && oldActive.driveFileId !== transferred!.id) {
          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
            )
            .run(oldActive.sizeBytes, oldActive.accountId);
        }
        const quotaDelta = adopted
          ? recovery.consumeAdoptedQuotaDelta(targetAccountId!, item.id, item.sizeBytes)
          : item.sizeBytes;
        if (quotaDelta > 0) {
          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
            )
            .run(quotaDelta, targetAccountId);
        }

        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET status = 'completed',
                 virtual_path = ?,
                 file_name = ?,
                 dest_drive_file_id = ?,
                 verified_hash = ?,
                 verified_hash_source = ?,
                 transferred_bytes = ?,
                 transfer_mode = ?,
                 last_error = NULL,
                 updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(
            finalDestPath,
            finalDestFileName,
            transferred!.id,
            verifiedHash,
            verifiedHashSource,
            item.sizeBytes,
            useStream ? 'stream' : 'copy',
            item.id
          );

        incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: item.sizeBytes });
        return { kind: 'committed' };
      }).immediate();

      if (commitOutcome.kind === 'aborted') {
        if (!adopted) {
          await cleanupUnreferencedJobCopy(driveTarget, {
            accountId: targetAccountId,
            poolId,
            fileId,
            driveFileId: transferred.id,
            contextLabel: 'import pre-commit abort cleanup',
          });
          sqlite
            .prepare(
              'UPDATE transfer_job_items SET dest_drive_file_id = NULL, verified_hash = NULL, verified_hash_source = NULL, updated_at = unixepoch() WHERE id = ?'
            )
            .run(item.id);
        }
        resetItemToPending(false);
        return false;
      }

      if (commitOutcome.kind === 'skipped') {
        await cleanupUnreferencedJobCopy(driveTarget, {
          accountId: targetAccountId,
          poolId,
          fileId,
          driveFileId: transferred.id,
          contextLabel: 'import skip conflict cleanup',
        });
        return false;
      }

      if (commitOutcome.kind === 'conflict_error') {
        await cleanupUnreferencedJobCopy(driveTarget, {
          accountId: targetAccountId,
          poolId,
          fileId,
          driveFileId: transferred.id,
          contextLabel: 'import reject conflict cleanup',
        });
        sqlite
          .prepare(
            `UPDATE transfer_job_items SET dest_drive_file_id = NULL, verified_hash = NULL, verified_hash_source = NULL, updated_at = unixepoch() WHERE id = ?`
          )
          .run(item.id);
        throw new ItemConflictError(commitOutcome.message);
      }

      bumpPoolRevision(poolId);
      invalidatePooledStorageOverview(poolId);
      touchedAccounts.add(targetAccountId);
      return false;
    } catch (err) {
      if (control.cancelRequested || control.pauseRequested || cancelledImportJobs.has(jobId) || signal.aborted) {
        resetItemToPending(false);
        return deferred;
      }

      if (err instanceof InsufficientStorageError) {
        resetItemToPending(false);
        const pauseInfo = classifyPlacementPause(err, poolId, excludedAccountIds, excludedReasons);
        requestPause(pauseInfo.pauseReason, pauseInfo.errorCode, pauseInfo.message);
        return false;
      }

      const classified =
        err instanceof ImportDriveError ? err.code : classifyImportDriveError(err, 'target');

      if (
        (classified === 'TARGET_AUTH_UNAVAILABLE' || classified === 'TARGET_STORAGE_EXCEEDED') &&
        targetAccountId
      ) {
        excludedAccountIds.add(targetAccountId);
        excludedReasons.set(targetAccountId, classified);

        if (classified === 'TARGET_AUTH_UNAVAILABLE') {
          await markAccountSyncError(targetAccountId, err).catch(() => {});
          warnings.add(`Excluded target account ${targetAccountId} after authentication error.`);
        } else {
          await refreshAccountLiveQuota(targetAccountId).catch(() => {});
          warnings.add(`Excluded target account ${targetAccountId} after storageQuotaExceeded.`);
        }

        const reroutes = (item.rerouteCount ?? 0) + 1;
        item.rerouteCount = reroutes;
        item.targetAccountId = null;
        resetItemToPending(true);

        if (reroutes <= maxReroutesPerItem && getEligibleAccountsSync(poolId, Date.now(), excludedAccountIds).length > 0) {
          queue.unshift(item);
        } else {
          requestPause(
            classified,
            classified,
            classified === 'TARGET_AUTH_UNAVAILABLE'
              ? 'Paused: no healthy target accounts remain after authentication errors.'
              : 'Paused: no target accounts with remaining Drive storage remain.'
          );
        }
        return false;
      }

      if (classified === 'STREAM_FALLBACK_REQUIRED' && meta.mode === 'copy') {
        const msg = `Google Drive denied server-side copy for "${item.destVirtualPath}" (${unwrapErrorMessage(err)}). Re-run with --mode stream to transfer via local streaming.`;
        sqlite.transaction(() => {
          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET status = 'failed', verified_hash = NULL, verified_hash_source = NULL, last_error = ?, updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }).immediate();
        requestFatalStop('STREAM_FALLBACK_REQUIRED', msg);
        return false;
      }

      if (
        classified === 'SOURCE_QUOTA_EXCEEDED' ||
        classified === 'DRIVE_RATE_LIMITED' ||
        classified === 'SOURCE_AUTH_REQUIRED'
      ) {
        resetItemToPending(false);
        requestPause(
          classified,
          classified,
          `Paused: ${unwrapErrorMessage(err)}`,
          extractRetryAfterMs(err)
        );
        return false;
      }

      const msg = unwrapErrorMessage(err);
      fatalError = fatalError ?? msg;
      sqlite.transaction(() => {
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET status = 'failed', verified_hash = NULL, verified_hash_source = NULL, last_error = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(msg, item.id);
        incrementTransferJobProgress(jobId, { failedDelta: 1 });
      }).immediate();
      return false;
    } finally {
      recovery.releaseItem(item.id);
      releaseCapacity?.();

      if (usedSharePair && usedShareFolderId && targetAccountId) {
        const nextCount = Math.max(0, (inFlightBySharePair.get(usedSharePair) ?? 1) - 1);
        if (nextCount === 0) {
          inFlightBySharePair.delete(usedSharePair);
          if (
            sharedPairs.has(usedSharePair) &&
            !hasRemainingQueuedCopyForSharePair(usedShareFolderId, targetAccountId)
          ) {
            const revokeRes = await revokeExternalImportJobSharesForTarget({
              jobId,
              sourceDrive: sourceAuth.drive,
              targetAccountId,
              sourceFolderId: usedShareFolderId,
              signal: control.cleanupController.signal,
            });
            if (revokeRes.failedCount === 0) {
              sharedPairs.delete(usedSharePair);
            }
          }
        } else {
          inFlightBySharePair.set(usedSharePair, nextCount);
        }
      }
    }
  };

  try {
    const activeWorkers = new Set<Promise<boolean>>();

    const pickNextRunnableItem = (): {
      item: PendingImportItem;
      reserved: { accountId: string; release: CapacityRelease } | null;
      assignedAccountId: string | null;
      isStream: boolean;
    } | null => {
      for (let i = 0; i < queue.length; i++) {
        const candidate = queue[i];
        const streamItem = isItemStreamMode(candidate);
        if (streamItem && inFlightStreamCount > 0) {
          continue;
        }

        const plannedId = candidate.targetAccountId;
        const canUsePlanned = Boolean(plannedId && !excludedAccountIds.has(plannedId));
        if (canUsePlanned && plannedId) {
          if (inFlightTargetAccounts.has(plannedId)) {
            continue;
          }
          if (candidate.destDriveFileId || candidate.attempts > 0) {
            queue.splice(i, 1);
            return { item: candidate, reserved: null, assignedAccountId: plannedId, isStream: streamItem };
          }
          try {
            const reserved = reserveImportTarget(
              plannedId,
              candidate.destVirtualPath,
              candidate.sizeBytes,
              poolId,
              new Set([...excludedAccountIds, ...inFlightTargetAccounts])
            );
            queue.splice(i, 1);
            return {
              item: candidate,
              reserved,
              assignedAccountId: reserved.accountId,
              isStream: streamItem,
            };
          } catch (err) {
            if (err instanceof InsufficientStorageError) {
              if (inFlightTargetAccounts.size > 0) {
                continue;
              }
              const pauseInfo = classifyPlacementPause(err, poolId, excludedAccountIds, excludedReasons);
              requestPause(pauseInfo.pauseReason, pauseInfo.errorCode, pauseInfo.message);
              return null;
            }
            queue.splice(i, 1);
            return { item: candidate, reserved: null, assignedAccountId: null, isStream: streamItem };
          }
        }

        try {
          const reserved = reserveImportTarget(
            null,
            candidate.destVirtualPath,
            candidate.sizeBytes,
            poolId,
            new Set([...excludedAccountIds, ...inFlightTargetAccounts])
          );
          queue.splice(i, 1);
          return {
            item: candidate,
            reserved,
            assignedAccountId: reserved.accountId,
            isStream: streamItem,
          };
        } catch (err) {
          if (err instanceof InsufficientStorageError) {
            if (inFlightTargetAccounts.size > 0) {
              continue;
            }
            const pauseInfo = classifyPlacementPause(err, poolId, excludedAccountIds, excludedReasons);
            requestPause(pauseInfo.pauseReason, pauseInfo.errorCode, pauseInfo.message);
            return null;
          }
          queue.splice(i, 1);
          return { item: candidate, reserved: null, assignedAccountId: null, isStream: streamItem };
        }
      }
      return null;
    };

    while (!isStopRequested() && (queue.length > 0 || deferredBusyItems.length > 0 || activeWorkers.size > 0)) {
      while (!isStopRequested() && activeWorkers.size < maxConcurrency && queue.length > 0) {
        const picked = pickNextRunnableItem();
        if (!picked) {
          break;
        }
        const { item, reserved, assignedAccountId, isStream } = picked;
        let trackedAccountId = assignedAccountId;
        if (trackedAccountId) {
          inFlightTargetAccounts.add(trackedAccountId);
        }
        if (isStream) {
          inFlightStreamCount += 1;
        }

        const task = processItem(item, reserved, null, trackedAccountId, (nextAccountId) => {
          if (trackedAccountId) {
            inFlightTargetAccounts.delete(trackedAccountId);
          }
          trackedAccountId = nextAccountId;
          inFlightTargetAccounts.add(nextAccountId);
        }).finally(() => {
          if (trackedAccountId) {
            inFlightTargetAccounts.delete(trackedAccountId);
          }
          if (isStream) {
            inFlightStreamCount = Math.max(0, inFlightStreamCount - 1);
          }
          activeWorkers.delete(task);
        });
        activeWorkers.add(task);
      }

      if (activeWorkers.size === 0) {
        if (deferredBusyItems.length > 0) {
          queue.push(...deferredBusyItems.splice(0, deferredBusyItems.length));
          continue;
        }
        break;
      }
      const settledWasDeferred = await Promise.race(activeWorkers);
      if (!settledWasDeferred && deferredBusyItems.length > 0) {
        queue.push(...deferredBusyItems.splice(0, deferredBusyItems.length));
      }
    }

    if (activeWorkers.size > 0) {
      await Promise.allSettled(activeWorkers);
    }
  } finally {
    recovery.releaseAll();
    const cleanupSignal = control.cleanupController.signal;
    await awaitOwnedAclMutations(jobId, sourceAuth.drive, cleanupSignal);
    if (countActiveJobShares(jobId) > 0) {
      updateJobMetadata(jobId, (current) => ({ ...current, phase: 'revoking_shares' }));
    }
    await revokeExternalImportJobShares(jobId, sourceAuth.drive, cleanupSignal);
    const remainingShares = countActiveJobShares(jobId);
    if (remainingShares > 0) {
      shareRevokeWarning = `${remainingShares} ${SHARE_WARNING_FRAGMENT}.`;
      warnings.add(shareRevokeWarning);
    }
    bumpPoolRevision(poolId);
    invalidatePooledStorageOverview(poolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);
  const modeBytes = readModeTransferBytes(jobId);
  const remainingActiveShares = countActiveJobShares(jobId);

  const buildFinalMetadata = (
    phase: ImportDrivePhase,
    errorCode: string | null,
    extra?: Partial<ImportDriveJobMetadata>
  ): string =>
    JSON.stringify({
      ...meta,
      phase,
      errorCode,
      retryAfterMs,
      copiedBytes: modeBytes.copiedBytes,
      streamedBytes: modeBytes.streamedBytes,
      warnings: Array.from(warnings),
      ...extra,
    });

  if (control.cancelRequested || cancelledImportJobs.has(jobId)) {
    cancelledImportJobs.delete(jobId);
    const cancelError = shareRevokeWarning ? `Cancelled, but ${shareRevokeWarning}` : null;
    const cancelCode = remainingActiveShares > 0 ? 'SHARES_NOT_REVOKED' : null;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('pending', 'running')`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'cancelled', pause_reason = NULL, last_error = ?, metadata_json = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(cancelError, buildFinalMetadata('cancelled', cancelCode), jobId);
    }).immediate();
  } else if (control.pauseRequested) {
    const reason = control.pauseReason ?? 'USER_PAUSED';
    const pauseCode = remainingActiveShares > 0 ? 'SHARES_NOT_REVOKED' : null;
    const pauseErr = shareRevokeWarning ?? null;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'pending', updated_at = unixepoch()
           WHERE job_id = ? AND status = 'running'`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'paused', pause_reason = ?, last_error = ?, metadata_json = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(reason, pauseErr, buildFinalMetadata('paused', pauseCode), jobId);
    }).immediate();
  } else if (pausedReason) {
    const combinedPause = shareRevokeWarning ? `${pauseMessage} (${shareRevokeWarning})` : pauseMessage;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'pending', updated_at = unixepoch()
           WHERE job_id = ? AND status = 'running'`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'paused', pause_reason = ?, last_error = ?, metadata_json = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(pausedReason, combinedPause, buildFinalMetadata('paused', pausedErrorCode), jobId);
    }).immediate();
  } else if (finalCounts.failed > 0 || fatalErrorCode) {
    const errSummary = fatalError ?? `${finalCounts.failed} import item(s) failed`;
    const combinedErr = shareRevokeWarning ? `${errSummary} (${shareRevokeWarning})` : errSummary;
    const finalErrCode = fatalErrorCode ?? (remainingActiveShares > 0 ? 'SHARES_NOT_REVOKED' : null);
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'failed', pause_reason = NULL, last_error = ?, metadata_json = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(combinedErr, buildFinalMetadata('failed', finalErrCode), jobId);
  } else {
    const completionCode = remainingActiveShares > 0 ? 'SHARES_NOT_REVOKED' : null;
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'completed', pause_reason = NULL, last_error = ?, metadata_json = ?, completed_at = unixepoch(), updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(shareRevokeWarning, buildFinalMetadata('completed', completionCode), jobId);
  }

  return readImportJobResult(jobId, false);
}

function findJobByIdempotencyKey(idempotencyKey: string): { id: string; metadataJson: string | null } | undefined {
  return sqlite
    .prepare(
      `SELECT id, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE kind = 'import_drive' AND json_extract(metadata_json, '$.idempotencyKey') = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(idempotencyKey) as { id: string; metadataJson: string | null } | undefined;
}

async function assertNoOverlappingImportJobs(params: {
  excludeJobId?: string;
  poolId: number;
  destPath: string;
  sourceFolderId: string;
  sourceAuth: AcquiredSourceDriveClient;
  resolvedSourceAuthPath: string;
  includePaused: boolean;
  signal?: AbortSignal;
}): Promise<string[] | null> {
  const statusClause = params.includePaused ? "status IN ('running', 'paused')" : "status = 'running'";
  const rows = (
    params.excludeJobId
      ? sqlite
          .prepare(
            `SELECT id, status, pool_id as poolId, metadata_json as metadataJson
             FROM transfer_jobs
             WHERE kind = 'import_drive' AND ${statusClause} AND id != ?`
          )
          .all(params.excludeJobId)
      : sqlite
          .prepare(
            `SELECT id, status, pool_id as poolId, metadata_json as metadataJson
             FROM transfer_jobs
             WHERE kind = 'import_drive' AND ${statusClause}`
          )
          .all()
  ) as Array<{ id: string; status: string; poolId: number | null; metadataJson: string | null }>;

  const buildOverlapError = (row: { id: string; status: string }, reason: string): ImportDriveError => {
    const isPaused = row.status === 'paused';
    return new ImportDriveError('IMPORT_ALREADY_ACTIVE', reason, {
      httpStatus: 409,
      details: { jobId: row.id, status: row.status },
      hint: isPaused
        ? `Run 'tsubasa job resume ${row.id}' or cancel the paused job first.`
        : undefined,
    });
  };

  let sourceAncestryIds: string[] | null | undefined;
  for (const row of rows) {
    const activeMeta = parseJobMetadata(row.metadataJson);
    if (row.poolId === params.poolId && virtualPathsIntersect(params.destPath, activeMeta.destPath ?? '/')) {
      throw buildOverlapError(
        row,
        `Another ${row.status} import job (${row.id}) already targets an overlapping destination path in pool ${params.poolId}.`
      );
    }

    if (sameSourceIdentity(params.sourceAuth, params.resolvedSourceAuthPath, activeMeta)) {
      const otherFolderId = activeMeta.sourceFolderId ?? '';
      if (
        !otherFolderId ||
        params.sourceFolderId === otherFolderId ||
        params.sourceFolderId === 'root' ||
        otherFolderId === 'root' ||
        activeMeta.isRootTarget
      ) {
        throw buildOverlapError(
          row,
          `Another ${row.status} import job (${row.id}) already targets an overlapping source folder.`
        );
      }

      if (sourceAncestryIds === undefined) {
        sourceAncestryIds = await resolveFolderAncestryIds(
          params.sourceAuth.drive,
          params.sourceFolderId,
          params.signal
        );
      }
      const otherAncestry =
        Array.isArray(activeMeta.sourceAncestryIds) && activeMeta.sourceAncestryIds.length > 0
          ? activeMeta.sourceAncestryIds
          : await resolveFolderAncestryIds(params.sourceAuth.drive, otherFolderId, params.signal);

      if (
        !sourceAncestryIds ||
        !otherAncestry ||
        sourceAncestryIds.includes(otherFolderId) ||
        otherAncestry.includes(params.sourceFolderId)
      ) {
        throw buildOverlapError(
          row,
          `Another ${row.status} import job (${row.id}) already targets an overlapping source Drive subtree.`
        );
      }
    }
  }

  return sourceAncestryIds ?? null;
}

export async function startImportDrive(
  options: ImportDriveStartOptions
): Promise<ImportDriveJobResult> {
  if (isTransferAdmissionClosed()) {
    throw new ServerShuttingDownError();
  }

  const poolId = options.poolId ?? 1;
  if (isSharePoolId(poolId)) {
    throw new SharePoolReadOnlyError('Importing directly into Share Pool is disabled');
  }

  const poolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(poolId);
  if (!poolExists) {
    throw new ItemNotFoundError(`Target pool ${poolId} not found`);
  }

  const sourceFolderId = parseDriveFolderIdOrUrl(options.folderIdOrUrl);
  const destPath = normalizeVirtualPath(options.destPath || '/');
  const mode: ImportDriveMode = options.mode ?? 'copy';
  const conflictMode: ImportDriveConflictMode = options.conflictMode ?? 'skip';

  if (!VALID_MODES.has(mode)) {
    throw new UploadValidationError('Invalid mode: must be copy or stream');
  }
  if (!VALID_CONFLICT_MODES.has(conflictMode)) {
    throw new UploadValidationError('Invalid conflictMode: must be skip, reject, replace, or keep_both');
  }

  const resolvedSourceAuthPath = path.resolve(options.sourceAuthPath);
  parseSourceCredentialFile(resolvedSourceAuthPath);

  const idempotencyKey = options.idempotencyKey?.trim() || null;
  const requestFingerprint = computeRequestFingerprint({
    sourceFolderId,
    destPath,
    poolId,
    mode,
    conflictMode,
    sourceAuthPath: resolvedSourceAuthPath,
  });

  const shouldWait = options.wait !== false;

  const admitted = await serializeTransferAdmission(async (): Promise<
    | { kind: 'existing'; jobId: string; activePromise?: Promise<ImportDriveJobResult> }
    | { kind: 'started'; jobId: string; runPromise: Promise<ImportDriveJobResult> }
  > => {
    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    if (idempotencyKey) {
      const existing = findJobByIdempotencyKey(idempotencyKey);
      if (existing) {
        const existingMeta = parseJobMetadata(existing.metadataJson);
        if (existingMeta.requestFingerprint === requestFingerprint) {
          const running = activeImportJobs.get(existing.id);
          return { kind: 'existing', jobId: existing.id, activePromise: running?.promise };
        }
        throw new ImportDriveError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key '${idempotencyKey}' was already used with different import parameters.`,
          { httpStatus: 409, details: { jobId: existing.id } }
        );
      }
    }

    const scopeMode: SourceAuthScopeMode = mode === 'stream' ? 'drive.readonly' : 'drive';
    const sourceAuth = await acquireSourceOAuthClient({
      credPath: resolvedSourceAuthPath,
      scopeMode,
      noBrowser: options.noBrowser,
      interactive: options.interactive,
      expectedSourcePermissionId: options.expectedSourcePermissionId,
      expectedEmail: options.expectedEmail,
      signal: options.signal,
      homeDir: options.homeDir,
    });

    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    const sourceAncestryIds = await assertNoOverlappingImportJobs({
      poolId,
      destPath,
      sourceFolderId,
      sourceAuth,
      resolvedSourceAuthPath,
      includePaused: true,
      signal: options.signal,
    });

    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    const jobId = randomUUID();
    const meta: ImportDriveJobMetadata = {
      sourceFolderId,
      isRootTarget: sourceFolderId === 'root',
      destPath,
      sourceAuthPath: resolvedSourceAuthPath,
      sourceScopeMode: scopeMode,
      sourceEmail: sourceAuth.email,
      sourcePermissionId: sourceAuth.sourcePermissionId,
      mode,
      conflictMode,
      homeDir: options.homeDir,
      noBrowser: options.noBrowser,
      phase: 'scanning',
      scanCompleted: false,
      errorCode: null,
      idempotencyKey,
      requestFingerprint,
      copiedBytes: 0,
      streamedBytes: 0,
      totalSkippedBytes: 0,
      warnings: [],
      sourceAncestryIds,
    };

    sqlite
      .prepare(
        `INSERT INTO transfer_jobs (
          id, kind, status, pool_id, conflict_policy, mode,
          total_items, completed_items, failed_items, skipped_items,
          total_bytes, transferred_bytes, metadata_json, created_at, updated_at
        ) VALUES (?, 'import_drive', 'running', ?, ?, ?, 0, 0, 0, 0, 0, 0, ?, unixepoch(), unixepoch())`
      )
      .run(jobId, poolId, conflictMode, mode, JSON.stringify(meta));

    const runPromise = runImportDriveJob(jobId, sourceAuth, {
      interactive: options.interactive,
      streamChunkSizeBytes: options.streamChunkSizeBytes,
    });

    return { kind: 'started', jobId, runPromise };
  });

  if (admitted.kind === 'existing') {
    if (shouldWait && admitted.activePromise) {
      return admitted.activePromise;
    }
    return readImportJobResult(admitted.jobId, Boolean(admitted.activePromise));
  }

  if (shouldWait) {
    return admitted.runPromise;
  }

  void admitted.runPromise.catch((err) => {
    console.error(`Import Drive job ${admitted.jobId} failed:`, err);
  });

  return readImportJobResult(admitted.jobId, true);
}

export async function pauseImportDriveJob(jobId: string): Promise<ImportDrivePauseResult> {
  const existing = activeImportJobs.get(jobId);
  if (existing) {
    existing.pauseRequested = true;
    existing.pauseReason = existing.pauseReason ?? 'USER_PAUSED';
    if (!existing.controller.signal.aborted) {
      existing.controller.abort(new Error('Import job paused by user'));
    }
    await existing.promise.catch(() => {});
  } else {
    const row = sqlite
      .prepare(
        `SELECT id, status, pause_reason as pauseReason, last_error as lastError, metadata_json as metadataJson
         FROM transfer_jobs
         WHERE id = ? AND kind = 'import_drive'
         LIMIT 1`
      )
      .get(jobId) as
      | {
          id: string;
          status: string;
          pauseReason: string | null;
          lastError: string | null;
          metadataJson: string | null;
        }
      | undefined;

    if (!row) {
      throw new ItemNotFoundError(`Import job '${jobId}' not found`);
    }

    if (row.status === 'failed' || row.status === 'cancelled') {
      throw new UploadJobStateError(`Import drive job '${jobId}' is ${row.status} and cannot be paused`);
    }

    const meta = parseJobMetadata(row.metadataJson);
    if (row.status === 'running' || row.status === 'pending') {
      const nextReason = row.pauseReason ?? 'USER_PAUSED';
      sqlite.transaction(() => {
        sqlite
          .prepare(
            `UPDATE transfer_job_items SET status = 'pending', updated_at = unixepoch()
             WHERE job_id = ? AND status = 'running'`
          )
          .run(jobId);
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET status = 'paused', pause_reason = ?, metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(nextReason, JSON.stringify({ ...meta, phase: 'paused' }), jobId);
      }).immediate();
    }

    if (countActiveJobShares(jobId) > 0 && row.status !== 'completed') {
      const cached = tryLoadCachedSourceDriveNonInteractive(
        meta.sourceAuthPath,
        meta.sourceScopeMode ?? 'drive',
        meta.homeDir
      );
      if (cached.drive) {
        try {
          if (meta.sourcePermissionId || meta.sourceEmail) {
            await verifySourceDriveIdentity(cached.drive, meta.sourcePermissionId, meta.sourceEmail);
          }
          await revokeExternalImportJobShares(jobId, cached.drive);
        } catch {
        }
      }
    }

    if (countActiveJobShares(jobId) === 0 && row.status !== 'completed') {
      const freshMeta = parseJobMetadata(
        (
          sqlite
            .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
            .get(jobId) as { metadataJson: string | null } | undefined
        )?.metadataJson
      );
      if (
        freshMeta.errorCode === 'SHARES_NOT_REVOKED' ||
        (Array.isArray(freshMeta.warnings) &&
          freshMeta.warnings.some((w) => typeof w === 'string' && w.includes(SHARE_WARNING_FRAGMENT)))
      ) {
        clearStaleShareRevocationError(jobId, freshMeta, 'paused');
      }
    }
  }

  const snapshot = readImportJobResult(jobId, false);
  const pauseStatus: ImportDrivePauseResult['status'] =
    snapshot.status === 'completed' ||
    snapshot.status === 'failed' ||
    snapshot.status === 'cancelled'
      ? snapshot.status
      : 'paused';

  return {
    jobId: snapshot.jobId,
    status: pauseStatus,
    phase: snapshot.phase,
    errorCode: snapshot.errorCode,
    pauseReason: snapshot.pauseReason,
    activeShareCount: snapshot.activeShareCount,
    warnings: snapshot.warnings,
    lastError: snapshot.lastError,
  };
}

function clearStaleShareRevocationError(
  jobId: string,
  meta: Partial<ImportDriveJobMetadata>,
  phaseOverride?: ImportDrivePhase
): void {
  const existingWarnings = Array.isArray(meta.warnings)
    ? meta.warnings.filter((w): w is string => typeof w === 'string' && !w.includes(SHARE_WARNING_FRAGMENT))
    : [];
  const lastErrRow = sqlite
    .prepare('SELECT last_error as lastError FROM transfer_jobs WHERE id = ? LIMIT 1')
    .get(jobId) as { lastError: string | null } | undefined;
  const clearLastErr =
    typeof lastErrRow?.lastError === 'string' && lastErrRow.lastError.includes(SHARE_WARNING_FRAGMENT);
  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET last_error = ?, metadata_json = ?, updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(
      clearLastErr ? null : (lastErrRow?.lastError ?? null),
      JSON.stringify({
        ...meta,
        phase: phaseOverride ?? meta.phase,
        errorCode: meta.errorCode === 'SHARES_NOT_REVOKED' ? null : (meta.errorCode ?? null),
        warnings: existingWarnings,
      }),
      jobId
    );
}

export async function resumeImportDriveJob(
  jobId: string,
  waitOrOptions: boolean | ResumeImportDriveOptions = false
): Promise<ImportDriveJobResult> {
  if (isTransferAdmissionClosed()) {
    throw new ServerShuttingDownError();
  }

  const opts: ResumeImportDriveOptions =
    typeof waitOrOptions === 'boolean' ? { wait: waitOrOptions } : waitOrOptions;
  const wait = opts.wait === true;

  const admitted = await serializeTransferAdmission(async (): Promise<
    | { kind: 'existing'; activePromise: Promise<ImportDriveJobResult> }
    | { kind: 'done'; result: ImportDriveJobResult }
    | { kind: 'started'; runPromise: Promise<ImportDriveJobResult> }
  > => {
    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    const existing = activeImportJobs.get(jobId);
    if (existing) {
      return { kind: 'existing', activePromise: existing.promise };
    }

    const readRow = () =>
      sqlite
        .prepare(
          `SELECT id, status, pool_id as poolId, mode, metadata_json as metadataJson
           FROM transfer_jobs
           WHERE id = ? AND kind = 'import_drive'
           LIMIT 1`
        )
        .get(jobId) as
        | {
            id: string;
            status: string;
            poolId: number | null;
            mode: ImportDriveMode | null;
            metadataJson: string | null;
          }
        | undefined;

    const row = readRow();
    if (!row) {
      throw new ItemNotFoundError(`Import job '${jobId}' not found`);
    }
    if (row.status === 'cancelled') {
      throw new UploadJobStateError(`Import job '${jobId}' was cancelled and cannot be resumed`);
    }

    const meta = parseJobMetadata(row.metadataJson);
    const scopeMode: SourceAuthScopeMode =
      meta.sourceScopeMode ?? ((row.mode ?? meta.mode) === 'stream' ? 'drive.readonly' : 'drive');

    if (row.status === 'completed') {
      const activeShares = countActiveJobShares(jobId);
      if (activeShares === 0) {
        if (meta.errorCode === 'SHARES_NOT_REVOKED') {
          clearStaleShareRevocationError(jobId, meta, 'completed');
        }
        return { kind: 'done', result: readImportJobResult(jobId, false) };
      }

      if (!meta.sourceAuthPath) {
        throw new Error(`Import job '${jobId}' is missing sourceAuthPath in metadata_json`);
      }

      const sourceAuth = await acquireSourceOAuthClient({
        credPath: meta.sourceAuthPath,
        scopeMode,
        noBrowser: meta.noBrowser,
        interactive: opts.interactive,
        expectedSourcePermissionId: meta.sourcePermissionId,
        expectedEmail: meta.sourceEmail,
        homeDir: meta.homeDir,
      });

      if (isTransferAdmissionClosed()) {
        throw new ServerShuttingDownError();
      }

      await revokeExternalImportJobShares(jobId, sourceAuth.drive);
      const remaining = countActiveJobShares(jobId);
      const existingWarnings = Array.isArray(meta.warnings)
        ? meta.warnings.filter((w): w is string => typeof w === 'string' && !w.includes(SHARE_WARNING_FRAGMENT))
        : [];

      if (remaining === 0) {
        clearStaleShareRevocationError(jobId, meta, 'completed');
      } else {
        const warning = `${remaining} ${SHARE_WARNING_FRAGMENT}.`;
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET last_error = ?, metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(
            warning,
            JSON.stringify({
              ...meta,
              phase: 'completed',
              errorCode: 'SHARES_NOT_REVOKED',
              warnings: [...existingWarnings, warning],
            }),
            jobId
          );
      }

      return { kind: 'done', result: readImportJobResult(jobId, false) };
    }

    if (!meta.sourceAuthPath || !meta.sourceFolderId) {
      throw new Error(`Import job '${jobId}' is missing metadata_json`);
    }

    const sourceAuth = await acquireSourceOAuthClient({
      credPath: meta.sourceAuthPath,
      scopeMode,
      noBrowser: meta.noBrowser,
      interactive: opts.interactive,
      expectedSourcePermissionId: meta.sourcePermissionId,
      expectedEmail: meta.sourceEmail,
      homeDir: meta.homeDir,
    });

    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    const postAuthActive = activeImportJobs.get(jobId);
    if (postAuthActive) {
      return { kind: 'existing', activePromise: postAuthActive.promise };
    }
    const recheckedRow = readRow();
    if (!recheckedRow) {
      throw new ItemNotFoundError(`Import job '${jobId}' not found`);
    }
    if (recheckedRow.status === 'cancelled') {
      throw new UploadJobStateError(`Import job '${jobId}' was cancelled and cannot be resumed`);
    }
    if (recheckedRow.status === 'completed') {
      return { kind: 'done', result: readImportJobResult(jobId, false) };
    }

    const recheckedMeta = parseJobMetadata(recheckedRow.metadataJson);
    const poolId = recheckedRow.poolId ?? 1;
    await assertNoOverlappingImportJobs({
      excludeJobId: jobId,
      poolId,
      destPath: recheckedMeta.destPath ?? '/',
      sourceFolderId: recheckedMeta.sourceFolderId ?? meta.sourceFolderId,
      sourceAuth,
      resolvedSourceAuthPath: path.resolve(recheckedMeta.sourceAuthPath ?? meta.sourceAuthPath),
      includePaused: false,
    });

    if (isTransferAdmissionClosed()) {
      throw new ServerShuttingDownError();
    }

    const finalCheckRow = readRow();
    if (!finalCheckRow) {
      throw new ItemNotFoundError(`Import job '${jobId}' not found`);
    }
    if (finalCheckRow.status === 'cancelled') {
      throw new UploadJobStateError(`Import job '${jobId}' was cancelled and cannot be resumed`);
    }
    if (finalCheckRow.status === 'completed') {
      return { kind: 'done', result: readImportJobResult(jobId, false) };
    }
    const finalActive = activeImportJobs.get(jobId);
    if (finalActive) {
      return { kind: 'existing', activePromise: finalActive.promise };
    }

    cancelledImportJobs.delete(jobId);
    const itemCountRow = sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_job_items WHERE job_id = ?')
      .get(jobId) as { cnt: number };
    const nextPhase: ImportDrivePhase =
      recheckedMeta.scanCompleted === false ||
      (recheckedMeta.phase === 'scanning' && Number(itemCountRow.cnt) === 0)
        ? 'scanning'
        : 'transferring';

    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET status = 'pending', last_error = NULL, updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('failed', 'paused', 'running')`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'running', pause_reason = NULL, last_error = NULL, metadata_json = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(
          JSON.stringify({
            ...recheckedMeta,
            sourceEmail: sourceAuth.email ?? recheckedMeta.sourceEmail ?? null,
            sourcePermissionId: sourceAuth.sourcePermissionId ?? recheckedMeta.sourcePermissionId ?? null,
            phase: nextPhase,
            errorCode: null,
            retryAfterMs: null,
          }),
          jobId
        );
      reconcileTransferJobCounters(jobId);
    }).immediate();

    const runPromise = runImportDriveJob(jobId, sourceAuth, {
      interactive: opts.interactive,
      streamChunkSizeBytes: opts.streamChunkSizeBytes,
    });
    return { kind: 'started', runPromise };
  });

  if (admitted.kind === 'done') {
    return admitted.result;
  }
  if (admitted.kind === 'existing') {
    return wait ? admitted.activePromise : readImportJobResult(jobId, true);
  }
  if (wait) {
    return admitted.runPromise;
  }

  void admitted.runPromise.catch((err) => {
    console.error(`Resumed import Drive job ${jobId} failed:`, err);
  });

  return readImportJobResult(jobId, true);
}

export async function cancelImportDriveJob(jobId: string): Promise<ImportDriveJobResult> {
  const row = sqlite
    .prepare(
      `SELECT id, status, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'import_drive'
       LIMIT 1`
    )
    .get(jobId) as { id: string; status: string; metadataJson: string | null } | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Import job '${jobId}' not found`);
  }

  const active = activeImportJobs.get(jobId);
  if (active) {
    if (row.status === 'running') {
      cancelledImportJobs.add(jobId);
      active.cancelRequested = true;
      if (!active.controller.signal.aborted) {
        active.controller.abort(new Error('Import job cancelled by user'));
      }
    }
  } else {
    cancelInactiveJob(jobId);
    const meta = parseJobMetadata(row.metadataJson);
    if (row.status !== 'completed') {
      updateJobMetadata(jobId, (current) => ({ ...current, phase: 'cancelled' }));
    }

    const activeShareCount = countActiveJobShares(jobId);
    if (activeShareCount > 0) {
      const cached = tryLoadCachedSourceDriveNonInteractive(
        meta.sourceAuthPath,
        meta.sourceScopeMode ?? 'drive',
        meta.homeDir
      );
      let revokeDrive = cached.drive;
      let revokeSkipReason = cached.reason;
      if (revokeDrive && (meta.sourcePermissionId || meta.sourceEmail)) {
        try {
          await verifySourceDriveIdentity(revokeDrive, meta.sourcePermissionId, meta.sourceEmail);
        } catch (identityErr) {
          revokeDrive = null;
          revokeSkipReason = unwrapErrorMessage(identityErr);
        }
      }
      const revokeRes = await revokeExternalImportJobShares(jobId, revokeDrive);
      if (revokeRes.failedCount > 0) {
        const sanitizedReason = revokeSkipReason
          ? redactLocalPathsInError(revokeSkipReason, meta.sourceAuthPath ? [meta.sourceAuthPath] : undefined)
          : null;
        const reasonSuffix = sanitizedReason ? `: ${sanitizedReason}` : '';
        const warningMsg = `${revokeRes.failedCount} ${SHARE_WARNING_FRAGMENT}${reasonSuffix}.`;
        appendJobWarning(
          jobId,
          row.status === 'completed' ? row.status : 'cancelled',
          warningMsg
        );
        updateJobMetadata(jobId, (current) => ({
          ...current,
          errorCode: 'SHARES_NOT_REVOKED',
          warnings: [
            ...(Array.isArray(current.warnings) ? current.warnings : []),
            warningMsg,
          ],
        }));
      }
    }

    if (countActiveJobShares(jobId) === 0) {
      const freshMeta = parseJobMetadata(
        (
          sqlite
            .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
            .get(jobId) as { metadataJson: string | null } | undefined
        )?.metadataJson
      );
      if (
        freshMeta.errorCode === 'SHARES_NOT_REVOKED' ||
        (Array.isArray(freshMeta.warnings) &&
          freshMeta.warnings.some((w) => typeof w === 'string' && w.includes(SHARE_WARNING_FRAGMENT)))
      ) {
        clearStaleShareRevocationError(
          jobId,
          freshMeta,
          row.status === 'completed' ? 'completed' : 'cancelled'
        );
      }
    }
  }

  return readImportJobResult(jobId, false);
}
