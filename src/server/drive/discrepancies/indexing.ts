import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { db, sqlite } from '../../db/index.js';
import { accounts, files } from '../../db/schema.js';
import { eq, and } from 'drizzle-orm';
import { getDriveClient } from '../core/client.js';
import { scaleDriveDelayMs } from '../core/endpoint.js';
import { buildTsubasaAppProperties, getClearedAppPropertiesRequest } from '../core/appProperties.js';
import {
  formatDriveErrorMessage,
  isDriveNotFoundError,
  ItemConflictError,
  withDriveRetry,
  runBoundedConcurrency,
} from '../core/errors.js';
import {
  deletePendingDriveSyncRow,
  ensureLocalParentFolders,
  insertFolderRecord,
  formatFolderId,
  extractFolderPaths,
  upsertFileStmt,
  pendingAppPropertyDriveIds,
  isMutationLocked,
  tryAcquireMutationLock,
  releaseMutationLock,
  tryAcquireKeptLock,
  releaseKeptLock,
  trackInFlightMetadataStamp,
  waitForInFlightMetadataStamps,
} from '../core/localIndex.js';
import { displaceTrashedFileAtPath } from '../operations/db.js';
import { scheduleOutboxDrain } from '../outbox/worker.js';
import {
  bumpScanGeneration,
  invalidateDiscrepancyCache,
  removeDriveIdFromCachedReport,
} from './cache.js';
import type { AppPropertyStamp, CommitIndexedFileParams } from './types.js';

export const DRIVE_BATCH_CONCURRENCY = 10;
const PENDING_SYNC_RETRY_DELAY_MS = 60_000;
const PENDING_SYNC_GRACE_WINDOW_MS = 30_000;

export function acquireMutationLock(accountId: string, driveFileId: string): string {
  const key = tryAcquireMutationLock(accountId, driveFileId);
  if (!key) {
    throw new ItemConflictError('This file is already being resolved. Retry after it finishes.');
  }
  return key;
}

export function acquireKeptLock(accountId: string, driveFileId: string): string {
  const key = tryAcquireKeptLock(accountId, driveFileId);
  if (!key) {
    throw new ItemConflictError('The kept copy is currently being resolved. Retry after it finishes.');
  }
  return key;
}

export { releaseMutationLock, releaseKeptLock };

type SqliteStmt = Database.Statement<unknown[], unknown>;

let _selectPendingDriveSyncStmt: SqliteStmt | null = null;
function getSelectPendingDriveSyncStmt(): SqliteStmt {
  if (!_selectPendingDriveSyncStmt) {
    _selectPendingDriveSyncStmt = sqlite.prepare(
      'SELECT 1 FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ? LIMIT 1'
    );
  }
  return _selectPendingDriveSyncStmt;
}

let _upsertPendingDriveSyncStmt: SqliteStmt | null = null;
function getUpsertPendingDriveSyncStmt(): SqliteStmt {
  if (!_upsertPendingDriveSyncStmt) {
    _upsertPendingDriveSyncStmt = sqlite.prepare(`
      INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at)
      VALUES (?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(account_id, drive_file_id) DO UPDATE SET
        virtual_path = excluded.virtual_path,
        file_id = excluded.file_id,
        attempts = 0,
        last_error = NULL,
        next_retry_at = excluded.next_retry_at
    `);
  }
  return _upsertPendingDriveSyncStmt;
}

let _markPendingDriveSyncFailedStmt: SqliteStmt | null = null;
function getMarkPendingDriveSyncFailedStmt(): SqliteStmt {
  if (!_markPendingDriveSyncFailedStmt) {
    _markPendingDriveSyncFailedStmt = sqlite.prepare(`
      UPDATE pending_drive_sync
      SET attempts = attempts + 1, last_error = ?, next_retry_at = ?
      WHERE account_id = ? AND drive_file_id = ?
    `);
  }
  return _markPendingDriveSyncFailedStmt;
}

let _selectActiveByPathStmt: SqliteStmt | null = null;
function getSelectActiveByPathStmt(): SqliteStmt {
  if (!_selectActiveByPathStmt) {
    _selectActiveByPathStmt = sqlite.prepare(
      'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
    );
  }
  return _selectActiveByPathStmt;
}

let _selectIdByDriveIdStmt: SqliteStmt | null = null;
function getSelectIdByDriveIdStmt(): SqliteStmt {
  if (!_selectIdByDriveIdStmt) {
    _selectIdByDriveIdStmt = sqlite.prepare(
      'SELECT id FROM files WHERE drive_file_id = ? AND account_id = ? LIMIT 1'
    );
  }
  return _selectIdByDriveIdStmt;
}

