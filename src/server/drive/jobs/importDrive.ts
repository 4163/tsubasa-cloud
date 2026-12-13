import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { bumpPoolRevision, sqlite } from '../../db/index.js';
import {
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  recordTransferSync,
  selectAndReservePlacementForFile,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getDriveClient } from '../core/client.js';
import {
  getDriveErrorStatus,
  ItemConflictError,
  ItemNotFoundError,
  normalizeMd5,
  SharePoolReadOnlyError,
  UploadJobStateError,
} from '../core/errors.js';
import { ensureLocalParentFolders, formatFolderId } from '../core/localIndex.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import {
  acquireSourceOAuthClient,
  tryLoadCachedSourceDriveNonInteractive,
  type AcquiredSourceDriveClient,
  type SourceAuthScopeMode,
} from '../core/sourceAuth.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import { allocateUniqueVirtualPath, displaceTrashedFileAtPath } from '../operations/db.js';
import { deleteDriveFileWithOutboxFallback, enqueueDriveOutbox } from '../outbox/worker.js';
import {
  copyDriveFileWithAclRetry,
  ensureExternalFolderShareForJob,
  EXTERNAL_ACL_PROPAGATION_BACKOFF_MS,
  findOrVerifyExistingRemoteCopy,
  incrementTransferJobProgress,
  reconcileTransferJobCounters,
  revokeExternalImportJobShares,
} from './helpers.js';
import {
  detectIsRootFolder,
  parseDriveFolderIdOrUrl,
  scanExternalDriveTree,
  type ImportDriveConflictMode,
  type ImportDriveMode,
  type ImportDrivePlanOptions,
} from './importDriveScan.js';
import { streamExternalFileToTarget } from './importDriveStream.js';

export interface ImportDriveStartOptions extends ImportDrivePlanOptions {
  wait?: boolean;
}

export interface ImportDriveJobResult {
  jobId: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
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
  pauseReason: string | null;
  lastError: string | null;
  queued: boolean;
}

interface ImportDriveJobMetadata {
  sourceFolderId: string;
  isRootTarget: boolean;
  destPath: string;
  sourceAuthPath: string;
  sourceScopeMode: SourceAuthScopeMode;
  sourceEmail: string | null;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  homeDir?: string;
  noBrowser?: boolean;
}

const activeImportJobs = new Map<string, Promise<ImportDriveJobResult>>();
const cancelledImportJobs = new Set<string>();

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

