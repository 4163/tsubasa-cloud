import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { buildDirectoryPrefixBounds, bumpPoolRevision, sqlite } from '../../db/index.js';
import {
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  planBatchPlacement,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getDriveClient } from '../core/client.js';
import {
  ItemConflictError,
  ItemNotFoundError,
  MoveConflictError,
  runBoundedConcurrency,
  UploadJobStateError,
  type MoveConflictItem,
  type MoveConflictMode,
} from '../core/errors.js';
import { ensureLocalParentFolders, formatFolderId } from '../core/localIndex.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import {
  displaceTrashedFileAtPath,
  enqueuePoolAccountOutbox,
  getRelevantPoolAccountIds,
} from '../operations/db.js';
import {
  insertOutboxEntries,
  type FolderPruneAccountOutboxPayload,
} from '../outbox/queue.js';
import { enqueueDriveOutbox } from '../outbox/worker.js';
import {
  allocateCrossPoolKeepBothPath,
  resolveCrossPoolDestination,
  resolveCrossPoolSourceItems,
  type CrossPoolMoveOptions,
  type CrossPoolOperation,
  type ResolvedSourceFile,
} from './crossPoolMovePlan.js';
import {
  assertJobCopyAvailable,
  assertMoveSourceUnchanged,
  awaitOwnedAclMutations,
  cancelInactiveInternalJob,
  cleanupUnreferencedJobCopy,
  completeCommittedSourceDelete,
  copyInternalFileWithFallbackAndVerify,
  countActiveJobShares,
  ensureFolderShareForJob,
  findOrVerifyExistingRemoteCopy,
  incrementTransferJobProgress,
  INTERNAL_SHARE_WARNING_FRAGMENT,
  isShareWarningText,
  parseInternalTransferJobPhase,
  parseTransferJobMetadataJson,
  readTransferJobDiagnostics,
  reconcileTransferJobCounters,
  resolveObservedVerifiedHash,
  prepareCopyRecovery,
  revokeJobShares,
  updateTransferJobMetadata,
  type InternalTransferJobPhase,
  type TransferJobFailedItemSummary,
  type TransferJobTargetAccountSummary,
} from './helpers.js';

const COPY_CONCURRENCY = 4;

const activeCrossPoolMoveJobs = new Map<string, Promise<CrossPoolMoveResult>>();
const cancelledCrossPoolMoveJobs = new Set<string>();

export function getCrossPoolMoveDebugSnapshot(): {
  activeJobIds: string[];
  cancelledJobIds: string[];
} {
  return {
    activeJobIds: Array.from(activeCrossPoolMoveJobs.keys()),
    cancelledJobIds: Array.from(cancelledCrossPoolMoveJobs),
  };
}

export function resetCrossPoolMoveStateForTests(): void {
  activeCrossPoolMoveJobs.clear();
  cancelledCrossPoolMoveJobs.clear();
}

export type CrossPoolMovePhase = InternalTransferJobPhase;

export interface CrossPoolMoveResult {
  jobId: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  phase: CrossPoolMovePhase | null;
  errorCode: string | null;
  activeShareCount: number;
  sourcePoolId: number;
  destPoolId: number;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  queued: boolean;
  lastError?: string | null;
  targetAccountSummary?: TransferJobTargetAccountSummary[];
  failedItemDetails?: TransferJobFailedItemSummary[];
  failedItemsTotal?: number;
}

interface CrossPoolMoveJobMeta {
  sourceFolderPaths: string[];
  destFolderPaths: string[];
  conflictMode: MoveConflictMode;
  phase?: CrossPoolMovePhase | null;
  errorCode?: string | null;
}

function formatCrossPoolShareWarning(isCopy: boolean, activeShareCount: number): string {
  const prefix = isCopy ? 'Copy' : 'Move';
  return `${prefix} completed, but ${activeShareCount} ${INTERNAL_SHARE_WARNING_FRAGMENT}.`;
}

function readCrossPoolMoveResult(jobId: string, queued = false): CrossPoolMoveResult {
  const row = sqlite
    .prepare(
      `SELECT id, status, source_pool_id as sourcePoolId, pool_id as destPoolId,
              total_items as totalItems, completed_items as completedItems,
              failed_items as failedItems, skipped_items as skippedItems,
              total_bytes as totalBytes, transferred_bytes as transferredBytes,
              last_error as lastError, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind IN ('cross_pool_move', 'cross_pool_copy')
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: CrossPoolMoveResult['status'];
        sourcePoolId: number | null;
        destPoolId: number | null;
        totalItems: number;
        completedItems: number;
        failedItems: number;
        skippedItems: number;
        totalBytes: number;
        transferredBytes: number;
        lastError: string | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Cross-pool transfer job '${jobId}' not found`);
  }

  const meta = parseTransferJobMetadataJson(row.metadataJson);
  const diagnostics = !queued ? readTransferJobDiagnostics(jobId) : null;

  return {
    jobId: row.id,
    status: row.status,
    phase: parseInternalTransferJobPhase(meta.phase),
    errorCode: typeof meta.errorCode === 'string' ? meta.errorCode : null,
    activeShareCount: countActiveJobShares(jobId),
    sourcePoolId: row.sourcePoolId ?? 1,
    destPoolId: row.destPoolId ?? 1,
    totalItems: row.totalItems,
    completedItems: row.completedItems,
    failedItems: row.failedItems,
    skippedItems: row.skippedItems,
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    queued,
    lastError: row.lastError,
    ...(diagnostics
      ? {
          targetAccountSummary: diagnostics.targetAccountSummary,
          failedItemDetails: diagnostics.failedItems,
          failedItemsTotal: diagnostics.failedItemsTotal,
        }
      : {}),
  };
}

