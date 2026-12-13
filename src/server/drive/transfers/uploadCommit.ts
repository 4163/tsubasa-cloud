import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bumpPoolRevision, sqlite } from '../../db/index.js';
import type { FileRecord } from '../../db/schema.js';
import {
  invalidatePooledStorageOverview,
  recordTransferSync,
  selectAndReservePlacementForFile,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { getDriveClient } from '../core/client.js';
import {
  SharePoolReadOnlyError,
  UploadConflictError,
  UploadValidationError,
  validateItemName,
} from '../core/errors.js';
import {
  ensureLocalParentFolders,
  formatFolderId,
  hasInFlightUploadPath,
} from '../core/localIndex.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import { allocateUniqueVirtualPath, displaceTrashedFileAtPath } from '../operations/db.js';
import { deleteDriveFileWithOutboxFallback, enqueueDriveOutbox } from '../outbox/worker.js';

export type UploadConflictMode = 'reject' | 'replace' | 'keep_both';
export type ResumableUploadConflictMode = 'reject' | 'replace' | 'keep_both' | 'skip';

export interface UploadOptions {
  virtualPath: string;
  sizeBytes: number;
  mimeType?: string;
  hash?: string;
  targetAccountId?: string;
  poolId?: number;
  conflictMode?: UploadConflictMode;
}

export interface ResumableSessionInfo {
  fileId: string;
  accountId: string;
  poolId: number;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  uploadLocation: string;
}

export interface ActiveUploadFileRow {
  id: string;
  account_id: string;
  drive_file_id: string;
  size_bytes: number;
}

export type UploadConflictResolution =
  | {
      skipped: true;
      existingFileId: string;
      poolId: number;
      virtualPath: string;
    }
  | {
      skipped: false;
      virtualPath: string;
      existingActive: ActiveUploadFileRow | undefined;
    };

export function validateUploadPath(rawPath: string): string {
  const normalized = normalizeVirtualPath(rawPath);
  if (normalized === '/') {
    throw new UploadValidationError('Upload virtualPath cannot be root "/"');
  }
  for (const segment of normalized.split('/').filter(Boolean)) {
    try {
      validateItemName(segment);
    } catch (err) {
      throw new UploadValidationError(err instanceof Error ? err.message : String(err));
    }
  }
  return normalized;
}

export function resolveUploadPoolIdSync(poolIdOption?: number, targetAccountId?: string): number {
  let poolId = poolIdOption ?? 1;
  if (targetAccountId) {
    const accRow = sqlite
      .prepare('SELECT pool_id as poolId FROM accounts WHERE id = ? LIMIT 1')
      .get(targetAccountId) as { poolId: number } | undefined;
    if (accRow) {
      poolId = accRow.poolId;
    }
  }
  if (isSharePoolId(poolId)) {
    throw new SharePoolReadOnlyError('Uploading directly to Share Pool is disabled');
  }
  return poolId;
}

export function allocateKeepBothUploadPath(poolId: number, basePath: string): string {
  const checkActiveStmt = sqlite.prepare(
    'SELECT 1 FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  return allocateUniqueVirtualPath({
    targetDir: path.posix.dirname(basePath),
    baseName: path.posix.basename(basePath),
    kind: 'file',
    style: 'numbered',
    startCounter: 1,
    isTaken: (candidatePath) =>
      hasInFlightUploadPath(poolId, candidatePath) || Boolean(checkActiveStmt.get(poolId, candidatePath)),
  });
}

export function resolveUploadConflictAndPath(params: {
  poolId: number;
  initialVirtualPath: string;
  conflictMode: ResumableUploadConflictMode;
}): UploadConflictResolution {
  const { poolId, initialVirtualPath, conflictMode } = params;
  const existingActive = sqlite
    .prepare(
      'SELECT id, account_id, drive_file_id, size_bytes FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
    )
    .get(poolId, initialVirtualPath) as ActiveUploadFileRow | undefined;

  let virtualPath = initialVirtualPath;
  const initialInFlight = hasInFlightUploadPath(poolId, initialVirtualPath);

  if (existingActive) {
    if (conflictMode === 'skip') {
      return {
        skipped: true,
        existingFileId: existingActive.id,
        poolId,
        virtualPath: initialVirtualPath,
      };
    }
    if (conflictMode === 'reject') {
      throw new UploadConflictError(
        `A file named "${path.posix.basename(initialVirtualPath)}" already exists at ${initialVirtualPath}`
      );
    }
    if (conflictMode === 'keep_both') {
      virtualPath = allocateKeepBothUploadPath(poolId, initialVirtualPath);
    } else if (initialInFlight) {
      throw new UploadConflictError(
        `An upload for "${path.posix.basename(initialVirtualPath)}" is already in progress at ${initialVirtualPath}`
      );
    }
  } else if (initialInFlight) {
    if (conflictMode === 'keep_both') {
      virtualPath = allocateKeepBothUploadPath(poolId, initialVirtualPath);
    } else {
      throw new UploadConflictError(
        `An upload for "${path.posix.basename(initialVirtualPath)}" is already in progress at ${initialVirtualPath}`
      );
    }
  }

  return { skipped: false, virtualPath, existingActive };
}

