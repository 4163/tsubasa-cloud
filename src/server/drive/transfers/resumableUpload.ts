import crypto, { randomUUID } from 'node:crypto';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  CHUNK_ALIGNMENT_BYTES,
  DEFAULT_CHUNK_SIZE_BYTES,
  MAX_CHUNK_SIZE_BYTES,
  SMALL_UPLOAD_FAST_PATH_BYTES,
} from '../../../shared/storageLimits.js';
import { db, sqlite } from '../../db/index.js';
import { files, type FileRecord } from '../../db/schema.js';
import {
  type CapacityRelease,
  FileExceedsCeilingError,
  MAX_SINGLE_FILE_BYTES,
  recordTransferSync,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getAccessToken, getDriveClient } from '../core/client.js';
import { buildDriveUploadFilesUrl } from '../core/endpoint.js';
import {
  ItemNotFoundError,
  LocalFileChangedError,
  normalizeMd5,
  UploadAbortedError,
  UploadConflictError,
  UploadIntegrityError,
  UploadJobStateError,
  UploadSessionExpiredError,
  UploadValidationError,
} from '../core/errors.js';
import {
  claimInFlightUploadPathForOwner,
  releaseInFlightUploadPath,
  tryClaimInFlightUploadPath,
} from '../core/localIndex.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import {
  abortActiveUploadChunk,
  abortAllInstanceDirectUploads,
  abortDirectUploadsForInstance,
  accountForLoggedUploadBytes,
  acquireChunkMemoryBudget,
  clearActiveUploadChunk,
  deleteActiveUploadHash,
  getActiveUploadHash,
  getActiveUploadJobIdsForInstance,
  getAllInstanceOwnedUploadJobIds,
  getStaleUploadReservationJobIds,
  hasActiveUploadChunk,
  hasActiveUploadReservation,
  registerActiveDirectUpload,
  registerActiveUploadChunk,
  releaseUploadJobResources,
  serializeJobChunk,
  setActiveUploadHash,
  setActiveUploadReservation,
  setUploadJobSweeperTimer,
  stopUploadJobSweeper,
  touchActiveUploadReservation,
} from './uploadBudget.js';
import {
  buildDriveMultipartBody,
  commitUploadedFileToSqlite,
  deleteRemoteDriveFileWithFallback,
  resolveUploadConflictAndPath,
  resolveUploadPoolIdSync,
  selectOrValidateAndReserveUploadAccount,
  validateUploadPath,
  type ResumableUploadConflictMode,
} from './uploadCommit.js';

export const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_UPLOAD_SWEEP_INTERVAL_MS = 60_000;

export type UploadPauseReason =
  | 'USER_PAUSED'
  | 'INSTANCE_PREEMPTED'
  | 'INSTANCE_RELEASED'
  | 'LAN_ACCESS_REVOKED'
  | 'UPLOAD_IDLE_TIMEOUT'
  | 'SESSION_EXPIRED'
  | 'SERVER_RESTART_RECOVERY';

export type ManualUploadPauseReason =
  | 'USER_PAUSED'
  | 'INSTANCE_PREEMPTED'
  | 'INSTANCE_RELEASED'
  | 'LAN_ACCESS_REVOKED'
  | 'UPLOAD_IDLE_TIMEOUT';

export interface PauseInstanceUploadsResult {
  pausedJobIds: string[];
  abortedDirectUploads: number;
}

export interface VerifiedSmallUploadOptions {
  virtualPath: string;
  sizeBytes: number;
  mimeType?: string;
  hash?: string;
  targetAccountId?: string;
  poolId?: number;
  conflictMode?: 'reject' | 'replace' | 'keep_both';
  ownerInstanceId?: string | null;
  isOwnerInstanceActive?: (instanceId: string) => boolean;
}

export interface InitChunkedUploadOptions {
  virtualPath: string;
  sizeBytes: number;
  mimeType?: string;
  poolId?: number;
  targetAccountId?: string;
  localPath?: string;
  mtimeMs?: number;
  chunkSizeBytes?: number;
  conflictMode?: ResumableUploadConflictMode;
  expectedMd5?: string;
  signal?: AbortSignal;
  ownerInstanceId?: string | null;
  isOwnerInstanceActive?: (instanceId: string) => boolean;
}

export interface InitChunkedUploadResult {
  skipped: false;
  jobId: string;
  itemId: string;
  fileId: string;
  status: 'running';
  accountId: string;
  poolId: number;
  virtualPath: string;
  chunkSizeBytes: number;
  offsetBytes: number;
  totalBytes: number;
  conflictMode: ResumableUploadConflictMode;
}

export interface SkippedChunkedUploadResult {
  skipped: true;
  reason: 'conflict_skip';
  existingFileId: string;
  poolId: number;
  virtualPath: string;
}

export interface UploadChunkResult {
  jobId: string;
  status: 'running' | 'completed';
  completed: boolean;
  offsetBytes: number;
  totalBytes: number;
  needsLocalMd5?: boolean;
  file?: FileRecord;
}

export type PauseUploadResult = {
  jobId: string;
  offsetBytes: number;
  totalBytes: number;
} & (
  | { status: 'paused'; pauseReason: string | null }
  | { status: 'completed'; pauseReason: null }
);

export interface ProbeUploadResult {
  jobId: string;
  status: 'running' | 'completed';
  offsetBytes: number;
  totalBytes: number;
  sessionRestarted: boolean;
  needsLocalMd5?: boolean;
  accountId: string;
  poolId: number;
  virtualPath: string;
  chunkSizeBytes: number;
  file?: FileRecord;
}

interface UploadJobMetadata {
  fileId: string;
  virtualPath: string;
  fileName: string;
  mimeType: string;
  localPath: string | null;
  sizeBytes: number;
  mtimeMs: number | null;
  chunkSizeBytes: number;
  conflictMode: ResumableUploadConflictMode;
  remoteParentFolderId: string;
  driveSessionUri: string;
  expectedMd5: string | null;
  recordedTransferBytes?: number;
}

const CONTENT_RANGE_RE = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i;
const DRIVE_308_RANGE_RE = /bytes=\d+-(\d+)/i;

function toUploadAbortError(signal: AbortSignal): UploadAbortedError {
  const reason = signal.reason;
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === 'string' && reason.length > 0
      ? reason
      : 'The operation was aborted';
  return new UploadAbortedError(message);
}

function isUploadAbortReason(err: unknown, signal?: AbortSignal): signal is AbortSignal {
  return signal?.aborted === true && signal.reason !== undefined &&
    (err === signal.reason || (err instanceof Error && err.cause === signal.reason));
}

function throwIfOwnerInstanceInactive(
  ownerInstanceId: string | null | undefined,
  isOwnerInstanceActive?: (instanceId: string) => boolean
): void {
  if (ownerInstanceId && isOwnerInstanceActive && !isOwnerInstanceActive(ownerInstanceId)) {
    throw new UploadAbortedError('Upload owner instance is no longer active');
  }
}

function pauseErrorMessageForReason(reason: ManualUploadPauseReason): string | null {
  switch (reason) {
    case 'USER_PAUSED':
      return null;
    case 'INSTANCE_PREEMPTED':
      return 'Paused because another Tsubasa session took control.';
    case 'INSTANCE_RELEASED':
      return 'Paused because the uploading tab closed or released its session.';
    case 'LAN_ACCESS_REVOKED':
      return 'Paused because LAN access was disabled or revoked.';
    case 'UPLOAD_IDLE_TIMEOUT':
      return 'Paused after upload inactivity timeout.';
  }
}

function throwIfUploadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw toUploadAbortError(signal);
  }
}

function awaitWithUploadAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

async function deleteDriveUploadSessionBestEffort(
  accountId: string,
  driveSessionUri: string
): Promise<void> {
  if (!driveSessionUri) {
    return;
  }
  try {
    const accessToken = await getAccessToken(accountId);
    await fetch(driveSessionUri, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
  } catch {
  }
}

function readPersistedUploadMetadata(jobId: string): Partial<UploadJobMetadata> {
  const row = sqlite
    .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
    .get(jobId) as { metadataJson: string | null } | undefined;
  if (!row?.metadataJson) {
    return {};
  }
  try {
    return JSON.parse(row.metadataJson) as Partial<UploadJobMetadata>;
  } catch {
    return {};
  }
}

function recordUnloggedUploadBytesInTx(
  jobId: string,
  accountId: string,
  poolId: number,
  totalUploadedSoFar: number,
  existingMeta?: Partial<UploadJobMetadata>
): { recordedTotal: number; metadata: Partial<UploadJobMetadata> } {
  const meta = existingMeta ? { ...existingMeta } : readPersistedUploadMetadata(jobId);
  const alreadyRecorded =
    typeof meta.recordedTransferBytes === 'number' && Number.isFinite(meta.recordedTransferBytes)
      ? Math.max(0, Math.round(meta.recordedTransferBytes))
      : 0;
  const safeTotal = Math.max(0, Math.round(totalUploadedSoFar));
  const delta = safeTotal - alreadyRecorded;
  const nextRecorded = delta > 0 ? alreadyRecorded + delta : alreadyRecorded;

  if (delta > 0) {
    recordTransferSync(accountId, 'upload', delta, Date.now(), poolId);
  }
  meta.recordedTransferBytes = nextRecorded;
  return { recordedTotal: nextRecorded, metadata: meta };
}

function persistUploadTransferBytes(
  jobId: string,
  accountId: string,
  poolId: number,
  totalUploadedSoFar: number
): number {
  const logged = sqlite.transaction(() => {
    const { metadata, recordedTotal } = recordUnloggedUploadBytesInTx(jobId, accountId, poolId, totalUploadedSoFar);
    sqlite
      .prepare('UPDATE transfer_jobs SET metadata_json = ?, updated_at = unixepoch() WHERE id = ?')
      .run(JSON.stringify(metadata), jobId);
    return recordedTotal;
  }).immediate();
  accountForLoggedUploadBytes(jobId, logged);
  return logged;
}

function recordUnloggedUploadBytes(
  jobId: string,
  accountId: string,
  poolId: number,
  totalUploadedSoFar: number
): void {
  try {
    persistUploadTransferBytes(jobId, accountId, poolId, totalUploadedSoFar);
  } catch (err) {
    console.warn(`Failed to record partial upload bytes for job ${jobId} (${accountId}):`, err);
  }
}

export async function executeVerifiedSmallUpload(
  options: VerifiedSmallUploadOptions,
  bodyStream: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal
): Promise<FileRecord> {
  const {
    sizeBytes,
    mimeType = 'application/octet-stream',
    hash,
    conflictMode = 'reject',
  } = options;

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > SMALL_UPLOAD_FAST_PATH_BYTES) {
    throw new UploadValidationError(
      `Small upload fast path requires 0 <= sizeBytes <= ${SMALL_UPLOAD_FAST_PATH_BYTES}`
    );
  }

  const initialVirtualPath = validateUploadPath(options.virtualPath);
  const poolId = resolveUploadPoolIdSync(options.poolId, options.targetAccountId);
  const resolved = resolveUploadConflictAndPath({
    poolId,
    initialVirtualPath,
    conflictMode,
  });
  if (resolved.skipped) {
    throw new UploadConflictError(
      `A file named "${path.posix.basename(initialVirtualPath)}" already exists at ${initialVirtualPath}`
    );
  }

  const { virtualPath, existingActive } = resolved;
  const uploadToken = randomUUID();
  const ownerInstanceId = options.ownerInstanceId ?? null;
  throwIfOwnerInstanceInactive(ownerInstanceId, options.isOwnerInstanceActive);
  if (!tryClaimInFlightUploadPath(poolId, virtualPath, uploadToken)) {
    throw new UploadConflictError(
      `An upload for "${path.posix.basename(virtualPath)}" is already in progress at ${virtualPath}`
    );
  }

  let releaseCapacity: () => void = () => {};
  let releaseChunkBudget: (() => void) | undefined;
  const directHandle = registerActiveDirectUpload(ownerInstanceId, signal);
  const effectiveSignal = directHandle.signal;

  try {
    const reserved = selectOrValidateAndReserveUploadAccount({
      poolId,
      virtualPath,
      sizeBytes,
      conflictMode,
      targetAccountId: options.targetAccountId,
      existingActiveAccountId: existingActive?.account_id,
    });
    const accountId = reserved.accountId;
    releaseCapacity = reserved.releaseCapacity;

    releaseChunkBudget = await acquireChunkMemoryBudget(sizeBytes, effectiveSignal);
    throwIfUploadAborted(effectiveSignal);
    throwIfOwnerInstanceInactive(ownerInstanceId, options.isOwnerInstanceActive);

    const md5Hasher = crypto.createHash('md5');
    const chunks: Uint8Array[] = [];
    let actualBytes = 0;

    if (bodyStream) {
      const reader = bodyStream.getReader();
      while (true) {
        const { done, value } = await awaitWithUploadAbort(reader.read(), effectiveSignal);
        if (done) break;
        actualBytes += value.byteLength;
        if (actualBytes > sizeBytes) {
          await reader.cancel().catch(() => {});
          throw new UploadValidationError(`Upload stream exceeded declared sizeBytes (${sizeBytes})`);
        }
        md5Hasher.update(value);
        chunks.push(value);
      }
    }

    if (actualBytes !== sizeBytes) {
      throw new UploadValidationError(
        `Upload size mismatch for "${virtualPath}": expected ${sizeBytes} bytes, received ${actualBytes}`
      );
    }

    const localMd5 = md5Hasher.digest('hex').toLowerCase();
    const declaredMd5 = normalizeMd5(hash);
    if (declaredMd5 && declaredMd5 !== localMd5) {
      throw new UploadIntegrityError(
        `Uploaded stream MD5 (${localMd5}) does not match declared hash (${declaredMd5})`
      );
    }

    const payloadBuffer = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
    const rootFolderId = await awaitWithUploadAbort(getAccountRootFolderId(accountId), effectiveSignal);
    const drive = getDriveClient(accountId);
    const remoteParentFolderId = await awaitWithUploadAbort(
      ensureRemoteFolderHierarchy(drive, rootFolderId, path.posix.dirname(virtualPath)),
      effectiveSignal
    );
    const accessToken = await awaitWithUploadAbort(getAccessToken(accountId), effectiveSignal);
    throwIfUploadAborted(effectiveSignal);
    throwIfOwnerInstanceInactive(ownerInstanceId, options.isOwnerInstanceActive);
    const fileName = path.posix.basename(virtualPath);
    const fileId = randomUUID();

    const metadata = {
      name: fileName,
      parents: [remoteParentFolderId],
      appProperties: buildTsubasaAppProperties({
        virtualId: fileId,
        checksum: hash || localMd5,
      }),
    };

    const { boundary, bodyBuffer } = buildDriveMultipartBody(metadata, mimeType, payloadBuffer);

    const uploadRes = await fetch(
      buildDriveUploadFilesUrl('multipart', 'id,name,size,md5Checksum,sha256Checksum'),
      {
        method: 'POST',
        signal: effectiveSignal,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(bodyBuffer.byteLength),
        },
        body: bodyBuffer,
      }
    );

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      throw new Error(`Google Drive multipart upload failed: ${uploadRes.status} ${errText}`);
    }

    const driveData = (await uploadRes.json()) as {
      id: string;
      name: string;
      size?: string;
      md5Checksum?: string;
      sha256Checksum?: string;
    };

    const driveMd5 = driveData.md5Checksum?.toLowerCase() ?? null;
    const driveSize = driveData.size !== undefined ? Number(driveData.size) : null;

    if (
      (driveMd5 && driveMd5 !== localMd5) ||
      (driveSize !== null && (!Number.isFinite(driveSize) || driveSize !== sizeBytes))
    ) {
      if (sizeBytes > 0) {
        try {
          recordTransferSync(accountId, 'upload', sizeBytes, Date.now(), poolId);
        } catch {
        }
      }
      await deleteRemoteDriveFileWithFallback(accountId, poolId, fileId, driveData.id);
      throw new UploadIntegrityError(
        `Drive checksum/size mismatch for "${virtualPath}": local md5=${localMd5} size=${sizeBytes}, remote md5=${driveMd5} size=${driveSize}`
      );
    }

    const resolvedHash = hash || driveMd5 || localMd5;
    try {
      return commitUploadedFileToSqlite({
        fileId,
        poolId,
        virtualPath,
        fileName,
        sizeBytes,
        mimeType,
        resolvedHash,
        accountId,
        driveFileId: driveData.id,
        conflictMode,
        verifiedHash: driveMd5 ?? localMd5,
      });
    } catch (commitErr) {
      if (sizeBytes > 0) {
        try {
          recordTransferSync(accountId, 'upload', sizeBytes, Date.now(), poolId);
        } catch {
        }
      }
      await deleteRemoteDriveFileWithFallback(accountId, poolId, fileId, driveData.id);
      throw commitErr;
    }
  } catch (err) {
    if (effectiveSignal.aborted) {
      throw toUploadAbortError(effectiveSignal);
    }
    throw err;
  } finally {
    directHandle.unregister();
    releaseChunkBudget?.();
    releaseCapacity();
    releaseInFlightUploadPath(poolId, virtualPath, uploadToken);
  }
}