async function executeCrossPoolMoveJobInternal(jobId: string): Promise<CrossPoolMoveResult> {
  const job = sqlite
    .prepare(
      `SELECT id, kind, status, source_pool_id as sourcePoolId, pool_id as destPoolId,
              conflict_policy as conflictPolicy, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind IN ('cross_pool_move', 'cross_pool_copy')
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: string;
        sourcePoolId: number;
        destPoolId: number;
        kind: 'cross_pool_move' | 'cross_pool_copy';
        conflictPolicy: MoveConflictMode;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Cross-pool transfer job '${jobId}' not found`);
  }

  const isCopy = job.kind === 'cross_pool_copy';
  const rawMeta = parseTransferJobMetadataJson(job.metadataJson);
  const meta: CrossPoolMoveJobMeta = {
    sourceFolderPaths: Array.isArray(rawMeta.sourceFolderPaths)
      ? rawMeta.sourceFolderPaths.filter((p): p is string => typeof p === 'string')
      : [],
    destFolderPaths: Array.isArray(rawMeta.destFolderPaths)
      ? rawMeta.destFolderPaths.filter((p): p is string => typeof p === 'string')
      : [],
    conflictMode:
      typeof rawMeta.conflictMode === 'string'
        ? (rawMeta.conflictMode as MoveConflictMode)
        : job.conflictPolicy,
    phase: parseInternalTransferJobPhase(rawMeta.phase),
    errorCode: typeof rawMeta.errorCode === 'string' ? rawMeta.errorCode : null,
  };

  const pendingItems = sqlite
    .prepare(
      `SELECT id, source_account_id as sourceAccountId, target_account_id as targetAccountId,
              source_file_id as sourceFileId, source_drive_file_id as sourceDriveFileId,
              dest_drive_file_id as destDriveFileId, attempts,
              virtual_path as destVirtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, expected_hash as expectedHash
       FROM transfer_job_items
       WHERE job_id = ? AND status IN ('pending', 'running')
       ORDER BY virtual_path ASC`
    )
    .all(jobId) as Array<{
    id: string;
    sourceAccountId: string;
    targetAccountId: string;
    sourceFileId: string;
    sourceDriveFileId: string;
    destDriveFileId: string | null;
    attempts: number;
    destVirtualPath: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    expectedHash: string | null;
  }>;

  const readCommittedCopy = sqlite.prepare(
    `SELECT drive_file_id as driveFileId, size_bytes as sizeBytes FROM files
     WHERE id = ? AND pool_id = ? AND account_id = ?`
  );
  const touchedAccounts = new Set<string>();
  const accountEmailMap = new Map<string, string>();
  const accountRows = sqlite
    .prepare('SELECT id, email FROM accounts')
    .all() as Array<{ id: string; email: string }>;
  for (const a of accountRows) {
    accountEmailMap.set(a.id, a.email);
  }

  const shareSetupPairs = new Set<string>();
  let fatalError: string | null = null;

  const recovery = await prepareCopyRecovery(pendingItems, job.destPoolId);
  try {
    updateTransferJobMetadata(jobId, (current) => ({
      ...current,
      phase: 'preparing_shares',
      errorCode: null,
    }));
    await revokeJobShares(jobId);
    for (const item of pendingItems) {
      if (cancelledCrossPoolMoveJobs.has(jobId)) {
        break;
      }
      if (item.sourceAccountId === item.targetAccountId) {
        continue;
      }
      const pairKey = `${item.sourceAccountId}::${item.targetAccountId}`;
      if (shareSetupPairs.has(pairKey)) {
        continue;
      }
      shareSetupPairs.add(pairKey);

      const targetEmail = accountEmailMap.get(item.targetAccountId);
      if (!targetEmail) {
        continue;
      }
      try {
        const sourceRootFolderId = await getAccountRootFolderId(item.sourceAccountId);
        await ensureFolderShareForJob({
          jobId,
          sourceAccountId: item.sourceAccountId,
          sourceFolderId: sourceRootFolderId,
          targetAccountId: item.targetAccountId,
          targetAccountEmail: targetEmail,
        });
      } catch (shareErr) {
        console.warn(
          `Folder-level temp share setup failed for ${pairKey} in job ${jobId}; will fall back to per-file copy if needed:`,
          shareErr
        );
      }
    }

    updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'transferring' }));

    await runBoundedConcurrency(pendingItems, COPY_CONCURRENCY, async (item) => {
      if (cancelledCrossPoolMoveJobs.has(jobId)) {
        return;
      }

      sqlite
        .prepare(
          `UPDATE transfer_job_items
           SET status = 'running', verified_hash = NULL, verified_hash_source = NULL,
               attempts = attempts + 1, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(item.id);

      const destinationId = isCopy ? item.id : item.sourceFileId;
      let releaseCapacity: (() => void) | undefined;
      let uncommittedCopyId: string | undefined;

      try {
        const currentSource = sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, account_id as accountId,
                    drive_file_id as driveFileId, size_bytes as sizeBytes, hash, is_trashed as isTrashed
             FROM files
             WHERE id = ? AND is_trashed = 0
             LIMIT 1`
          )
          .get(item.sourceFileId) as
          | {
              id: string;
              poolId: number;
              virtualPath: string;
              accountId: string;
              driveFileId: string;
              sizeBytes: number;
              hash: string | null;
              isTrashed: number;
            }
          | undefined;

        const committed = isCopy
          ? readCommittedCopy.get(destinationId, job.destPoolId, item.targetAccountId) as
            { driveFileId: string; sizeBytes: number } | undefined
          : currentSource?.poolId === job.destPoolId ? currentSource : undefined;
        if (committed) {
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'completed', dest_drive_file_id = ?, transferred_bytes = ?, updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(committed.driveFileId, committed.sizeBytes, item.id);
            incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: committed.sizeBytes });
          }).immediate();
          return;
        }

        if (!currentSource) {
          throw new ItemNotFoundError(`Source file '${item.sourceFileId}' no longer exists`);
        }
        if (currentSource.poolId !== job.sourcePoolId || currentSource.accountId !== item.sourceAccountId) {
          throw new ItemConflictError(`Source file changed during transfer: ${currentSource.virtualPath}`);
        }
        const driveTarget = getDriveClient(item.targetAccountId);
        const destParentDir = path.posix.dirname(item.destVirtualPath);
        const destFileName = path.posix.basename(item.destVirtualPath);
        const existingCopy = await findOrVerifyExistingRemoteCopy({
          targetAccountId: item.targetAccountId,
          targetPoolId: job.destPoolId,
          parentDir: destParentDir,
          virtualId: destinationId,
          existingDestDriveFileId: item.destDriveFileId,
          previousAttempts: item.attempts,
          expectedSizeBytes: currentSource.sizeBytes,
          expectedHash: currentSource.hash ?? item.expectedHash,
          expectedTrashed: false,
          contextLabel: 'Cross-pool copy',
        });

        let copied = existingCopy;
        if (!copied) {
          recovery.releaseItem(item.id);
          const reserved = validateAndReserveTargetPlacement(
            item.targetAccountId,
            currentSource.sizeBytes,
            Date.now(),
            job.destPoolId
          );
          releaseCapacity = reserved.release;

          const targetRootFolderId = await getAccountRootFolderId(item.targetAccountId);
          const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
            driveTarget,
            targetRootFolderId,
            destParentDir
          );

          const appProperties = buildTsubasaAppProperties({
            virtualId: destinationId,
            checksum: currentSource.hash ?? item.expectedHash ?? undefined,
            includeChecksum: true,
          });

          copied = await copyInternalFileWithFallbackAndVerify({
            release: reserved.release,
            sourceAccountId: item.sourceAccountId,
            sourceDriveFileId: currentSource.driveFileId,
            sourceFileId: destinationId,
            expectedSizeBytes: currentSource.sizeBytes,
            expectedHash: currentSource.hash ?? item.expectedHash,
            targetAccountId: item.targetAccountId,
            targetAccountEmail: accountEmailMap.get(item.targetAccountId),
            targetPoolId: job.destPoolId,
            targetRemoteFolderId,
            destFileName,
            destVirtualPath: item.destVirtualPath,
            appProperties,
            contextLabel: 'Cross-pool copy',
            jobId,
          });
        }

        uncommittedCopyId = copied.id;
        const { verifiedHash, verifiedHashSource } = resolveObservedVerifiedHash(copied.md5Checksum);
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET dest_drive_file_id = ?, verified_hash = ?, verified_hash_source = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(copied.id, verifiedHash, verifiedHashSource, item.id);

        type CrossPoolCommitOutcome =
          | { kind: 'committed'; sourceDeleteOutboxId: string | undefined }
          | { kind: 'skipped' }
          | { kind: 'conflict_error'; message: string };

        const commitOutcome = sqlite.transaction((): CrossPoolCommitOutcome => {
          assertMoveSourceUnchanged(currentSource, job.sourcePoolId, item.sourceAccountId);
          assertJobCopyAvailable(item.targetAccountId, job.destPoolId, copied.id);
          let finalDestPath = item.destVirtualPath;
          let finalDestFileName = destFileName;

          const existingFolder = sqlite
            .prepare('SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1')
            .get(job.destPoolId, finalDestPath);
          if (existingFolder) {
            return {
              kind: 'conflict_error',
              message: `Destination folder already exists at "${finalDestPath}"`,
            };
          }

          const existingDest = sqlite
            .prepare(
              `SELECT id, account_id as accountId, drive_file_id as driveFileId, size_bytes as sizeBytes
               FROM files
               WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 AND id != ?
               LIMIT 1`
            )
            .get(job.destPoolId, finalDestPath, destinationId) as
            | { id: string; accountId: string; driveFileId: string; sizeBytes: number }
            | undefined;

          if (existingDest) {
            if (meta.conflictMode === 'reject') {
              return {
                kind: 'conflict_error',
                message: `Destination path already exists: ${finalDestPath}`,
              };
            }
            if (meta.conflictMode === 'skip') {
              sqlite
                .prepare(
                  `UPDATE transfer_job_items
                   SET status = 'skipped',
                       dest_drive_file_id = NULL,
                       verified_hash = NULL,
                       verified_hash_source = NULL,
                       skip_reason = 'conflict_skip',
                       last_error = NULL,
                       updated_at = unixepoch()
                   WHERE id = ?`
                )
                .run(item.id);
              incrementTransferJobProgress(jobId, { skippedDelta: 1 });
              return { kind: 'skipped' };
            }
            if (meta.conflictMode === 'keep_both') {
              finalDestPath = allocateCrossPoolKeepBothPath(job.destPoolId, finalDestPath, new Set());
              finalDestFileName = path.posix.basename(finalDestPath);
              enqueueDriveOutbox([
                {
                  accountId: item.targetAccountId,
                  poolId: job.destPoolId,
                  opType: 'file_rename',
                  driveFileId: copied.id,
                  payload: {
                    fileId: destinationId,
                    driveFileId: copied.id,
                    newName: finalDestFileName,
                    newVirtualPath: finalDestPath,
                  },
                },
              ]);
            } else {
              enqueueDriveOutbox([
                {
                  accountId: existingDest.accountId,
                  poolId: job.destPoolId,
                  opType: 'file_delete',
                  driveFileId: existingDest.driveFileId,
                  payload: { fileId: existingDest.id, driveFileId: existingDest.driveFileId },
                },
              ]);
              sqlite.prepare('DELETE FROM files WHERE id = ?').run(existingDest.id);
              sqlite
                .prepare(
                  'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
                )
                .run(existingDest.sizeBytes, existingDest.accountId);
            }
          }

          const finalParentDir = path.posix.dirname(finalDestPath);
          const destFolderId =
            finalParentDir === '/' || finalParentDir === '.' ? null : formatFolderId(job.destPoolId, finalParentDir);
          ensureLocalParentFolders(finalDestPath, job.destPoolId);
          displaceTrashedFileAtPath(job.destPoolId, finalDestPath, { appendShortId: true });

          let outboxId: string | undefined;
          if (isCopy) {
            sqlite.prepare(
              `INSERT INTO files (
                 id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              destinationId, job.destPoolId, finalDestPath, finalDestFileName, currentSource.sizeBytes,
              item.mimeType, copied.md5Checksum ?? currentSource.hash, item.targetAccountId, copied.id, destFolderId
            );
          } else {
            const updated = sqlite
              .prepare(
                `UPDATE files
                 SET pool_id = ?,
                     virtual_path = ?,
                     name = ?,
                     account_id = ?,
                     drive_file_id = ?,
                     folder_id = ?,
                     hash = COALESCE(?, hash),
                     updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(
                job.destPoolId,
                finalDestPath,
                finalDestFileName,
                item.targetAccountId,
                copied.id,
                destFolderId,
                copied.md5Checksum,
                item.sourceFileId
              );

            if (updated.changes !== 1) throw new Error('Source file update failed');

            sqlite
              .prepare(
                'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
              )
              .run(currentSource.sizeBytes, item.sourceAccountId);
            [outboxId] = insertOutboxEntries([
              {
                accountId: item.sourceAccountId,
                poolId: job.sourcePoolId,
                opType: 'file_delete',
                driveFileId: currentSource.driveFileId,
                payload: {
                  fileId: item.sourceFileId,
                  driveFileId: currentSource.driveFileId,
                  virtualPath: currentSource.virtualPath,
                },
              },
            ]);
          }

          const quotaDelta = existingCopy
            ? recovery.consumeAdoptedQuotaDelta(item.targetAccountId, item.id, currentSource.sizeBytes)
            : currentSource.sizeBytes;
          if (quotaDelta > 0) {
            sqlite
              .prepare(
                'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
              )
              .run(quotaDelta, item.targetAccountId);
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
                   last_error = NULL,
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(
              finalDestPath,
              finalDestFileName,
              copied.id,
              verifiedHash,
              verifiedHashSource,
              currentSource.sizeBytes,
              item.id
            );

          incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: currentSource.sizeBytes });
          return { kind: 'committed', sourceDeleteOutboxId: outboxId };
        }).immediate();

        if (commitOutcome.kind === 'conflict_error') throw new ItemConflictError(commitOutcome.message);
        if (commitOutcome.kind === 'skipped') {
          await cleanupUnreferencedJobCopy(driveTarget, {
            accountId: item.targetAccountId,
            poolId: job.destPoolId,
            fileId: destinationId,
            driveFileId: copied.id,
            contextLabel: 'cross-pool skip conflict cleanup',
          });
          return;
        }

        uncommittedCopyId = undefined;
        bumpPoolRevision(job.destPoolId);
        invalidatePooledStorageOverview(job.destPoolId);
        if (!isCopy) {
          bumpPoolRevision(job.sourcePoolId);
          invalidatePooledStorageOverview(job.sourcePoolId);
        }
        recovery.releaseItem(item.id);
        releaseCapacity?.();
        releaseCapacity = undefined;
        touchedAccounts.add(item.targetAccountId);

        if (commitOutcome.sourceDeleteOutboxId) {
          touchedAccounts.add(item.sourceAccountId);
          await completeCommittedSourceDelete(getDriveClient(item.sourceAccountId), {
            outboxId: commitOutcome.sourceDeleteOutboxId,
            accountId: item.sourceAccountId,
            driveFileId: currentSource.driveFileId,
            contextLabel: 'cross-pool move source cleanup',
          });
        }
      } catch (err) {
        if (uncommittedCopyId) {
          await cleanupUnreferencedJobCopy(getDriveClient(item.targetAccountId), {
            accountId: item.targetAccountId,
            poolId: job.destPoolId,
            fileId: destinationId,
            driveFileId: uncommittedCopyId,
            contextLabel: 'job pre-commit cleanup',
          });
          sqlite
            .prepare(
              'UPDATE transfer_job_items SET dest_drive_file_id = NULL, verified_hash = NULL, verified_hash_source = NULL WHERE id = ?'
            )
            .run(item.id);
        }
        const msg = err instanceof Error ? err.message : String(err);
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
      } finally {
        recovery.releaseItem(item.id);
        releaseCapacity?.();
      }
    });

    if (!cancelledCrossPoolMoveJobs.has(jobId)) {
      let ensuredDestFolder = false;
      for (const destFolder of meta.destFolderPaths) {
        if (destFolder !== '/') {
          ensureLocalParentFolders(`${destFolder}/__placeholder__`, job.destPoolId);
          ensuredDestFolder = true;
        }
      }
      if (ensuredDestFolder) {
        bumpPoolRevision(job.destPoolId);
      }

      const sortedSourceFolders = [...meta.sourceFolderPaths]
        .map((folderPath) => normalizeVirtualPath(folderPath))
        .filter((folderPath) => folderPath !== '/')
        .sort((a, b) => b.length - a.length);

      if (!isCopy && sortedSourceFolders.length > 0) {
        const remainingFileStmt = sqlite.prepare(
          `SELECT 1 FROM files
           WHERE pool_id = ? AND ((virtual_path >= ? AND virtual_path < ?) OR folder_id = ?)
           LIMIT 1`
        );
        const remainingSubfolderStmt = sqlite.prepare(
          `SELECT 1 FROM folders
           WHERE pool_id = ? AND virtual_path >= ? AND virtual_path < ?
           LIMIT 1`
        );
        const deleteSourceFolderStmt = sqlite.prepare(
          `DELETE FROM folders WHERE pool_id = ? AND virtual_path = ?`
        );

        let prunedSourcePaths: string[] = [];
        sqlite.transaction(() => {
          const pruned: string[] = [];
          const seen = new Set<string>();
          for (const srcFolder of sortedSourceFolders) {
            if (seen.has(srcFolder)) {
              continue;
            }
            seen.add(srcFolder);

            const { lower, upper } = buildDirectoryPrefixBounds(srcFolder);
            const folderId = formatFolderId(job.sourcePoolId, srcFolder);
            const hasRemainingFile = Boolean(remainingFileStmt.get(job.sourcePoolId, lower, upper, folderId));
            const hasRemainingSubfolder = Boolean(remainingSubfolderStmt.get(job.sourcePoolId, lower, upper));
            if (hasRemainingFile || hasRemainingSubfolder) {
              continue;
            }

            deleteSourceFolderStmt.run(job.sourcePoolId, srcFolder);
            pruned.push(srcFolder);
          }

          if (pruned.length > 0) {
            enqueuePoolAccountOutbox(
              job.sourcePoolId,
              'folder_prune_account',
              new Map<string, never[]>(),
              (): FolderPruneAccountOutboxPayload => ({
                sourceFolderPathsToPrune: pruned,
              })
            );
          }
          prunedSourcePaths = pruned;
        }).immediate();

        if (prunedSourcePaths.length > 0) {
          bumpPoolRevision(job.sourcePoolId);
          for (const accountId of getRelevantPoolAccountIds(job.sourcePoolId, touchedAccounts)) {
            touchedAccounts.add(accountId);
          }
        }
      }
    }
  } finally {
    recovery.releaseAll();
    await awaitOwnedAclMutations(jobId);
    if (countActiveJobShares(jobId) > 0) {
      updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'revoking_shares' }));
    }
    await revokeJobShares(jobId);

    if (!isCopy) {
      bumpPoolRevision(job.sourcePoolId);
      invalidatePooledStorageOverview(job.sourcePoolId);
    }
    bumpPoolRevision(job.destPoolId);
    invalidatePooledStorageOverview(job.destPoolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);
  const remainingActiveShares = countActiveJobShares(jobId);
  const wasCancelled = cancelledCrossPoolMoveJobs.has(jobId);
  if (wasCancelled) {
    cancelledCrossPoolMoveJobs.delete(jobId);
  }

  if (finalCounts.failed > 0) {
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'pending', updated_at = unixepoch()
           WHERE job_id = ? AND status = 'running'`
        )
        .run(jobId);
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: null,
      }));
      sqlite
        .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
        .run(fatalError ?? `${finalCounts.failed} item(s) failed`, jobId);
    }).immediate();
  } else if (wasCancelled) {
    const cancelError =
      remainingActiveShares > 0
        ? `Cancelled, but ${remainingActiveShares} ${INTERNAL_SHARE_WARNING_FRAGMENT}.`
        : null;
    const cancelErrorCode = remainingActiveShares > 0 ? 'SHARES_NOT_REVOKED' : null;
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('pending', 'running')`
        )
        .run(jobId);
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: cancelErrorCode,
      }));
      sqlite
        .prepare(`UPDATE transfer_jobs SET status = 'cancelled', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
        .run(cancelError, jobId);
    }).immediate();
  } else if (remainingActiveShares > 0) {
    const shareWarning = formatCrossPoolShareWarning(isCopy, remainingActiveShares);
    sqlite.transaction(() => {
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: 'SHARES_NOT_REVOKED',
      }));
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'completed', last_error = ?, completed_at = unixepoch(), updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(shareWarning, jobId);
    }).immediate();
  } else {
    sqlite.transaction(() => {
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: null,
      }));
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET status = 'completed', last_error = NULL, completed_at = unixepoch(), updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(jobId);
    }).immediate();
  }

  return readCrossPoolMoveResult(jobId, false);
}

export function startCrossPoolMove(options: CrossPoolMoveOptions) {
  return startCrossPoolTransfer(options, 'move');
}

export function startCrossPoolCopy(options: CrossPoolMoveOptions) {
  return startCrossPoolTransfer(options, 'copy');
}

async function startCrossPoolTransfer(
  options: CrossPoolMoveOptions,
  operation: CrossPoolOperation
): Promise<CrossPoolMoveResult> {
  const { sourcePoolId, destPoolId, conflictMode = 'reject' } = options;
  const { filesToMove, sourceFolderPaths, destFolderPaths } = resolveCrossPoolSourceItems(options, operation);

  const checkDestFileStmt = sqlite.prepare(
    'SELECT id, virtual_path as virtualPath, size_bytes as sizeBytes, updated_at as updatedAt FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkDestFolderStmt = sqlite.prepare(
    'SELECT id, virtual_path as virtualPath, updated_at as updatedAt FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );

  const conflicts: MoveConflictItem[] = [];
  const reservedDestPaths = new Set<string>();
  const plannedEntries: Array<{
    file: ResolvedSourceFile;
    finalDestPath: string;
    skipped: boolean;
  }> = [];

  for (const file of filesToMove) {
    const existingFile = checkDestFileStmt.get(destPoolId, file.destVirtualPath) as
      | { id: string; virtualPath: string; sizeBytes: number; updatedAt: number }
      | undefined;
    const existingFolder = checkDestFolderStmt.get(destPoolId, file.destVirtualPath) as
      | { id: string; virtualPath: string; updatedAt: number }
      | undefined;

    if (existingFolder) {
      conflicts.push({
        sourceFileId: file.id,
        sourcePath: file.virtualPath,
        sourceName: file.name,
        sourceSizeBytes: file.sizeBytes,
        sourceUpdatedAt: Date.now(),
        destPath: file.destVirtualPath,
        existingFileId: existingFolder.id,
        existingUpdatedAt: existingFolder.updatedAt * 1000,
        canOverwrite: false,
      });
      continue;
    }

    const destination = resolveCrossPoolDestination(
      destPoolId, file.destVirtualPath, reservedDestPaths, Boolean(existingFile), conflictMode, operation
    );
    if (destination.action === 'conflict') {
      const isBatchCollision = reservedDestPaths.has(file.destVirtualPath);
      conflicts.push({
        sourceFileId: file.id,
        sourcePath: file.virtualPath,
        sourceName: file.name,
        sourceSizeBytes: file.sizeBytes,
        sourceUpdatedAt: Date.now(),
        destPath: file.destVirtualPath,
        existingFileId: !isBatchCollision ? existingFile?.id : undefined,
        existingSizeBytes: !isBatchCollision ? existingFile?.sizeBytes : undefined,
        existingUpdatedAt: !isBatchCollision && existingFile ? existingFile.updatedAt * 1000 : undefined,
        canOverwrite: Boolean(!isBatchCollision && existingFile),
      });
      continue;
    }
    plannedEntries.push({ file, finalDestPath: destination.finalDestPath, skipped: destination.action === 'skip' });
  }

  if (conflicts.length > 0) {
    throw new MoveConflictError(conflicts, plannedEntries.length);
  }

  const activeEntries = plannedEntries.filter((e) => !e.skipped);
  const placementByPath = new Map<string, string>();
  if (activeEntries.length > 0) {
    const batchPlan = await planBatchPlacement(
      activeEntries.map((e) => ({ virtualPath: e.finalDestPath, sizeBytes: e.file.sizeBytes })),
      Date.now(),
      destPoolId
    );
    for (const decision of batchPlan.decisions) {
      placementByPath.set(decision.virtualPath, decision.accountId);
    }
  }

  const jobId = randomUUID();
  const totalBytes = activeEntries.reduce((sum, e) => sum + e.file.sizeBytes, 0);
  const skippedCount = plannedEntries.length - activeEntries.length;
  const meta: CrossPoolMoveJobMeta = {
    sourceFolderPaths: operation === 'copy' ? [] : sourceFolderPaths,
    destFolderPaths,
    conflictMode,
    phase: 'preparing_shares',
    errorCode: null,
  };

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO transfer_jobs (
          id, kind, status, pool_id, source_pool_id, conflict_policy, mode,
          total_items, completed_items, failed_items, skipped_items,
          total_bytes, transferred_bytes, metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'running', ?, ?, ?, 'copy', ?, 0, 0, ?, ?, 0, ?, unixepoch(), unixepoch())`
      )
      .run(
        jobId,
        `cross_pool_${operation}`,
        destPoolId,
        sourcePoolId,
        conflictMode,
        plannedEntries.length,
        skippedCount,
        totalBytes,
        JSON.stringify(meta)
      );

    const insertItemStmt = sqlite.prepare(
      `INSERT INTO transfer_job_items (
        id, job_id, status, source_account_id, target_account_id,
        source_file_id, source_drive_file_id, virtual_path, file_name,
        mime_type, size_bytes, transferred_bytes, expected_hash, transfer_mode, skip_reason,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'copy', ?, unixepoch(), unixepoch())`
    );

    for (const entry of plannedEntries) {
      const targetAccountId = entry.skipped ? null : (placementByPath.get(entry.finalDestPath) ?? null);
      if (!entry.skipped && !targetAccountId) {
        throw new InsufficientStorageError(
          `No target account allocated in pool ${destPoolId} for ${entry.finalDestPath}`
        );
      }
      insertItemStmt.run(
        randomUUID(),
        jobId,
        entry.skipped ? 'skipped' : 'pending',
        entry.file.accountId,
        targetAccountId,
        entry.file.id,
        entry.file.driveFileId,
        entry.finalDestPath,
        path.posix.basename(entry.finalDestPath),
        entry.file.mimeType,
        entry.file.sizeBytes,
        entry.file.hash,
        entry.skipped ? 'conflict_skip' : null
      );
    }
  }).immediate();

  const shouldWait = options.wait ?? activeEntries.length <= 1;
  const runPromise = executeCrossPoolMoveJobInternal(jobId).finally(() => {
    activeCrossPoolMoveJobs.delete(jobId);
    cancelledCrossPoolMoveJobs.delete(jobId);
  });
  activeCrossPoolMoveJobs.set(jobId, runPromise);

  if (shouldWait) {
    return runPromise;
  }

  void runPromise.catch((err) => {
    console.error(`Cross-pool transfer job ${jobId} failed:`, err);
  });

  return readCrossPoolMoveResult(jobId, true);
}