export function selectOrValidateAndReserveUploadAccount(params: {
  poolId: number;
  virtualPath: string;
  sizeBytes: number;
  conflictMode: ResumableUploadConflictMode;
  targetAccountId?: string;
  existingActiveAccountId?: string;
  nowMs?: number;
}): { accountId: string; releaseCapacity: () => void } {
  const now = params.nowMs ?? Date.now();
  if (params.targetAccountId) {
    const { account, release } = validateAndReserveTargetPlacement(
      params.targetAccountId,
      params.sizeBytes,
      now,
      params.poolId
    );
    return { accountId: account.id, releaseCapacity: release };
  }
  if (params.conflictMode === 'replace' && params.existingActiveAccountId) {
    try {
      const { account, release } = validateAndReserveTargetPlacement(
        params.existingActiveAccountId,
        params.sizeBytes,
        now,
        params.poolId
      );
      return { accountId: account.id, releaseCapacity: release };
    } catch {
      const { decision, release } = selectAndReservePlacementForFile(
        { virtualPath: params.virtualPath, sizeBytes: params.sizeBytes },
        now,
        params.poolId
      );
      return { accountId: decision.accountId, releaseCapacity: release };
    }
  }
  const { decision, release } = selectAndReservePlacementForFile(
    { virtualPath: params.virtualPath, sizeBytes: params.sizeBytes },
    now,
    params.poolId
  );
  return { accountId: decision.accountId, releaseCapacity: release };
}

export function buildDriveMultipartBody(
  metadata: Record<string, unknown>,
  mimeType: string,
  payloadBuffer: Buffer
): { boundary: string; bodyBuffer: Buffer<ArrayBuffer> } {
  const boundary = `tsubasa_${randomUUID().replace(/-/g, '')}`;
  const metadataPart =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const closingPart = `\r\n--${boundary}--`;
  const bodyBuffer = Buffer.concat([
    Buffer.from(metadataPart, 'utf8'),
    payloadBuffer,
    Buffer.from(closingPart, 'utf8'),
  ]);
  return { boundary, bodyBuffer };
}

export async function deleteRemoteDriveFileWithFallback(
  accountId: string,
  poolId: number,
  fileId: string,
  driveFileId: string
): Promise<void> {
  let drive: ReturnType<typeof getDriveClient>;
  try {
    drive = getDriveClient(accountId);
  } catch (err) {
    console.warn(`Failed to delete mismatched/aborted Drive file ${driveFileId} on ${accountId}:`, err);
    enqueueDriveOutbox([
      {
        accountId,
        poolId,
        opType: 'file_delete',
        driveFileId,
        payload: { fileId, driveFileId },
      },
    ]);
    return;
  }

  await deleteDriveFileWithOutboxFallback(drive, {
    accountId,
    poolId,
    fileId,
    driveFileId,
    contextLabel: `upload cleanup on ${accountId}`,
  });
}