async function openDriveResumableSession(params: {
  accountId: string;
  remoteParentFolderId: string;
  fileName: string;
  fileId: string;
  sizeBytes: number;
  mimeType: string;
  expectedMd5: string | null;
  signal?: AbortSignal;
}): Promise<string> {
  const accessToken = await awaitWithUploadAbort(getAccessToken(params.accountId), params.signal);
  const metadata = {
    name: params.fileName,
    parents: [params.remoteParentFolderId],
    appProperties: buildTsubasaAppProperties({
      virtualId: params.fileId,
      checksum: params.expectedMd5 ?? undefined,
    }),
  };

  let initRes: Response;
  try {
    initRes = await fetch(
      buildDriveUploadFilesUrl('resumable', 'id,name,size,md5Checksum,sha256Checksum'),
      {
        method: 'POST',
        signal: params.signal,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': params.mimeType,
          'X-Upload-Content-Length': String(params.sizeBytes),
        },
        body: JSON.stringify(metadata),
      }
    );
  } catch (err) {
    if (isUploadAbortReason(err, params.signal)) {
      throw toUploadAbortError(params.signal);
    }
    throw err;
  }

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(`Google Drive resumable session init rejected: ${initRes.status} ${errText}`);
  }

  const uploadLocation = initRes.headers.get('Location');
  if (!uploadLocation) {
    throw new Error('Google Drive did not return a resumable upload Location URL');
  }
  return uploadLocation;
}

export async function initChunkedResumableUpload(
  options: InitChunkedUploadOptions
): Promise<InitChunkedUploadResult | SkippedChunkedUploadResult> {
  const {
    sizeBytes,
    mimeType = 'application/octet-stream',
    conflictMode = 'reject',
    localPath = null,
    mtimeMs = null,
    chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES,
    signal,
  } = options;

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new UploadValidationError(`Invalid upload sizeBytes: ${sizeBytes}`);
  }
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    throw new FileExceedsCeilingError(sizeBytes);
  }
  if (
    !Number.isSafeInteger(chunkSizeBytes) ||
    chunkSizeBytes <= 0 ||
    chunkSizeBytes > MAX_CHUNK_SIZE_BYTES ||
    chunkSizeBytes % CHUNK_ALIGNMENT_BYTES !== 0
  ) {
    throw new UploadValidationError(
      `chunkSizeBytes must be a positive multiple of ${CHUNK_ALIGNMENT_BYTES} bytes up to ${MAX_CHUNK_SIZE_BYTES} bytes`
    );
  }

  const initialVirtualPath = validateUploadPath(options.virtualPath);
  const expectedMd5 = normalizeMd5(options.expectedMd5);
  const poolId = resolveUploadPoolIdSync(options.poolId, options.targetAccountId);
  const ownerInstanceId = options.ownerInstanceId ?? null;
  throwIfUploadAborted(signal);
  throwIfOwnerInstanceInactive(ownerInstanceId, options.isOwnerInstanceActive);

  const resolved = resolveUploadConflictAndPath({
    poolId,
    initialVirtualPath,
    conflictMode,
  });
  if (resolved.skipped) {
    return {
      skipped: true,
      reason: 'conflict_skip',
      existingFileId: resolved.existingFileId,
      poolId: resolved.poolId,
      virtualPath: resolved.virtualPath,
    };
  }

  const { virtualPath, existingActive } = resolved;
  const inFlightKey = `${poolId}:${virtualPath}`;
  const jobId = randomUUID();
  if (!tryClaimInFlightUploadPath(poolId, virtualPath, jobId)) {
    throw new UploadConflictError(
      `An upload for "${path.posix.basename(virtualPath)}" is already in progress at ${virtualPath}`
    );
  }

  let releaseCapacity: () => void = () => {};

  try {
    const reserved = selectOrValidateAndReserveUploadAccount({
      poolId,
      virtualPath,
      sizeBytes,
      conflictMode,
      targetAccountId: options.targetAccountId,
      existingActiveAccountId: existingActive?.account_id,
    });
    const accountId = reserved.accountId;
    releaseCapacity = reserved.releaseCapacity;

    const rootFolderId = await awaitWithUploadAbort(getAccountRootFolderId(accountId), signal);
    const drive = getDriveClient(accountId);
    const remoteParentFolderId = await awaitWithUploadAbort(
      ensureRemoteFolderHierarchy(drive, rootFolderId, path.posix.dirname(virtualPath)),
      signal
    );
    throwIfUploadAborted(signal);

    const fileName = path.posix.basename(virtualPath);
    const fileId = randomUUID();
    const driveSessionUri = await openDriveResumableSession({
      accountId,
      remoteParentFolderId,
      fileName,
      fileId,
      sizeBytes,
      mimeType,
      expectedMd5,
      signal,
    });

    if (
      signal?.aborted ||
      (ownerInstanceId && options.isOwnerInstanceActive && !options.isOwnerInstanceActive(ownerInstanceId))
    ) {
      void deleteDriveUploadSessionBestEffort(accountId, driveSessionUri);
      if (signal?.aborted) {
        throw toUploadAbortError(signal);
      }
      throw new UploadAbortedError('Upload owner instance is no longer active');
    }

    const itemId = randomUUID();
    const metadata: UploadJobMetadata = {
      fileId,
      virtualPath,
      fileName,
      mimeType,
      localPath,
      sizeBytes,
      mtimeMs,
      chunkSizeBytes,
      conflictMode,
      remoteParentFolderId,
      driveSessionUri,
      expectedMd5,
      recordedTransferBytes: 0,
    };

    sqlite.transaction(() => {
      sqlite
        .prepare(
          `INSERT INTO transfer_jobs (
            id, kind, status, pool_id, account_id, conflict_policy, mode,
            total_items, completed_items, failed_items, skipped_items,
            total_bytes, transferred_bytes, metadata_json, created_at, updated_at
          ) VALUES (?, 'upload', 'running', ?, ?, ?, 'chunked', 1, 0, 0, 0, ?, 0, ?, unixepoch(), unixepoch())`
        )
        .run(jobId, poolId, accountId, conflictMode, sizeBytes, JSON.stringify(metadata));

      sqlite
        .prepare(
          `INSERT INTO transfer_job_items (
            id, job_id, status, target_account_id, local_path, virtual_path, file_name,
            mime_type, size_bytes, transferred_bytes, mtime_ms, expected_hash,
            drive_session_uri, transfer_mode, created_at, updated_at
          ) VALUES (?, ?, 'running', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'chunked', unixepoch(), unixepoch())`
        )
        .run(
          itemId,
          jobId,
          accountId,
          localPath,
          virtualPath,
          fileName,
          mimeType,
          sizeBytes,
          mtimeMs,
          expectedMd5,
          driveSessionUri
        );
    }).immediate();

    setActiveUploadReservation(jobId, {
      releaseCapacity: reserved.releaseCapacity,
      poolId,
      virtualPath,
      inFlightKey,
      token: jobId,
      ownerInstanceId,
      lastActivityAtMs: Date.now(),
    });
    setActiveUploadHash(jobId, { hash: crypto.createHash('md5'), nextOffset: 0 });

    return {
      skipped: false,
      jobId,
      itemId,
      fileId,
      status: 'running',
      accountId,
      poolId,
      virtualPath,
      chunkSizeBytes,
      offsetBytes: 0,
      totalBytes: sizeBytes,
      conflictMode,
    };
  } catch (err) {
    releaseCapacity();
    releaseInFlightUploadPath(poolId, virtualPath, jobId);
    throw err;
  }
}