export async function resumeCrossPoolMoveJob(jobId: string, wait = false): Promise<CrossPoolMoveResult> {
  const existingPromise = activeCrossPoolMoveJobs.get(jobId);
  if (existingPromise) {
    return wait ? existingPromise : readCrossPoolMoveResult(jobId, true);
  }

  const job = sqlite
    .prepare(
      `SELECT id, kind, status, last_error as lastError, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind IN ('cross_pool_move', 'cross_pool_copy')
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        kind: 'cross_pool_move' | 'cross_pool_copy';
        status: string;
        lastError: string | null;
        metadataJson: string | null;
      }
    | undefined;
  if (!job) {
    throw new ItemNotFoundError(`Cross-pool transfer job '${jobId}' not found`);
  }
  if (job.status === 'cancelled') {
    throw new UploadJobStateError(`Cross-pool transfer job '${jobId}' was cancelled and cannot be resumed`);
  }
  if (job.status === 'completed') {
    const isCopy = job.kind === 'cross_pool_copy';
    const activeShares = countActiveJobShares(jobId);
    if (activeShares > 0) {
      const cleanupPromise = (async () => {
        let phaseCleared = false;
        updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'revoking_shares' }));
        try {
          await awaitOwnedAclMutations(jobId);
          await revokeJobShares(jobId);
          const remaining = countActiveJobShares(jobId);
          if (remaining > 0) {
            const shareWarning = formatCrossPoolShareWarning(isCopy, remaining);
            sqlite.transaction(() => {
              updateTransferJobMetadata(jobId, (current) => ({
                ...current,
                phase: null,
                errorCode: 'SHARES_NOT_REVOKED',
              }));
              sqlite
                .prepare('UPDATE transfer_jobs SET last_error = ?, updated_at = unixepoch() WHERE id = ?')
                .run(shareWarning, jobId);
            }).immediate();
          } else {
            sqlite.transaction(() => {
              updateTransferJobMetadata(jobId, (current) => ({
                ...current,
                phase: null,
                errorCode: null,
              }));
              sqlite
                .prepare('UPDATE transfer_jobs SET last_error = NULL, updated_at = unixepoch() WHERE id = ?')
                .run(jobId);
            }).immediate();
          }
          phaseCleared = true;
          return readCrossPoolMoveResult(jobId, false);
        } finally {
          if (!phaseCleared) {
            updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: null }));
          }
        }
      })().finally(() => {
        activeCrossPoolMoveJobs.delete(jobId);
      });
      activeCrossPoolMoveJobs.set(jobId, cleanupPromise);
      return cleanupPromise;
    }

    const meta = parseTransferJobMetadataJson(job.metadataJson);
    if (meta.errorCode === 'SHARES_NOT_REVOKED' || meta.phase != null) {
      sqlite.transaction(() => {
        updateTransferJobMetadata(jobId, (current) => ({
          ...current,
          phase: null,
          ...(current.errorCode === 'SHARES_NOT_REVOKED' ? { errorCode: null } : {}),
        }));
        if (isShareWarningText(job.lastError)) {
          sqlite
            .prepare('UPDATE transfer_jobs SET last_error = NULL, updated_at = unixepoch() WHERE id = ?')
            .run(jobId);
        }
      }).immediate();
    }
    return readCrossPoolMoveResult(jobId, false);
  }

  cancelledCrossPoolMoveJobs.delete(jobId);
  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE transfer_job_items SET status = 'pending', last_error = NULL, updated_at = unixepoch()
         WHERE job_id = ? AND status IN ('failed', 'paused', 'running')`
      )
      .run(jobId);
    reconcileTransferJobCounters(jobId);
    updateTransferJobMetadata(jobId, (current) => ({
      ...current,
      phase: 'preparing_shares',
      errorCode: null,
    }));
    sqlite
      .prepare(`UPDATE transfer_jobs SET status = 'running', pause_reason = NULL, last_error = NULL, updated_at = unixepoch() WHERE id = ?`)
      .run(jobId);
  }).immediate();

  const runPromise = executeCrossPoolMoveJobInternal(jobId).finally(() => {
    activeCrossPoolMoveJobs.delete(jobId);
    cancelledCrossPoolMoveJobs.delete(jobId);
  });
  activeCrossPoolMoveJobs.set(jobId, runPromise);

  if (wait) {
    return runPromise;
  }
  void runPromise.catch((err) => {
    console.error(`Resumed cross-pool transfer job ${jobId} failed:`, err);
  });
  return readCrossPoolMoveResult(jobId, true);
}

export async function cancelCrossPoolMoveJob(jobId: string): Promise<CrossPoolMoveResult> {
  const job = sqlite
    .prepare(`SELECT id, status FROM transfer_jobs WHERE id = ? AND kind IN ('cross_pool_move', 'cross_pool_copy') LIMIT 1`)
    .get(jobId) as { id: string; status: string } | undefined;
  if (!job) {
    throw new ItemNotFoundError(`Cross-pool transfer job '${jobId}' not found`);
  }

  if (activeCrossPoolMoveJobs.has(jobId)) {
    if (job.status === 'running') cancelledCrossPoolMoveJobs.add(jobId);
  } else {
    await cancelInactiveInternalJob(jobId, job.status);
  }

  return readCrossPoolMoveResult(jobId, false);
}