export function commitUploadedFileToSqlite(params: {
  fileId: string;
  poolId: number;
  virtualPath: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  resolvedHash: string | null;
  accountId: string;
  driveFileId: string;
  conflictMode?: ResumableUploadConflictMode;
  jobId?: string;
  itemId?: string;
  verifiedHash?: string | null;
  onRecordJobTransferInTx?: () => string | null;
  onAfterCommit?: () => void;
}): FileRecord {
  const {
    fileId,
    poolId,
    virtualPath,
    fileName,
    sizeBytes,
    mimeType,
    resolvedHash,
    accountId,
    driveFileId,
    conflictMode = 'reject',
    jobId,
    itemId,
    verifiedHash,
    onRecordJobTransferInTx,
    onAfterCommit,
  } = params;

  const parentDir = path.posix.dirname(virtualPath);
  const folderId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);

  sqlite.transaction(() => {
    const oldActiveRow = sqlite
      .prepare(
        'SELECT id, account_id, drive_file_id, size_bytes FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
      )
      .get(poolId, virtualPath) as ActiveUploadFileRow | undefined;

    if (oldActiveRow && (conflictMode === 'reject' || conflictMode === 'skip')) {
      throw new UploadConflictError(
        `A file named "${fileName}" already exists at ${virtualPath}`
      );
    }

    ensureLocalParentFolders(virtualPath, poolId);
    displaceTrashedFileAtPath(poolId, virtualPath, { appendShortId: true });

    if (oldActiveRow && oldActiveRow.drive_file_id !== driveFileId) {
      enqueueDriveOutbox([
        {
          accountId: oldActiveRow.account_id,
          poolId,
          opType: 'file_delete',
          driveFileId: oldActiveRow.drive_file_id,
          payload: { fileId: oldActiveRow.id, driveFileId: oldActiveRow.drive_file_id },
        },
      ]);
    }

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
        virtualPath,
        fileName,
        sizeBytes,
        mimeType,
        resolvedHash,
        accountId,
        driveFileId,
        folderId
      );

    if (oldActiveRow) {
      if (oldActiveRow.account_id === accountId) {
        const netDelta = sizeBytes - oldActiveRow.size_bytes;
        sqlite
          .prepare('UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes + ?), updated_at = unixepoch() WHERE id = ?')
          .run(netDelta, accountId);
      } else {
        sqlite
          .prepare('UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?')
          .run(oldActiveRow.size_bytes, oldActiveRow.account_id);
        sqlite
          .prepare('UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?')
          .run(sizeBytes, accountId);
      }
    } else {
      sqlite
        .prepare('UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?')
        .run(sizeBytes, accountId);
    }

    let updatedMetaJson: string | null = null;
    if (onRecordJobTransferInTx) {
      updatedMetaJson = onRecordJobTransferInTx();
    } else if (sizeBytes > 0) {
      recordTransferSync(accountId, 'upload', sizeBytes, Date.now(), poolId);
    }

    if (itemId) {
      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET status = 'completed',
               dest_drive_file_id = ?,
               verified_hash = ?,
               transferred_bytes = ?,
               last_error = NULL,
               updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(driveFileId, verifiedHash ?? resolvedHash, sizeBytes, itemId);
    }

    if (jobId) {
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'completed',
               completed_items = 1,
               failed_items = 0,
               transferred_bytes = ?,
               last_error = NULL,
               metadata_json = COALESCE(?, metadata_json),
               completed_at = unixepoch(),
               updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(sizeBytes, updatedMetaJson, jobId);
    }
  }).immediate();

  onAfterCommit?.();
  invalidatePooledStorageOverview(poolId);
  bumpPoolRevision(poolId);

  const saved = sqlite
    .prepare(
      `SELECT
         id,
         pool_id as poolId,
         virtual_path as virtualPath,
         name,
         size_bytes as sizeBytes,
         mime_type as mimeType,
         hash,
         account_id as accountId,
         drive_file_id as driveFileId,
         folder_id as folderId,
         is_trashed as isTrashed,
         trashed_at as trashedAt,
         created_at as createdAt,
         updated_at as updatedAt
       FROM files
       WHERE pool_id = ? AND virtual_path = ?
       LIMIT 1`
    )
    .get(poolId, virtualPath) as
    | {
        id: string;
        poolId: number;
        virtualPath: string;
        name: string;
        sizeBytes: number;
        mimeType: string;
        hash: string | null;
        accountId: string;
        driveFileId: string;
        folderId: string | null;
        isTrashed: number;
        trashedAt: number | null;
        createdAt: number;
        updatedAt: number;
      }
    | undefined;

  if (!saved) {
    throw new Error(`Uploaded file missing from SQLite index: ${virtualPath}`);
  }

  return {
    ...saved,
    isTrashed: Boolean(saved.isTrashed),
    trashedAt: saved.trashedAt !== null ? new Date(saved.trashedAt * 1000) : null,
    createdAt: new Date(saved.createdAt * 1000),
    updatedAt: new Date(saved.updatedAt * 1000),
  };
}