let _deleteByDriveIdStmt: SqliteStmt | null = null;
function getDeleteByDriveIdStmt(): SqliteStmt {
  if (!_deleteByDriveIdStmt) {
    _deleteByDriveIdStmt = sqlite.prepare('DELETE FROM files WHERE drive_file_id = ? AND account_id = ?');
  }
  return _deleteByDriveIdStmt;
}

let _deleteByIdStmt: SqliteStmt | null = null;
function getDeleteByIdStmt(): SqliteStmt {
  if (!_deleteByIdStmt) {
    _deleteByIdStmt = sqlite.prepare('DELETE FROM files WHERE id = ?');
  }
  return _deleteByIdStmt;
}

let _selectIdOwnerStmt: SqliteStmt | null = null;
function getSelectIdOwnerStmt(): SqliteStmt {
  if (!_selectIdOwnerStmt) {
    _selectIdOwnerStmt = sqlite.prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1');
  }
  return _selectIdOwnerStmt;
}

export function clearPendingDriveSync(accountId: string, driveFileId: string): void {
  pendingAppPropertyDriveIds.delete(driveFileId);
  deletePendingDriveSyncRow(accountId, driveFileId);
}

export function resetDiscrepancyIndexingStmtsForTests(): void {
  _selectPendingDriveSyncStmt = null;
  _upsertPendingDriveSyncStmt = null;
  _markPendingDriveSyncFailedStmt = null;
  _selectActiveByPathStmt = null;
  _selectIdByDriveIdStmt = null;
  _deleteByDriveIdStmt = null;
  _deleteByIdStmt = null;
  _selectIdOwnerStmt = null;
}

export function upsertIndexedFileInCurrentTx(params: CommitIndexedFileParams): string {
  const {
    poolId,
    accountId,
    driveFileId,
    virtualPath,
    fileName,
    sizeBytes,
    mimeType,
    hash,
    preferredFileId,
    resolvedFileId,
    trashSuffix,
    ensuredFolders,
    markPendingDriveSync,
    replacedActiveFile,
  } = params;

  if (replacedActiveFile && replacedActiveFile.driveFileId !== driveFileId) {
    if (replacedActiveFile.id) {
      getDeleteByIdStmt().run(replacedActiveFile.id);
    }

  }

  const activeOccupant = getSelectActiveByPathStmt().get(poolId, virtualPath) as
    | { id: string; account_id: string; drive_file_id: string }
    | undefined;
  if (
    activeOccupant &&
    (activeOccupant.account_id !== accountId || activeOccupant.drive_file_id !== driveFileId)
  ) {
    throw new ItemConflictError(`An active file already exists at "${virtualPath}"`);
  }

  const existingByDrive = resolvedFileId
    ? undefined
    : (getSelectIdByDriveIdStmt().get(driveFileId, accountId) as { id: string } | undefined);

  getDeleteByDriveIdStmt().run(driveFileId, accountId);
  displaceTrashedFileAtPath(poolId, virtualPath, { suffix: trashSuffix });

  if (ensuredFolders) {
    const folderPaths = extractFolderPaths(virtualPath);
    for (let i = folderPaths.length - 1; i >= 0; i--) {
      if (ensuredFolders.has(folderPaths[i])) continue;
      insertFolderRecord(folderPaths[i], poolId);
      ensuredFolders.add(folderPaths[i]);
    }
  } else {
    ensureLocalParentFolders(virtualPath, poolId);
  }

  let fileId = resolvedFileId;
  if (!fileId) {
    const candidateId = preferredFileId || existingByDrive?.id || driveFileId;
    const idCollision = getSelectIdOwnerStmt().get(candidateId) as
      | { id: string; drive_file_id: string; account_id: string }
      | undefined;
    fileId =
      idCollision && (idCollision.drive_file_id !== driveFileId || idCollision.account_id !== accountId)
        ? randomUUID()
        : candidateId;
  }

  const parentDir = path.posix.dirname(virtualPath);
  const folderId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);

  upsertFileStmt.run(
    fileId,
    poolId,
    virtualPath,
    fileName ?? path.posix.basename(virtualPath),
    sizeBytes,
    mimeType,
    hash,
    accountId,
    driveFileId,
    folderId,
    0
  );

  if (markPendingDriveSync) {
    getUpsertPendingDriveSyncStmt().run(
      accountId,
      driveFileId,
      virtualPath,
      fileId,
      Date.now() + scaleDriveDelayMs(PENDING_SYNC_GRACE_WINDOW_MS)
    );
  }

  return fileId;
}

export function commitIndexedFileTx(params: CommitIndexedFileParams): string {
  return sqlite.transaction(() => upsertIndexedFileInCurrentTx(params))();
}