export function resetImportDriveStateForTests(): void {
  activeImportJobs.clear();
  cancelledImportJobs.clear();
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

  let meta: Partial<ImportDriveJobMetadata> = {};
  if (row.metadataJson) {
    try {
      meta = JSON.parse(row.metadataJson) as Partial<ImportDriveJobMetadata>;
    } catch {
      meta = {};
    }
  }

  return {
    jobId: row.id,
    status: row.status,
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
    pauseReason: row.pauseReason,
    lastError: row.lastError,
    queued,
  };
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

function isDailyTransferCapError(err: unknown): boolean {
  if (!(err instanceof InsufficientStorageError)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return msg.includes('750 gb') || msg.includes('daily transfer quota');
}

async function executeImportDriveJobInternal(
  jobId: string,
  preAcquiredSourceAuth?: AcquiredSourceDriveClient
): Promise<ImportDriveJobResult> {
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

  const meta = job.metadataJson
    ? (JSON.parse(job.metadataJson) as ImportDriveJobMetadata)
    : null;
  if (!meta) {
    throw new Error(`Import job '${jobId}' is missing metadata_json`);
  }

  const poolId = job.poolId ?? 1;
  const sourceAuth =
    preAcquiredSourceAuth ??
    (await acquireSourceOAuthClient({
      credPath: meta.sourceAuthPath,
      scopeMode: meta.sourceScopeMode,
      noBrowser: meta.noBrowser,
      homeDir: meta.homeDir,
    }));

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
    .all(jobId) as Array<{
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
  }>;

  const streamFallbackFolders = new Set<string>();
  const touchedAccounts = new Set<string>();
  let pausedForDailyCap = false;
  let pauseMessage: string | null = null;
  let fatalError: string | null = null;
  let shareRevokeWarning: string | null = null;

  const checkExistingActiveFileStmt = sqlite.prepare(
    'SELECT id, account_id as accountId, drive_file_id as driveFileId, size_bytes as sizeBytes, hash FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkExistingFolderStmt = sqlite.prepare(
    'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );

  try {
    for (const item of pendingItems) {
      if (cancelledImportJobs.has(jobId)) {
        break;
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
                 SET status = 'skipped', skip_reason = 'skipped_conflict', updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(item.id);
            incrementTransferJobProgress(jobId, { skippedDelta: 1 });
          }).immediate();
          continue;
        }
        if (meta.conflictMode === 'reject') {
          const msg = `Destination path already exists: ${currentDestVirtualPath}`;
          fatalError = fatalError ?? msg;
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`
              )
              .run(msg, item.id);
            incrementTransferJobProgress(jobId, { failedDelta: 1 });
          }).immediate();
          continue;
        }
        if (meta.conflictMode === 'keep_both') {
          currentDestVirtualPath = allocateUniqueVirtualPath({
            targetDir: path.posix.dirname(currentDestVirtualPath),
            baseName: path.posix.basename(currentDestVirtualPath),
            kind: 'file',
            style: 'numbered',
            startCounter: 1,
            isTaken: (cand) =>
              Boolean(checkExistingActiveFileStmt.get(poolId, cand)) ||
              Boolean(checkExistingFolderStmt.get(poolId, cand)),
          });
          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET virtual_path = ?, file_name = ?, updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(currentDestVirtualPath, path.posix.basename(currentDestVirtualPath), item.id);
        }
      }

      let targetAccountId: string;
      let releaseCapacity: () => void = () => {};
      try {
        if (item.targetAccountId && (item.destDriveFileId || item.attempts > 0)) {
          try {
            const reservedExisting = validateAndReserveTargetPlacement(
              item.targetAccountId,
              item.sizeBytes,
              Date.now(),
              poolId
            );
            targetAccountId = reservedExisting.account.id;
            releaseCapacity = reservedExisting.release;
          } catch (existingAccErr) {
            if (isDailyTransferCapError(existingAccErr)) {
              throw existingAccErr;
            }
            const reserved = selectAndReservePlacementForFile(
              { virtualPath: currentDestVirtualPath, sizeBytes: item.sizeBytes },
              Date.now(),
              poolId
            );
            targetAccountId = reserved.decision.accountId;
            releaseCapacity = reserved.release;
          }
        } else {
          const reserved = selectAndReservePlacementForFile(
            { virtualPath: currentDestVirtualPath, sizeBytes: item.sizeBytes },
            Date.now(),
            poolId
          );
          targetAccountId = reserved.decision.accountId;
          releaseCapacity = reserved.release;
        }
      } catch (placeErr) {
        if (isDailyTransferCapError(placeErr)) {
          pausedForDailyCap = true;
          pauseMessage =
            'Paused: 750 GB 24-hour rolling upload cap reached across eligible accounts. Resume later with `tsubasa job resume`.';
          break;
        }
        const msg = placeErr instanceof Error ? placeErr.message : String(placeErr);
        fatalError = fatalError ?? msg;
        sqlite.transaction(() => {
          sqlite
            .prepare(
              `UPDATE transfer_job_items SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`
            )
            .run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }).immediate();
        continue;
      }

      const fileId = item.sourceFileId ?? randomUUID();
      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET status = 'running', source_file_id = ?, target_account_id = ?, attempts = attempts + 1, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(fileId, targetAccountId, item.id);

      try {
        const driveTarget = getDriveClient(targetAccountId);
        const targetRootFolderId = await getAccountRootFolderId(targetAccountId);
        const destParentDir = path.posix.dirname(currentDestVirtualPath);
        const destFileName = path.posix.basename(currentDestVirtualPath);
        const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
          driveTarget,
          targetRootFolderId,
          destParentDir
        );

        const appProperties = buildTsubasaAppProperties({
          virtualId: fileId,
          checksum: item.expectedHash ?? undefined,
          includeChecksum: Boolean(item.expectedHash),
        });

        let useStream =
          meta.mode === 'stream' ||
          item.transferMode === 'stream' ||
          !item.shareScopeFolderId ||
          streamFallbackFolders.has(item.shareScopeFolderId);

        let transferred: {
          id: string;
          size: number | null;
          md5Checksum: string | null;
          streamedMd5?: string;
          streamedBytes?: number;
        } | null = null;

        if (item.targetAccountId === targetAccountId) {
          transferred = await findOrVerifyExistingRemoteCopy({
            driveTarget,
            targetAccountId,
            targetPoolId: poolId,
            targetRemoteFolderId,
            virtualId: fileId,
            existingDestDriveFileId: item.destDriveFileId,
            previousAttempts: item.attempts,
            expectedSizeBytes: item.sizeBytes,
            expectedHash: item.expectedHash,
            expectedTrashed: false,
            contextLabel: 'Import',
          });
        }

        if (!transferred) {
          if (!useStream && item.shareScopeFolderId) {
            const targetEmail = accountEmailMap.get(targetAccountId);
            if (!targetEmail) {
              useStream = true;
            } else {
              try {
                await ensureExternalFolderShareForJob({
                  jobId,
                  sourceDrive: sourceAuth.drive,
                  sourceFolderId: item.shareScopeFolderId,
                  targetAccountId,
                  targetAccountEmail: targetEmail,
                });
              } catch (shareErr) {
                const status = getDriveErrorStatus(shareErr);
                if (status === 403 || status === 400) {
                  streamFallbackFolders.add(item.shareScopeFolderId);
                  useStream = true;
                } else {
                  throw shareErr;
                }
              }
            }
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
            });
          }

          const expectedMd5 = normalizeMd5(item.expectedHash) ?? transferred.streamedMd5 ?? null;
          const actualSize = transferred.size ?? transferred.streamedBytes ?? null;

          if (
            (expectedMd5 && transferred.md5Checksum && transferred.md5Checksum !== expectedMd5) ||
            (actualSize !== null && actualSize !== item.sizeBytes)
          ) {
            const uploadedBytes = transferred.streamedBytes ?? actualSize ?? item.sizeBytes;
            if (uploadedBytes > 0) {
              recordTransferSync(targetAccountId, 'upload', uploadedBytes, Date.now(), poolId);
            }
            await deleteDriveFileWithOutboxFallback(driveTarget, {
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

        const expectedMd5 = normalizeMd5(item.expectedHash) ?? transferred.streamedMd5 ?? null;
        const resolvedHash = transferred.md5Checksum ?? expectedMd5;

        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET dest_drive_file_id = ?, verified_hash = ?, transfer_mode = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(transferred.id, resolvedHash, useStream ? 'stream' : 'copy', item.id);

        type ImportCommitOutcome =
          | { kind: 'committed' }
          | { kind: 'skipped' }
          | { kind: 'conflict_error'; message: string };

        const commitOutcome = sqlite.transaction((): ImportCommitOutcome => {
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
                   SET status = 'skipped', dest_drive_file_id = NULL, skip_reason = 'skipped_conflict', updated_at = unixepoch()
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
              finalDestPath = allocateUniqueVirtualPath({
                targetDir: path.posix.dirname(finalDestPath),
                baseName: path.posix.basename(finalDestPath),
                kind: 'file',
                style: 'numbered',
                startCounter: 1,
                isTaken: (cand) =>
                  Boolean(checkExistingActiveFileStmt.get(poolId, cand)) ||
                  Boolean(checkExistingFolderStmt.get(poolId, cand)),
              });
              finalDestFileName = path.posix.basename(finalDestPath);
              enqueueDriveOutbox([
                {
                  accountId: targetAccountId,
                  poolId,
                  opType: 'file_rename',
                  driveFileId: transferred.id,
                  payload: {
                    fileId,
                    driveFileId: transferred.id,
                    newName: finalDestFileName,
                    newVirtualPath: finalDestPath,
                  },
                },
              ]);
            } else if (oldActive.driveFileId !== transferred.id) {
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
              transferred.id,
              destFolderId
            );

          if (oldActive && meta.conflictMode === 'replace') {
            if (oldActive.accountId === targetAccountId) {
              sqlite
                .prepare(
                  'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes + ?), updated_at = unixepoch() WHERE id = ?'
                )
                .run(item.sizeBytes - oldActive.sizeBytes, targetAccountId);
            } else {
              sqlite
                .prepare(
                  'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
                )
                .run(oldActive.sizeBytes, oldActive.accountId);
              sqlite
                .prepare(
                  'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
                )
                .run(item.sizeBytes, targetAccountId);
            }
          } else {
            sqlite
              .prepare(
                'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
              )
              .run(item.sizeBytes, targetAccountId);
          }

          recordTransferSync(targetAccountId, 'upload', item.sizeBytes, Date.now(), poolId);

          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET status = 'completed',
                   virtual_path = ?,
                   file_name = ?,
                   dest_drive_file_id = ?,
                   verified_hash = ?,
                   transferred_bytes = ?,
                   transfer_mode = ?,
                   last_error = NULL,
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(
              finalDestPath,
              finalDestFileName,
              transferred.id,
              resolvedHash,
              item.sizeBytes,
              useStream ? 'stream' : 'copy',
              item.id
            );

          incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: item.sizeBytes });
          return { kind: 'committed' };
        }).immediate();

        if (commitOutcome.kind === 'skipped') {
          await deleteDriveFileWithOutboxFallback(driveTarget, {
            accountId: targetAccountId,
            poolId,
            fileId,
            driveFileId: transferred.id,
            contextLabel: 'import skip conflict cleanup',
          });
          continue;
        }

        if (commitOutcome.kind === 'conflict_error') {
          await deleteDriveFileWithOutboxFallback(driveTarget, {
            accountId: targetAccountId,
            poolId,
            fileId,
            driveFileId: transferred.id,
            contextLabel: 'import reject conflict cleanup',
          });
          sqlite
            .prepare(`UPDATE transfer_job_items SET dest_drive_file_id = NULL, updated_at = unixepoch() WHERE id = ?`)
            .run(item.id);
          throw new ItemConflictError(commitOutcome.message);
        }

        touchedAccounts.add(targetAccountId);
      } catch (err) {
        const msg = unwrapErrorMessage(err);
        fatalError = fatalError ?? msg;
        sqlite.transaction(() => {
          sqlite
            .prepare(
              `UPDATE transfer_job_items SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`
            )
            .run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }).immediate();
      } finally {
        releaseCapacity();
      }
    }
  } finally {
    const revokeRes = await revokeExternalImportJobShares(jobId, sourceAuth.drive);
    if (revokeRes.failedCount > 0) {
      shareRevokeWarning = `${revokeRes.failedCount} temporary Drive share(s) could not be revoked.`;
    }
    bumpPoolRevision(poolId);
    invalidatePooledStorageOverview(poolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);

  if (cancelledImportJobs.has(jobId)) {
    cancelledImportJobs.delete(jobId);
    const cancelError = shareRevokeWarning ? `Cancelled, but ${shareRevokeWarning}` : null;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('pending', 'running')`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, last_error = ?, updated_at = unixepoch() WHERE id = ?`
        )
        .run(cancelError, jobId);
    }).immediate();
  } else if (pausedForDailyCap) {
    const combinedPause = shareRevokeWarning ? `${pauseMessage} (${shareRevokeWarning})` : pauseMessage;
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'paused', pause_reason = 'DAILY_TRANSFER_CAP', last_error = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(combinedPause, jobId);
  } else if (finalCounts.failed > 0) {
    const errSummary = fatalError ?? `${finalCounts.failed} import item(s) failed`;
    const combinedErr = shareRevokeWarning ? `${errSummary} (${shareRevokeWarning})` : errSummary;
    sqlite
      .prepare(
        `UPDATE transfer_jobs SET status = 'failed', pause_reason = NULL, last_error = ?, updated_at = unixepoch() WHERE id = ?`
      )
      .run(combinedErr, jobId);
  } else {
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'completed', pause_reason = NULL, last_error = ?, completed_at = unixepoch(), updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(shareRevokeWarning, jobId);
  }

  return readImportJobResult(jobId, false);
}

export async function startImportDrive(
  options: ImportDriveStartOptions
): Promise<ImportDriveJobResult> {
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
  const scopeMode: SourceAuthScopeMode = mode === 'stream' ? 'drive.readonly' : 'drive';

  const sourceAuth = await acquireSourceOAuthClient({
    credPath: options.sourceAuthPath,
    scopeMode,
    noBrowser: options.noBrowser,
    homeDir: options.homeDir,
  });

  const isRootTarget = await detectIsRootFolder(sourceAuth.drive, sourceFolderId);
  const discovered = await scanExternalDriveTree({
    drive: sourceAuth.drive,
    sourceFolderId,
    isRootTarget,
    destBasePath: destPath,
    poolId,
    requestedMode: mode,
    conflictMode,
  });

  const jobId = randomUUID();
  const importable = discovered.filter((d) => !d.skipReason);
  const skippedCount = discovered.length - importable.length;
  const totalBytes = importable.reduce((sum, item) => sum + item.sizeBytes, 0);

  const meta: ImportDriveJobMetadata = {
    sourceFolderId,
    isRootTarget,
    destPath,
    sourceAuthPath: path.resolve(options.sourceAuthPath),
    sourceScopeMode: scopeMode,
    sourceEmail: sourceAuth.email,
    mode,
    conflictMode,
    homeDir: options.homeDir,
    noBrowser: options.noBrowser,
  };

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO transfer_jobs (
          id, kind, status, pool_id, conflict_policy, mode,
          total_items, completed_items, failed_items, skipped_items,
          total_bytes, transferred_bytes, metadata_json, created_at, updated_at
        ) VALUES (?, 'import_drive', 'running', ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, unixepoch(), unixepoch())`
      )
      .run(
        jobId,
        poolId,
        conflictMode,
        mode,
        discovered.length,
        skippedCount,
        totalBytes,
        JSON.stringify(meta)
      );

    const insertItemStmt = sqlite.prepare(
      `INSERT INTO transfer_job_items (
        id, job_id, status, source_drive_file_id, source_parent_id,
        virtual_path, file_name, mime_type, size_bytes, transferred_bytes,
        expected_hash, transfer_mode, skip_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, unixepoch(), unixepoch())`
    );

    for (const item of discovered) {
      insertItemStmt.run(
        randomUUID(),
        jobId,
        item.skipReason ? 'skipped' : 'pending',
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
  }).immediate();

  const shouldWait = options.wait !== false;
  const runPromise = executeImportDriveJobInternal(jobId, sourceAuth).finally(() => {
    activeImportJobs.delete(jobId);
  });
  activeImportJobs.set(jobId, runPromise);

  if (shouldWait) {
    return runPromise;
  }

  void runPromise.catch((err) => {
    console.error(`Import Drive job ${jobId} failed:`, err);
  });

  return readImportJobResult(jobId, true);
}

export async function resumeImportDriveJob(
  jobId: string,
  wait = false
): Promise<ImportDriveJobResult> {
  const existing = activeImportJobs.get(jobId);
  if (existing) {
    return wait ? existing : readImportJobResult(jobId, true);
  }

  const row = sqlite
    .prepare(`SELECT id, status FROM transfer_jobs WHERE id = ? AND kind = 'import_drive' LIMIT 1`)
    .get(jobId) as { id: string; status: string } | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Import job '${jobId}' not found`);
  }
  if (row.status === 'cancelled') {
    throw new UploadJobStateError(`Import job '${jobId}' was cancelled and cannot be resumed`);
  }
  if (row.status === 'completed') {
    return readImportJobResult(jobId, false);
  }

  cancelledImportJobs.delete(jobId);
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
         SET status = 'running', pause_reason = NULL, last_error = NULL, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(jobId);
    reconcileTransferJobCounters(jobId);
  }).immediate();

  const runPromise = executeImportDriveJobInternal(jobId).finally(() => {
    activeImportJobs.delete(jobId);
  });
  activeImportJobs.set(jobId, runPromise);

  if (wait) {
    return runPromise;
  }

  void runPromise.catch((err) => {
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

  cancelledImportJobs.add(jobId);

  const isRunningInProcess = activeImportJobs.has(jobId);
  let shareRevokeWarning: string | null = null;

  if (!isRunningInProcess) {
    const activeShareCountRow = sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
      .get(jobId) as { cnt: number } | undefined;
    const activeShareCount = Number(activeShareCountRow?.cnt ?? 0);

    if (activeShareCount > 0) {
      let meta: Partial<ImportDriveJobMetadata> = {};
      if (row.metadataJson) {
        try {
          meta = JSON.parse(row.metadataJson) as Partial<ImportDriveJobMetadata>;
        } catch {
          meta = {};
        }
      }

      const cached = tryLoadCachedSourceDriveNonInteractive(
        meta.sourceAuthPath,
        meta.sourceScopeMode ?? 'drive',
        meta.homeDir
      );
      const revokeRes = await revokeExternalImportJobShares(jobId, cached.drive);
      if (revokeRes.failedCount > 0) {
        const reasonSuffix = cached.reason ? `: ${cached.reason}` : '';
        shareRevokeWarning = `Cancelled, but ${revokeRes.failedCount} temporary Drive share(s) could not be revoked${reasonSuffix}.`;
      }
    }

    if (row.status !== 'completed') {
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
             SET status = 'cancelled', pause_reason = NULL, last_error = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(shareRevokeWarning, jobId);
      }).immediate();
    } else if (shareRevokeWarning) {
      sqlite
        .prepare('UPDATE transfer_jobs SET last_error = ?, updated_at = unixepoch() WHERE id = ?')
        .run(shareRevokeWarning, jobId);
    }
  }

  return readImportJobResult(jobId, false);
}