interface LoadedUploadJob {
  jobId: string;
  itemId: string;
  status: string;
  pauseReason: string | null;
  poolId: number;
  accountId: string;
  metadata: UploadJobMetadata;
  transferredBytes: number;
  driveSessionUri: string;
  sizeBytes: number;
  mtimeMs: number | null;
  expectedHash: string | null;
}

function loadUploadJob(jobId: string): LoadedUploadJob {
  const job = sqlite
    .prepare(
      `SELECT id, kind, status, pause_reason as pauseReason, pool_id as poolId, account_id as accountId,
              total_bytes as totalBytes, transferred_bytes as transferredBytes,
              metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'upload'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        kind: string;
        status: string;
        pauseReason: string | null;
        poolId: number | null;
        accountId: string | null;
        totalBytes: number;
        transferredBytes: number;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Upload transfer job '${jobId}' not found`);
  }

  const item = sqlite
    .prepare(
      `SELECT id, status, target_account_id as targetAccountId, local_path as localPath,
              virtual_path as virtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, transferred_bytes as transferredBytes,
              mtime_ms as mtimeMs, expected_hash as expectedHash, drive_session_uri as driveSessionUri
       FROM transfer_job_items
       WHERE job_id = ?
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: string;
        targetAccountId: string | null;
        localPath: string | null;
        virtualPath: string;
        fileName: string;
        mimeType: string;
        sizeBytes: number;
        transferredBytes: number;
        mtimeMs: number | null;
        expectedHash: string | null;
        driveSessionUri: string | null;
      }
    | undefined;

  if (!item) {
    throw new ItemNotFoundError(`Upload job '${jobId}' has no item record`);
  }

  let parsedMeta: Partial<UploadJobMetadata> = {};
  if (job.metadataJson) {
    try {
      parsedMeta = JSON.parse(job.metadataJson) as Partial<UploadJobMetadata>;
    } catch {
      parsedMeta = {};
    }
  }

  const accountId = item.targetAccountId || job.accountId;
  const poolId = job.poolId ?? 1;
  const driveSessionUri = item.driveSessionUri || parsedMeta.driveSessionUri;
  if (!accountId || !driveSessionUri) {
    throw new UploadJobStateError(`Upload job '${jobId}' is missing account or Drive session URI`);
  }

  const metadata: UploadJobMetadata = {
    fileId: parsedMeta.fileId || randomUUID(),
    virtualPath: item.virtualPath,
    fileName: item.fileName,
    mimeType: item.mimeType,
    localPath: item.localPath ?? parsedMeta.localPath ?? null,
    sizeBytes: item.sizeBytes,
    mtimeMs: item.mtimeMs ?? parsedMeta.mtimeMs ?? null,
    chunkSizeBytes: parsedMeta.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES,
    conflictMode: parsedMeta.conflictMode ?? 'reject',
    remoteParentFolderId: parsedMeta.remoteParentFolderId ?? '',
    driveSessionUri,
    expectedMd5: parsedMeta.expectedMd5 ?? item.expectedHash ?? null,
    recordedTransferBytes:
      typeof parsedMeta.recordedTransferBytes === 'number' && Number.isFinite(parsedMeta.recordedTransferBytes)
        ? Math.max(0, Math.round(parsedMeta.recordedTransferBytes))
        : 0,
  };

  return {
    jobId,
    itemId: item.id,
    status: job.status,
    pauseReason: job.pauseReason,
    poolId,
    accountId,
    metadata,
    transferredBytes: item.transferredBytes,
    driveSessionUri,
    sizeBytes: item.sizeBytes,
    mtimeMs: item.mtimeMs,
    expectedHash: item.expectedHash,
  };
}

function parseDrive308Offset(rangeHeader: string | null, fallbackOffset: number): number {
  if (!rangeHeader) {
    return fallbackOffset;
  }
  const match = DRIVE_308_RANGE_RE.exec(rangeHeader);
  if (!match) {
    return fallbackOffset;
  }
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : fallbackOffset;
}

function markUploadJobFailed(
  jobId: string,
  itemId: string,
  accountId: string,
  poolId: number,
  uploadedBytesSoFar: number,
  errorMessage: string
): void {
  recordUnloggedUploadBytes(jobId, accountId, poolId, uploadedBytesSoFar);
  releaseUploadJobResources(jobId);
  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE transfer_job_items
         SET status = 'failed', last_error = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(errorMessage, itemId);
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'failed', failed_items = 1, pause_reason = NULL, last_error = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(errorMessage, jobId);
  }).immediate();
}

function persistUploadProgress(
  loaded: LoadedUploadJob,
  offset: number,
  pauseReason: ManualUploadPauseReason | null = null,
  lastError?: string | null
): void {
  const status = pauseReason ? 'paused' : 'running';
  const logged = sqlite.transaction(() => {
    const { metadata, recordedTotal } = recordUnloggedUploadBytesInTx(
      loaded.jobId, loaded.accountId, loaded.poolId, offset, loaded.metadata
    );
    sqlite
      .prepare(
        `UPDATE transfer_job_items SET transferred_bytes = ?, status = ?, updated_at = unixepoch() WHERE id = ?`
      )
      .run(offset, status, loaded.itemId);
    if (lastError !== undefined) {
      sqlite
        .prepare(
          `UPDATE transfer_jobs SET transferred_bytes = ?, status = ?, pause_reason = ?, last_error = ?, metadata_json = ?, updated_at = unixepoch() WHERE id = ?`
        )
        .run(offset, status, pauseReason, lastError, JSON.stringify(metadata), loaded.jobId);
    } else {
      sqlite
        .prepare(
          `UPDATE transfer_jobs SET transferred_bytes = ?, status = ?, pause_reason = ?, metadata_json = ?, updated_at = unixepoch() WHERE id = ?`
        )
        .run(offset, status, pauseReason, JSON.stringify(metadata), loaded.jobId);
    }
    return recordedTotal;
  }).immediate();
  accountForLoggedUploadBytes(loaded.jobId, logged);
}

interface CompletedDriveUpload {
  id: string;
  size?: string;
  md5Checksum?: string;
  sha256Checksum?: string;
}

async function finishResumableUpload(
  loaded: LoadedUploadJob,
  driveData: CompletedDriveUpload,
  localMd5: string | null | undefined,
  streamedMd5: string | null
): Promise<FileRecord> {
  const { jobId, itemId, accountId, poolId, sizeBytes, metadata } = loaded;
  const hashes = [
    metadata.expectedMd5, loaded.expectedHash, localMd5, streamedMd5, driveData.md5Checksum,
  ].map(normalizeMd5).filter((value) => value !== null);
  const verifiedHash = hashes[0] ?? null;
  try {
    if (hashes.some((hash) => hash !== verifiedHash) ||
        (driveData.size !== undefined && Number(driveData.size) !== sizeBytes)) {
      throw new UploadIntegrityError(
        `Drive verification failed for "${metadata.virtualPath}": MD5 hashes ${hashes.join(', ')}, expected ${sizeBytes} bytes, received ${driveData.size ?? 'unknown'}`
      );
    }
    return commitUploadedFileToSqlite({
      fileId: metadata.fileId,
      poolId,
      virtualPath: metadata.virtualPath,
      fileName: metadata.fileName,
      sizeBytes,
      mimeType: metadata.mimeType,
      resolvedHash: verifiedHash ?? driveData.sha256Checksum ?? null,
      accountId,
      driveFileId: driveData.id,
      conflictMode: metadata.conflictMode,
      jobId,
      itemId,
      verifiedHash,
      onRecordJobTransferInTx: (identity) => {
        const result = recordUnloggedUploadBytesInTx(jobId, accountId, poolId, sizeBytes, metadata);
        return JSON.stringify({ ...result.metadata, ...identity });
      },
      onAfterCommit: () => releaseUploadJobResources(jobId),
    });
  } catch (err) {
    await deleteRemoteDriveFileWithFallback(accountId, poolId, metadata.fileId, driveData.id);
    markUploadJobFailed(jobId, itemId, accountId, poolId, sizeBytes, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

async function uploadResumableChunkInternal(params: {
  jobId: string;
  contentRangeHeader: string | null | undefined;
  localMd5Header?: string | null;
  bodyStream: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  ownerInstanceId?: string | null;
  isOwnerInstanceActive?: (instanceId: string) => boolean;
}): Promise<UploadChunkResult> {
  throwIfOwnerInstanceInactive(params.ownerInstanceId, params.isOwnerInstanceActive);
  const loaded = loadUploadJob(params.jobId);
  if (loaded.status === 'cancelled') {
    throw new UploadJobStateError(`Upload job '${params.jobId}' has been cancelled`);
  }
  if (loaded.status === 'completed') {
    const existing = await db.query.files.findFirst({
      where: and(eq(files.poolId, loaded.poolId), eq(files.id, loaded.metadata.fileId)),
    });
    return {
      jobId: loaded.jobId,
      status: 'completed',
      completed: true,
      offsetBytes: loaded.sizeBytes,
      totalBytes: loaded.sizeBytes,
      file: existing ?? undefined,
    };
  }
  if (loaded.status === 'failed') {
    throw new UploadJobStateError(`Upload job '${params.jobId}' failed and cannot accept chunks`);
  }

  if (loaded.status !== 'running' || !hasActiveUploadReservation(loaded.jobId)) {
    throw new UploadJobStateError(`Probe upload job '${loaded.jobId}' before sending more chunks`);
  }
  touchActiveUploadReservation(loaded.jobId, params.ownerInstanceId);

  let start = 0;
  let end = -1;
  let total = loaded.sizeBytes;
  let chunkLength = 0;
  let isFinalChunk = false;

  if (loaded.sizeBytes === 0) {
    isFinalChunk = true;
    chunkLength = 0;
  } else {
    const rawRange = params.contentRangeHeader?.trim();
    if (!rawRange) {
      throw new UploadValidationError('Content-Range header (bytes start-end/total) is required');
    }
    const match = CONTENT_RANGE_RE.exec(rawRange);
    if (!match) {
      throw new UploadValidationError(`Invalid Content-Range header: ${rawRange}`);
    }
    start = Number(match[1]);
    end = Number(match[2]);
    total = Number(match[3]);

    if (total !== loaded.sizeBytes) {
      throw new UploadValidationError(
        `Content-Range total (${total}) does not match job sizeBytes (${loaded.sizeBytes})`
      );
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= total) {
      throw new UploadValidationError(`Invalid byte bounds in Content-Range: ${rawRange}`);
    }

    chunkLength = end - start + 1;
    if (chunkLength > MAX_CHUNK_SIZE_BYTES) {
      throw new UploadValidationError(
        `Chunk size (${chunkLength} bytes) exceeds maximum single-chunk limit of ${MAX_CHUNK_SIZE_BYTES} bytes`
      );
    }
    if (start !== loaded.transferredBytes && start % CHUNK_ALIGNMENT_BYTES !== 0) {
      throw new UploadValidationError(
        `Chunk start offset (${start}) must align to ${CHUNK_ALIGNMENT_BYTES}-byte boundaries`
      );
    }
    isFinalChunk = end + 1 === total;
    if (!isFinalChunk && chunkLength % CHUNK_ALIGNMENT_BYTES !== 0) {
      throw new UploadValidationError(
        `Non-final chunk size (${chunkLength}) must be a multiple of ${CHUNK_ALIGNMENT_BYTES} bytes`
      );
    }
    if (!params.bodyStream) {
      throw new UploadValidationError('Chunk request body stream is missing');
    }
  }

  const chunkController = registerActiveUploadChunk(loaded.jobId);
  const signal = params.signal
    ? AbortSignal.any([params.signal, chunkController.signal])
    : chunkController.signal;
  let releaseChunkBudget: (() => void) | undefined;

  try {
    releaseChunkBudget = await acquireChunkMemoryBudget(chunkLength, signal);

    let workingHash: crypto.Hash | null = null;
    if (start === 0) {
      setActiveUploadHash(loaded.jobId, { hash: crypto.createHash('md5'), nextOffset: 0 });
      workingHash = crypto.createHash('md5');
    } else {
      const existingTracker = getActiveUploadHash(loaded.jobId);
      if (existingTracker && existingTracker.nextOffset === start) {
        workingHash = existingTracker.hash.copy();
      } else if (existingTracker) {
        deleteActiveUploadHash(loaded.jobId);
      }
    }

    let streamedBytes = 0;
    const bodyToSend =
      chunkLength === 0
        ? Buffer.alloc(0)
        : params.bodyStream!.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                streamedBytes += chunk.byteLength;
                if (streamedBytes > chunkLength) {
                  controller.error(
                    new UploadValidationError(
                      `Chunk stream exceeded Content-Range length (${chunkLength} bytes)`
                    )
                  );
                  return;
                }
                if (workingHash) {
                  workingHash.update(chunk);
                }
                controller.enqueue(chunk);
              },
            }),
            { signal }
          );

    const accessToken = await getAccessToken(loaded.accountId);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Length': String(chunkLength),
      'Content-Type': loaded.metadata.mimeType,
    };
    if (chunkLength > 0) {
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    }

    const requestInit: RequestInit & { duplex?: string } = {
      method: 'PUT',
      signal,
      headers,
      body: bodyToSend,
      ...(chunkLength > 0 ? { duplex: 'half' } : {}),
    };

    let driveRes: Response;
    try {
      driveRes = await fetch(loaded.driveSessionUri, requestInit);
    } catch (err) {
      if (workingHash && isFinalChunk && streamedBytes === chunkLength) {
        const tracker = getActiveUploadHash(loaded.jobId);
        if (tracker && tracker.nextOffset === start) {
          tracker.lastCompletedMd5 = workingHash.digest('hex').toLowerCase();
        }
      }
      recordUnloggedUploadBytes(
        loaded.jobId,
        loaded.accountId,
        loaded.poolId,
        Math.max(loaded.transferredBytes, start + streamedBytes)
      );
      throw err;
    } finally {
      clearActiveUploadChunk(loaded.jobId, chunkController);
    }

    if (driveRes.status === 404 || driveRes.status === 410) {
      recordUnloggedUploadBytes(
        loaded.jobId,
        loaded.accountId,
        loaded.poolId,
        Math.max(loaded.transferredBytes, start + streamedBytes)
      );
      releaseUploadJobResources(loaded.jobId);
      sqlite
        .prepare(`UPDATE transfer_jobs SET status = 'paused', pause_reason = 'SESSION_EXPIRED', updated_at = unixepoch() WHERE id = ?`)
        .run(loaded.jobId);
      throw new UploadSessionExpiredError(loaded.jobId);
    }

    if (driveRes.status === 308) {
      // Missing Range header on HTTP 308 means Drive has confirmed 0 bytes received.
      const confirmedOffset = Math.min(total, parseDrive308Offset(driveRes.headers.get('Range'), 0));

      if (workingHash && streamedBytes === chunkLength && confirmedOffset === end + 1) {
        setActiveUploadHash(loaded.jobId, { hash: workingHash, nextOffset: confirmedOffset });
      } else if (confirmedOffset === 0) {
        setActiveUploadHash(loaded.jobId, { hash: crypto.createHash('md5'), nextOffset: 0 });
      } else if (confirmedOffset === start) {
        const tracker = getActiveUploadHash(loaded.jobId);
        if (tracker && tracker.nextOffset === start) {
          tracker.lastCompletedMd5 = undefined;
        }
      } else {
        deleteActiveUploadHash(loaded.jobId);
      }

      persistUploadProgress(loaded, confirmedOffset);
      touchActiveUploadReservation(loaded.jobId, params.ownerInstanceId);
      const needsLocalMd5 =
        confirmedOffset > 0 && getActiveUploadHash(loaded.jobId)?.nextOffset !== confirmedOffset;

      return {
        jobId: loaded.jobId,
        status: 'running',
        completed: false,
        offsetBytes: confirmedOffset,
        totalBytes: total,
        needsLocalMd5,
      };
    }

    if (!driveRes.ok) {
      recordUnloggedUploadBytes(
        loaded.jobId,
        loaded.accountId,
        loaded.poolId,
        Math.max(loaded.transferredBytes, start + streamedBytes)
      );
      const errText = await driveRes.text().catch(() => '');
      throw new Error(`Google Drive chunk upload failed (${driveRes.status}): ${errText}`);
    }

    const driveData = (await driveRes.json()) as CompletedDriveUpload;

    if (chunkLength > 0 && streamedBytes !== chunkLength) {
      await deleteRemoteDriveFileWithFallback(loaded.accountId, loaded.poolId, loaded.metadata.fileId, driveData.id);
      const msg = `Chunk byte count mismatch: expected ${chunkLength}, streamed ${streamedBytes}`;
      markUploadJobFailed(
        loaded.jobId,
        loaded.itemId,
        loaded.accountId,
        loaded.poolId,
        Math.max(loaded.transferredBytes, start + streamedBytes),
        msg
      );
      throw new UploadIntegrityError(msg);
    }

    let serverComputedMd5: string | null = null;
    if (workingHash && (total === 0 || end + 1 === total)) {
      serverComputedMd5 = workingHash.digest('hex').toLowerCase();
    }
    deleteActiveUploadHash(loaded.jobId);

    const savedFile = await finishResumableUpload(loaded, driveData, params.localMd5Header, serverComputedMd5);

    return {
      jobId: loaded.jobId,
      status: 'completed',
      completed: true,
      offsetBytes: total,
      totalBytes: total,
      file: savedFile,
    };
  } catch (err) {
    if (isUploadAbortReason(err, signal)) {
      throw toUploadAbortError(signal);
    }
    throw err;
  } finally {
    clearActiveUploadChunk(loaded.jobId, chunkController);
    releaseChunkBudget?.();
  }
}

export function uploadResumableChunk(params: {
  jobId: string;
  contentRangeHeader: string | null | undefined;
  localMd5Header?: string | null;
  bodyStream: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  ownerInstanceId?: string | null;
  isOwnerInstanceActive?: (instanceId: string) => boolean;
}): Promise<UploadChunkResult> {
  return serializeJobChunk(params.jobId, () => uploadResumableChunkInternal(params));
}

async function probeOrResumeUploadJobInternal(
  jobId: string,
  verifyLocal?: {
    localPath?: string;
    sizeBytes?: number;
    mtimeMs?: number;
    localMd5?: string;
    ownerInstanceId?: string | null;
    isOwnerInstanceActive?: (instanceId: string) => boolean;
  }
): Promise<ProbeUploadResult> {
  const ownerInstanceId = verifyLocal?.ownerInstanceId ?? null;
  throwIfOwnerInstanceInactive(ownerInstanceId, verifyLocal?.isOwnerInstanceActive);
  const loaded = loadUploadJob(jobId);

  if (loaded.status === 'cancelled' || loaded.status === 'failed') {
    throw new UploadJobStateError(`Upload job '${jobId}' is ${loaded.status} and cannot be resumed`);
  }

  if (verifyLocal?.sizeBytes !== undefined && verifyLocal.sizeBytes !== loaded.sizeBytes) {
    throw new LocalFileChangedError(
      `Local file size changed (was ${loaded.sizeBytes}, now ${verifyLocal.sizeBytes}); aborting resume.`
    );
  }
  if (
    verifyLocal?.mtimeMs !== undefined &&
    loaded.mtimeMs !== null &&
    Math.round(verifyLocal.mtimeMs) !== Math.round(loaded.mtimeMs)
  ) {
    throw new LocalFileChangedError(
      `Local file mtimeMs changed (was ${loaded.mtimeMs}, now ${verifyLocal.mtimeMs}); aborting resume.`
    );
  }

  if (loaded.status === 'completed') {
    const existing = await db.query.files.findFirst({
      where: and(eq(files.poolId, loaded.poolId), eq(files.id, loaded.metadata.fileId)),
    });
    return {
      jobId: loaded.jobId,
      status: 'completed',
      offsetBytes: loaded.sizeBytes,
      totalBytes: loaded.sizeBytes,
      sessionRestarted: false,
      accountId: loaded.accountId,
      poolId: loaded.poolId,
      virtualPath: existing?.virtualPath ?? loaded.metadata.virtualPath,
      chunkSizeBytes: loaded.metadata.chunkSizeBytes,
      file: existing ?? undefined,
    };
  }

  const accessToken = await getAccessToken(loaded.accountId);
  const probeRes = await fetch(loaded.driveSessionUri, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${loaded.sizeBytes}`,
    },
  });

  if (probeRes.status === 308) {
    throwIfOwnerInstanceInactive(ownerInstanceId, verifyLocal?.isOwnerInstanceActive);
    const offsetBytes = Math.min(loaded.sizeBytes, parseDrive308Offset(probeRes.headers.get('Range'), 0));
    if (!hasActiveUploadReservation(loaded.jobId)) {
      if (offsetBytes > (loaded.metadata.recordedTransferBytes ?? 0)) {
        loaded.metadata.recordedTransferBytes = persistUploadTransferBytes(
          loaded.jobId, loaded.accountId, loaded.poolId, offsetBytes
        );
      }
      const inFlightKey = `${loaded.poolId}:${loaded.metadata.virtualPath}`;
      if (!claimInFlightUploadPathForOwner(loaded.poolId, loaded.metadata.virtualPath, loaded.jobId)) {
        throw new UploadConflictError(
          `An upload for "${loaded.metadata.fileName}" is already in progress at ${loaded.metadata.virtualPath}`
        );
      }
      let releaseCapacity: CapacityRelease;
      try {
        ({ release: releaseCapacity } = validateAndReserveTargetPlacement(
          loaded.accountId,
          loaded.sizeBytes,
          Date.now(),
          loaded.poolId,
          loaded.metadata.recordedTransferBytes
        ));
      } catch (err) {
        releaseInFlightUploadPath(loaded.poolId, loaded.metadata.virtualPath, loaded.jobId);
        throw err;
      }
      setActiveUploadReservation(loaded.jobId, {
        releaseCapacity,
        poolId: loaded.poolId,
        virtualPath: loaded.metadata.virtualPath,
        inFlightKey,
        token: loaded.jobId,
        ownerInstanceId,
        lastActivityAtMs: Date.now(),
      });
    } else {
      touchActiveUploadReservation(loaded.jobId, ownerInstanceId);
    }

    const existingTracker = getActiveUploadHash(loaded.jobId);
    if (existingTracker && existingTracker.nextOffset === offsetBytes) {
      existingTracker.lastCompletedMd5 = undefined;
    } else if (offsetBytes === 0) {
      setActiveUploadHash(loaded.jobId, { hash: crypto.createHash('md5'), nextOffset: 0 });
    } else {
      deleteActiveUploadHash(loaded.jobId);
    }

    persistUploadProgress(loaded, offsetBytes);
    const needsLocalMd5 = offsetBytes > 0 && getActiveUploadHash(loaded.jobId)?.nextOffset !== offsetBytes;

    return {
      jobId: loaded.jobId,
      status: 'running',
      offsetBytes,
      totalBytes: loaded.sizeBytes,
      sessionRestarted: false,
      needsLocalMd5,
      accountId: loaded.accountId,
      poolId: loaded.poolId,
      virtualPath: loaded.metadata.virtualPath,
      chunkSizeBytes: loaded.metadata.chunkSizeBytes,
    };
  }

  if (probeRes.status === 404 || probeRes.status === 410) {
    recordUnloggedUploadBytes(loaded.jobId, loaded.accountId, loaded.poolId, loaded.transferredBytes);
    releaseUploadJobResources(loaded.jobId);
    throwIfOwnerInstanceInactive(ownerInstanceId, verifyLocal?.isOwnerInstanceActive);

    const inFlightKey = `${loaded.poolId}:${loaded.metadata.virtualPath}`;
    if (!claimInFlightUploadPathForOwner(loaded.poolId, loaded.metadata.virtualPath, loaded.jobId)) {
      throw new UploadConflictError(
        `An upload for "${loaded.metadata.fileName}" is already in progress at ${loaded.metadata.virtualPath}`
      );
    }

    let releaseCapacity: CapacityRelease | undefined;
    try {
      ({ release: releaseCapacity } = validateAndReserveTargetPlacement(
        loaded.accountId,
        loaded.sizeBytes,
        Date.now(),
        loaded.poolId
      ));

      const rootFolderId = await getAccountRootFolderId(loaded.accountId);
      const drive = getDriveClient(loaded.accountId);
      const remoteParentFolderId =
        loaded.metadata.remoteParentFolderId ||
        (await ensureRemoteFolderHierarchy(drive, rootFolderId, path.posix.dirname(loaded.metadata.virtualPath)));

      const newSessionUri = await openDriveResumableSession({
        accountId: loaded.accountId,
        remoteParentFolderId,
        fileName: loaded.metadata.fileName,
        fileId: loaded.metadata.fileId,
        sizeBytes: loaded.sizeBytes,
        mimeType: loaded.metadata.mimeType,
        expectedMd5: loaded.metadata.expectedMd5,
      });

      if (ownerInstanceId && verifyLocal?.isOwnerInstanceActive && !verifyLocal.isOwnerInstanceActive(ownerInstanceId)) {
        void deleteDriveUploadSessionBestEffort(loaded.accountId, newSessionUri);
        throw new UploadAbortedError('Upload owner instance is no longer active');
      }

      const updatedMeta: UploadJobMetadata = {
        ...loaded.metadata,
        remoteParentFolderId,
        driveSessionUri: newSessionUri,
        recordedTransferBytes: 0,
      };

      sqlite.transaction(() => {
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET drive_session_uri = ?, transferred_bytes = 0, status = 'running', last_error = NULL, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(newSessionUri, loaded.itemId);
        sqlite
          .prepare(
            `UPDATE transfer_jobs
             SET status = 'running', transferred_bytes = 0, failed_items = 0, pause_reason = NULL, last_error = NULL,
                 metadata_json = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(JSON.stringify(updatedMeta), loaded.jobId);
      }).immediate();

      setActiveUploadReservation(loaded.jobId, {
        releaseCapacity,
        poolId: loaded.poolId,
        virtualPath: loaded.metadata.virtualPath,
        inFlightKey,
        token: loaded.jobId,
        ownerInstanceId,
        lastActivityAtMs: Date.now(),
      });
      setActiveUploadHash(loaded.jobId, { hash: crypto.createHash('md5'), nextOffset: 0 });
    } catch (err) {
      releaseCapacity?.();
      releaseInFlightUploadPath(loaded.poolId, loaded.metadata.virtualPath, loaded.jobId);
      throw err;
    }

    return {
      jobId: loaded.jobId,
      status: 'running',
      offsetBytes: 0,
      totalBytes: loaded.sizeBytes,
      sessionRestarted: true,
      needsLocalMd5: false,
      accountId: loaded.accountId,
      poolId: loaded.poolId,
      virtualPath: loaded.metadata.virtualPath,
      chunkSizeBytes: loaded.metadata.chunkSizeBytes,
    };
  }

  if (probeRes.ok) {
    const driveData = (await probeRes.json()) as CompletedDriveUpload;
    const tracker = getActiveUploadHash(loaded.jobId);
    const streamedMd5 = tracker?.nextOffset === loaded.sizeBytes
      ? tracker.hash.copy().digest('hex')
      : tracker?.lastCompletedMd5 ?? null;
    const savedFile = await finishResumableUpload(loaded, driveData, verifyLocal?.localMd5, streamedMd5);

    return {
      jobId: loaded.jobId,
      status: 'completed',
      offsetBytes: loaded.sizeBytes,
      totalBytes: loaded.sizeBytes,
      sessionRestarted: false,
      accountId: loaded.accountId,
      poolId: loaded.poolId,
      virtualPath: savedFile.virtualPath,
      chunkSizeBytes: loaded.metadata.chunkSizeBytes,
      file: savedFile,
    };
  }

  const errText = await probeRes.text().catch(() => '');
  throw new Error(`Drive upload resume probe failed (${probeRes.status}): ${errText}`);
}

export function probeOrResumeUploadJob(
  jobId: string,
  verifyLocal?: {
    localPath?: string;
    sizeBytes?: number;
    mtimeMs?: number;
    localMd5?: string;
    ownerInstanceId?: string | null;
    isOwnerInstanceActive?: (instanceId: string) => boolean;
  }
): Promise<ProbeUploadResult> {
  return serializeJobChunk(jobId, () => probeOrResumeUploadJobInternal(jobId, verifyLocal));
}

export function pauseUploadJob(
  jobId: string,
  reason: ManualUploadPauseReason = 'USER_PAUSED'
): Promise<PauseUploadResult> {
  abortActiveUploadChunk(jobId);
  return serializeJobChunk<PauseUploadResult>(jobId, async () => {
    const loaded = loadUploadJob(jobId);
    const { sizeBytes: totalBytes, transferredBytes: offsetBytes, status } = loaded;
    if (status === 'completed') {
      releaseUploadJobResources(jobId);
      return { jobId, status, offsetBytes: totalBytes, totalBytes, pauseReason: null };
    }
    if (status === 'paused') {
      releaseUploadJobResources(jobId);
      return { jobId, status, offsetBytes, totalBytes, pauseReason: loaded.pauseReason };
    }
    if (status !== 'running') {
      releaseUploadJobResources(jobId);
      throw new UploadJobStateError(`Upload job '${jobId}' is ${status} and cannot be paused`);
    }

    const lastError = pauseErrorMessageForReason(reason);
    persistUploadProgress(loaded, offsetBytes, reason, lastError ?? undefined);
    releaseUploadJobResources(jobId);
    return { jobId, status: 'paused', offsetBytes, totalBytes, pauseReason: reason };
  });
}

async function pauseOwnedUploadJobList(
  jobIds: string[],
  reason: ManualUploadPauseReason
): Promise<string[]> {
  const pausedJobIds: string[] = [];
  await Promise.all(
    jobIds.map(async (jobId) => {
      try {
        const result = await pauseUploadJob(jobId, reason);
        if (result.status === 'paused' && result.pauseReason === reason) {
          pausedJobIds.push(jobId);
        }
      } catch {
        releaseUploadJobResources(jobId);
      }
    })
  );
  return pausedJobIds;
}

export async function pauseUploadJobsForInstance(
  instanceId: string,
  reason: ManualUploadPauseReason = 'INSTANCE_PREEMPTED'
): Promise<PauseInstanceUploadsResult> {
  const abortedDirectUploads = abortDirectUploadsForInstance(instanceId);
  const jobIds = getActiveUploadJobIdsForInstance(instanceId);
  const pausedJobIds = await pauseOwnedUploadJobList(jobIds, reason);
  return { pausedJobIds, abortedDirectUploads };
}

export async function pauseAllInstanceUploadJobs(
  reason: 'LAN_ACCESS_REVOKED' | 'INSTANCE_PREEMPTED'
): Promise<PauseInstanceUploadsResult> {
  const abortedDirectUploads = abortAllInstanceDirectUploads();
  const jobIds = getAllInstanceOwnedUploadJobIds();
  const pausedJobIds = await pauseOwnedUploadJobList(jobIds, reason);
  return { pausedJobIds, abortedDirectUploads };
}

export async function sweepStaleRunningUploadJobs(options?: {
  nowMs?: number;
  idleTimeoutMs?: number;
}): Promise<{ pausedJobIds: string[] }> {
  const nowMs = options?.nowMs ?? Date.now();
  const idleTimeoutMs = Math.max(1, options?.idleTimeoutMs ?? DEFAULT_UPLOAD_IDLE_TIMEOUT_MS);
  const candidateIds = new Set<string>(getStaleUploadReservationJobIds(nowMs, idleTimeoutMs));

  const cutoffEpochSec = Math.floor((nowMs - idleTimeoutMs) / 1000);
  const staleDbRows = sqlite
    .prepare(
      `SELECT id FROM transfer_jobs
       WHERE kind = 'upload' AND status = 'running' AND updated_at <= ?`
    )
    .all(cutoffEpochSec) as Array<{ id: string }>;

  for (const row of staleDbRows) {
    if (!hasActiveUploadReservation(row.id) && !hasActiveUploadChunk(row.id)) {
      candidateIds.add(row.id);
    }
  }

  const pausedJobIds = await pauseOwnedUploadJobList(Array.from(candidateIds), 'UPLOAD_IDLE_TIMEOUT');
  return { pausedJobIds };
}

export function startUploadJobSweeper(options?: {
  intervalMs?: number;
  idleTimeoutMs?: number;
}): () => void {
  const intervalMs = Math.max(1_000, options?.intervalMs ?? DEFAULT_UPLOAD_SWEEP_INTERVAL_MS);
  const idleTimeoutMs = Math.max(1, options?.idleTimeoutMs ?? DEFAULT_UPLOAD_IDLE_TIMEOUT_MS);
  const timer = setInterval(() => {
    void sweepStaleRunningUploadJobs({ idleTimeoutMs }).catch((err) => {
      console.warn(
        'Stale upload job sweep failed:',
        err instanceof Error ? err.message : String(err)
      );
    });
  }, intervalMs);
  timer.unref();
  setUploadJobSweeperTimer(timer);
  return stopUploadJobSweeper;
}

async function cancelUploadJobInternal(jobId: string): Promise<{ jobId: string; status: 'cancelled' | 'completed' }> {
  const loaded = loadUploadJob(jobId);

  if (loaded.status === 'completed' || loaded.status === 'cancelled') {
    return { jobId, status: loaded.status };
  }
  recordUnloggedUploadBytes(loaded.jobId, loaded.accountId, loaded.poolId, loaded.transferredBytes);
  releaseUploadJobResources(jobId);
  await deleteDriveUploadSessionBestEffort(loaded.accountId, loaded.driveSessionUri);

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE transfer_job_items
         SET status = 'cancelled', updated_at = unixepoch()
         WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
      )
      .run(jobId);
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch()
         WHERE id = ? AND status != 'completed'`
      )
      .run(jobId);
  }).immediate();

  return { jobId, status: 'cancelled' };
}

export function cancelUploadJob(jobId: string): Promise<{ jobId: string; status: 'cancelled' | 'completed' }> {
  abortActiveUploadChunk(jobId);
  return serializeJobChunk(jobId, () => cancelUploadJobInternal(jobId));
}