export async function stampAcceptedAppProperties(accountId: string, stamps: AppPropertyStamp[]): Promise<void> {
  let anyFailed = false;
  const retryDelayMs = scaleDriveDelayMs(PENDING_SYNC_RETRY_DELAY_MS);
  try {
    const drive = getDriveClient(accountId);
    await runBoundedConcurrency(stamps, DRIVE_BATCH_CONCURRENCY, async (stamp) => {
      const shouldSkipStamp = (): boolean =>
        isMutationLocked(accountId, stamp.driveFileId) ||
        !sqlite.open ||
        !getSelectPendingDriveSyncStmt().get(accountId, stamp.driveFileId);

      if (shouldSkipStamp()) {
        pendingAppPropertyDriveIds.delete(stamp.driveFileId);
        return;
      }

      await trackInFlightMetadataStamp(accountId, stamp.driveFileId, async () => {
        try {
          let skipped = false;
          await withDriveRetry(async () => {
            if (shouldSkipStamp()) {
              skipped = true;
              return;
            }
            await drive.files.update(
              {
                fileId: stamp.driveFileId,
                requestBody: {
                  appProperties: buildTsubasaAppProperties({
                    virtualId: stamp.fileId,
                  }),
                },
                supportsAllDrives: false,
              },
              { retry: false }
            );
          });
          if (!skipped && sqlite.open) {
            deletePendingDriveSyncRow(accountId, stamp.driveFileId);
          }
        } catch (err) {
          if (isDriveNotFoundError(err)) {
            if (sqlite.open) {
              deletePendingDriveSyncRow(accountId, stamp.driveFileId);
            }
            return;
          }
          if (shouldSkipStamp()) {
            return;
          }
          anyFailed = true;
          const message = formatDriveErrorMessage(err);
          if (sqlite.open) {
            getMarkPendingDriveSyncFailedStmt().run(
              message,
              Date.now() + retryDelayMs,
              accountId,
              stamp.driveFileId
            );
          }
          console.warn(`Failed to stamp appProperties on ${stamp.driveFileId} (${accountId}):`, err);
        } finally {
          pendingAppPropertyDriveIds.delete(stamp.driveFileId);
        }
      });
    });
    if (anyFailed) {
      scheduleOutboxDrain(retryDelayMs);
    }
  } catch (err) {
    const message = formatDriveErrorMessage(err);
    const nextRetryAt = Date.now() + retryDelayMs;
    console.warn(`Failed to initialize Drive client for appProperties stamp (${accountId}):`, err);
    for (const stamp of stamps) {
      if (sqlite.open) {
        getMarkPendingDriveSyncFailedStmt().run(message, nextRetryAt, accountId, stamp.driveFileId);
      }
      pendingAppPropertyDriveIds.delete(stamp.driveFileId);
    }
    if (stamps.length > 0) {
      scheduleOutboxDrain(retryDelayMs);
    }
  }
}

export async function performEjectFileToDriveRoot(accountId: string, driveFileId: string): Promise<void> {
  let lockKey: string | null = null;
  try {
    lockKey = acquireMutationLock(accountId, driveFileId);
    const account = await db.query.accounts.findFirst({
      where: eq(accounts.id, accountId),
    });

    if (!account || !account.rootFolderId) {
      throw new Error(`Account ${accountId} does not have a registered root folder`);
    }

    const drive = getDriveClient(accountId);

    const fileRes = await withDriveRetry(() =>
      drive.files.get({
        fileId: driveFileId,
        fields: 'parents',
        supportsAllDrives: false,
      })
    );
    const currentParents = fileRes.data.parents || [];
    const removableParents = currentParents.filter((parentId) => parentId !== 'root');
    const removeParents =
      removableParents.length > 0
        ? removableParents.join(',')
        : currentParents.includes('root')
          ? undefined
          : account.rootFolderId;

    await waitForInFlightMetadataStamps(accountId, driveFileId);

    await withDriveRetry(() =>
      drive.files.update({
        fileId: driveFileId,
        addParents: 'root',
        ...(removeParents ? { removeParents } : {}),
        requestBody: {
          appProperties: getClearedAppPropertiesRequest(),
        },
        supportsAllDrives: false,
      })
    );

    await db.delete(files).where(and(eq(files.driveFileId, driveFileId), eq(files.accountId, accountId)));
    clearPendingDriveSync(accountId, driveFileId);
    removeDriveIdFromCachedReport(accountId, driveFileId);
    bumpScanGeneration(accountId);
  } catch (err) {
    if (err instanceof ItemConflictError) {
      invalidateDiscrepancyCache(accountId);
    }
    throw err;
  } finally {
    releaseMutationLock(lockKey);
  }
}
