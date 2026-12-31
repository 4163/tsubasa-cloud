import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeExcludeAccountIds } from '../../../shared/evacuationParams.js';
import { bumpPoolRevision, sqlite } from '../../db/index.js';
import {
  FileExceedsCeilingError,
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  simulateBatchPlacement,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { authPool } from '../core/auth.js';
import { getDriveClient } from '../core/client.js';
import {
  EvacuationInProgressError,
  ItemNotFoundError,
  runBoundedConcurrency,
  UploadJobStateError,
  UploadValidationError,
} from '../core/errors.js';
import { clearRemoteFolderCache, ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import { drainOutboxForAccount, insertOutboxEntries } from '../outbox/queue.js';
import { resolveEvacuationCandidates } from './evacuatePlan.js';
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
  preserveCopiedTrash,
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

const EVACUATE_CONCURRENCY = 4;
const OUTBOX_DRAIN_BEFORE_REMOVE_MS = 30_000;

const activeEvacuationJobs = new Map<string, Promise<AccountEvacuationResult>>();
const cancelledEvacuationJobs = new Set<string>();

export function getAccountEvacuateDebugSnapshot(): {
  activeJobIds: string[];
  cancelledJobIds: string[];
} {
  return {
    activeJobIds: Array.from(activeEvacuationJobs.keys()),
    cancelledJobIds: Array.from(cancelledEvacuationJobs),
  };
}

export function resetAccountEvacuateStateForTests(): void {
  activeEvacuationJobs.clear();
  cancelledEvacuationJobs.clear();
}

export class CredentialOnlyPreconditionError extends Error {
  readonly code = 'CREDENTIAL_ONLY_PRECONDITION_FAILED' as const;

  constructor(message = 'This account changed. Reopen the dialog to review it.') {
    super(message);
    this.name = 'CredentialOnlyPreconditionError';
  }
}

export class AccountHasActiveSharesError extends Error {
  readonly code = 'SHARES_NOT_REVOKED' as const;

  constructor(
    readonly activeShareCount: number,
    message = `Cannot remove account while ${activeShareCount} temporary Drive share(s) are still open.`
  ) {
    super(message);
    this.name = 'AccountHasActiveSharesError';
  }
}

export interface StartAccountEvacuationOptions {
  removeAfterEvacuate?: boolean;
  wait?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: readonly string[];
  credentialOnlyPoolId?: number;
}

export type AccountEvacuationPhase = InternalTransferJobPhase;

export interface AccountEvacuationResult {
  jobId: string | null;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  phase: AccountEvacuationPhase | null;
  errorCode: string | null;
  activeShareCount: number;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  filesMoved: number;
  failedItems: number;
  totalBytes: number;
  bytesMoved: number;
  removed: boolean;
  queued: boolean;
  lastError?: string | null;
  targetAccountSummary?: TransferJobTargetAccountSummary[];
  failedItemDetails?: TransferJobFailedItemSummary[];
  failedItemsTotal?: number;
}

interface EvacuationJobMetadata {
  sourceAccountId: string;
  removeAfterEvacuate: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: string[];
  phase?: AccountEvacuationPhase | null;
  errorCode?: string | null;
  removalDeferred?: boolean;
}

function formatEvacuationShareWarning(activeShareCount: number, removalDeferred: boolean): string {
  const base = `Evacuation completed, but ${activeShareCount} ${INTERNAL_SHARE_WARNING_FRAGMENT}.`;
  return removalDeferred ? `${base} Account removal deferred until shares are revoked.` : base;
}

export function findActiveAccountEvacuationJob(accountId: string): { id: string; status: string } | null {
  const row = sqlite
    .prepare(
      `SELECT id, status
       FROM transfer_jobs
       WHERE kind = 'account_evacuate' AND account_id = ? AND status IN ('pending', 'running')
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(accountId) as { id: string; status: string } | undefined;
  return row ?? null;
}

function assertCredentialOnlyRemovalPrecondition(
  accountId: string,
  expectedPoolId: number
): number {
  authPool.ensureScanned();
  const record = authPool.getRecord(accountId);
  if (!record || record.authorized) {
    throw new CredentialOnlyPreconditionError();
  }

  const dbAccount = sqlite
    .prepare('SELECT pool_id as poolId FROM accounts WHERE id = ? LIMIT 1')
    .get(accountId) as { poolId: number } | undefined;
  const resolvedPoolId = dbAccount?.poolId ?? authPool.getPreferredPool(accountId) ?? 1;
  if (resolvedPoolId !== expectedPoolId) {
    throw new CredentialOnlyPreconditionError();
  }

  const remainingFiles = sqlite
    .prepare('SELECT COUNT(*) as cnt FROM files WHERE account_id = ?')
    .get(accountId) as { cnt: number } | undefined;
  if (Number(remainingFiles?.cnt ?? 0) > 0) {
    throw new CredentialOnlyPreconditionError();
  }

  return resolvedPoolId;
}

function assertNoActiveSharesForSourceAccount(accountId: string): void {
  const remainingShares = sqlite
    .prepare(
      `SELECT COUNT(*) as cnt FROM transfer_job_shares
       WHERE source_account_id = ? AND revoked_at IS NULL`
    )
    .get(accountId) as { cnt: number } | undefined;
  const shareCnt = Number(remainingShares?.cnt ?? 0);
  if (shareCnt > 0) {
    throw new AccountHasActiveSharesError(shareCnt);
  }
}

async function drainAndRemoveEmptyAccountFromSystem(
  accountId: string,
  poolId: number,
  rootFolderId: string | null,
  credentialOnlyPoolId?: number
): Promise<void> {
  const pendingBefore = sqlite
    .prepare(
      `SELECT COUNT(*) as cnt FROM drive_outbox
       WHERE account_id = ? AND status IN ('pending', 'processing', 'failed', 'dead')`
    )
    .get(accountId) as { cnt: number } | undefined;

  if (Number(pendingBefore?.cnt ?? 0) > 0) {
    try {
      await drainOutboxForAccount(accountId, OUTBOX_DRAIN_BEFORE_REMOVE_MS);
    } catch {
    }
  }

  sqlite.transaction(() => {
    if (credentialOnlyPoolId !== undefined) {
      assertCredentialOnlyRemovalPrecondition(accountId, credentialOnlyPoolId);
    }

    const remainingFiles = sqlite
      .prepare('SELECT COUNT(*) as cnt FROM files WHERE account_id = ?')
      .get(accountId) as { cnt: number } | undefined;
    const fileCnt = Number(remainingFiles?.cnt ?? 0);
    if (fileCnt > 0) {
      throw new Error(`Cannot remove account ${accountId}: ${fileCnt} file(s) still remain on account`);
    }

    const remainingOutbox = sqlite
      .prepare(
        `SELECT COUNT(*) as cnt FROM drive_outbox
         WHERE account_id = ? AND status IN ('pending', 'processing', 'failed', 'dead')`
      )
      .get(accountId) as { cnt: number } | undefined;
    const outboxCnt = Number(remainingOutbox?.cnt ?? 0);
    if (outboxCnt > 0) {
      throw new Error(
        `Cannot remove account ${accountId}: ${outboxCnt} pending/failed/dead drive_outbox item(s) remain. Retry or clear outbox before removing this account.`
      );
    }

    assertNoActiveSharesForSourceAccount(accountId);

    sqlite.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
  }).immediate();

  bumpPoolRevision(poolId);
  invalidatePooledStorageOverview(poolId);
  invalidateDiscrepancyCache(accountId);
  if (rootFolderId) {
    clearRemoteFolderCache(rootFolderId);
  }
  authPool.removeAccount(accountId);
}

function readEvacuationJobResult(jobId: string, queued = false, removed = false): AccountEvacuationResult {
  const row = sqlite
    .prepare(
      `SELECT id, status, pool_id as poolId, account_id as accountId,
              total_items as totalItems, completed_items as completedItems,
              failed_items as failedItems, total_bytes as totalBytes,
              transferred_bytes as transferredBytes, last_error as lastError,
              metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'account_evacuate'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: AccountEvacuationResult['status'];
        poolId: number | null;
        accountId: string | null;
        totalItems: number;
        completedItems: number;
        failedItems: number;
        totalBytes: number;
        transferredBytes: number;
        lastError: string | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Account evacuation job '${jobId}' not found`);
  }

  const meta = parseTransferJobMetadataJson(row.metadataJson);
  const sourceAccountId =
    row.accountId || (typeof meta.sourceAccountId === 'string' ? meta.sourceAccountId : '');

  const diagnostics = !queued ? readTransferJobDiagnostics(jobId, 50) : null;

  return {
    jobId: row.id,
    status: row.status,
    phase: parseInternalTransferJobPhase(meta.phase),
    errorCode: typeof meta.errorCode === 'string' ? meta.errorCode : null,
    activeShareCount: countActiveJobShares(jobId),
    sourceAccountId,
    poolId: row.poolId ?? 1,
    totalItems: row.totalItems,
    filesMoved: row.completedItems,
    failedItems: row.failedItems,
    totalBytes: row.totalBytes,
    bytesMoved: row.transferredBytes,
    removed,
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

async function executeAccountEvacuationJobInternal(jobId: string): Promise<AccountEvacuationResult> {
  const job = sqlite
    .prepare(
      `SELECT id, status, pool_id as poolId, account_id as accountId, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'account_evacuate'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: string;
        poolId: number | null;
        accountId: string | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Account evacuation job '${jobId}' not found`);
  }

  const rawMeta = parseTransferJobMetadataJson(job.metadataJson);
  const meta: EvacuationJobMetadata = {
    sourceAccountId:
      typeof rawMeta.sourceAccountId === 'string' && rawMeta.sourceAccountId
        ? rawMeta.sourceAccountId
        : (job.accountId ?? ''),
    removeAfterEvacuate: rawMeta.removeAfterEvacuate === true,
    targetAccountId: typeof rawMeta.targetAccountId === 'string' ? rawMeta.targetAccountId : undefined,
    keepEnabled: rawMeta.keepEnabled === true ? true : undefined,
    excludeAccountIds: Array.isArray(rawMeta.excludeAccountIds)
      ? rawMeta.excludeAccountIds.filter((id): id is string => typeof id === 'string')
      : undefined,
    phase: parseInternalTransferJobPhase(rawMeta.phase),
    errorCode: typeof rawMeta.errorCode === 'string' ? rawMeta.errorCode : null,
    removalDeferred: rawMeta.removalDeferred === true ? true : undefined,
  };
  const sourceAccountId = job.accountId || meta.sourceAccountId;
  const poolId = job.poolId ?? 1;

  const sourceAccountRow = sqlite
    .prepare('SELECT id, root_folder_id as rootFolderId FROM accounts WHERE id = ? LIMIT 1')
    .get(sourceAccountId) as { id: string; rootFolderId: string | null } | undefined;

  const pendingItems = sqlite
    .prepare(
      `SELECT id, source_account_id as sourceAccountId, target_account_id as targetAccountId,
              source_file_id as sourceFileId, source_drive_file_id as sourceDriveFileId,
              dest_drive_file_id as destDriveFileId, attempts,
              virtual_path as virtualPath, file_name as fileName, size_bytes as sizeBytes,
              expected_hash as expectedHash
       FROM transfer_job_items
       WHERE job_id = ? AND status IN ('pending', 'running')
       ORDER BY size_bytes DESC, virtual_path ASC`
    )
    .all(jobId) as Array<{
    id: string;
    sourceAccountId: string;
    targetAccountId: string;
    sourceFileId: string;
    sourceDriveFileId: string;
    destDriveFileId: string | null;
    attempts: number;
    virtualPath: string;
    fileName: string;
    sizeBytes: number;
    expectedHash: string | null;
  }>;

  const accountEmailMap = new Map<string, string>();
  const allAccRows = sqlite.prepare('SELECT id, email FROM accounts').all() as Array<{ id: string; email: string }>;
  for (const a of allAccRows) {
    accountEmailMap.set(a.id, a.email);
  }

  const touchedAccounts = new Set<string>([sourceAccountId]);
  const sharedTargets = new Set<string>();
  let fatalError: string | null = null;
  let removed = false;

  const excludedTargets = new Set(normalizeExcludeAccountIds(meta.excludeAccountIds));
  const runnableItems = excludedTargets.size === 0 ? pendingItems : [];
  if (excludedTargets.size > 0) {
    const excludedItems: typeof pendingItems = [];
    for (const item of pendingItems) {
      if (excludedTargets.has(item.targetAccountId)) {
        excludedItems.push(item);
      } else {
        runnableItems.push(item);
      }
    }
    if (excludedItems.length > 0) {
      sqlite.transaction(() => {
        const failItemStmt = sqlite.prepare(
          `UPDATE transfer_job_items
           SET status = 'failed', last_error = ?, updated_at = unixepoch()
           WHERE id = ?`
        );
        for (const item of excludedItems) {
          const msg = `Target account '${item.targetAccountId}' is excluded from receiving evacuated files`;
          fatalError = fatalError ?? msg;
          failItemStmt.run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }
      }).immediate();
    }
  }

  const recovery = await prepareCopyRecovery(runnableItems, poolId);
  try {
    updateTransferJobMetadata(jobId, (current) => ({
      ...current,
      phase: 'preparing_shares',
      errorCode: null,
    }));
    await revokeJobShares(jobId);
    if (sourceAccountRow && runnableItems.length > 0) {
      let sourceRootFolderId: string | null = sourceAccountRow.rootFolderId;
      if (!sourceRootFolderId) {
        try {
          sourceRootFolderId = await getAccountRootFolderId(sourceAccountId);
        } catch {
          sourceRootFolderId = null;
        }
      }

      if (sourceRootFolderId) {
        for (const item of runnableItems) {
          if (cancelledEvacuationJobs.has(jobId)) {
            break;
          }
          if (sharedTargets.has(item.targetAccountId)) {
            continue;
          }
          sharedTargets.add(item.targetAccountId);
          const targetEmail = accountEmailMap.get(item.targetAccountId);
          if (!targetEmail) {
            continue;
          }
          try {
            await ensureFolderShareForJob({
              jobId,
              sourceAccountId,
              sourceFolderId: sourceRootFolderId,
              targetAccountId: item.targetAccountId,
              targetAccountEmail: targetEmail,
            });
          } catch (shareErr) {
            console.warn(
              `Folder-level temp share setup failed for evacuation ${jobId} (${sourceAccountId} -> ${item.targetAccountId}):`,
              shareErr
            );
          }
        }
      }
    }

    updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'transferring' }));

    await runBoundedConcurrency(runnableItems, EVACUATE_CONCURRENCY, async (item) => {
      if (cancelledEvacuationJobs.has(jobId)) {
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

      let releaseCapacity: (() => void) | undefined;
      let uncommittedCopyId: string | undefined;

      try {
        const currentFile = sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, size_bytes as sizeBytes,
                    hash, account_id as accountId, drive_file_id as driveFileId, is_trashed as isTrashed
             FROM files
             WHERE id = ?
             LIMIT 1`
          )
          .get(item.sourceFileId) as
          | {
              id: string;
              poolId: number;
              virtualPath: string;
              name: string;
              sizeBytes: number;
              hash: string | null;
              accountId: string;
              driveFileId: string;
              isTrashed: number;
            }
          | undefined;

        if (!currentFile || currentFile.accountId !== sourceAccountId) {
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'completed', transferred_bytes = ?, updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(item.sizeBytes, item.id);
            incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: item.sizeBytes });
          }).immediate();
          return;
        }

        const driveSource = getDriveClient(sourceAccountId);
        const driveTarget = getDriveClient(item.targetAccountId);
        const parentDir = path.posix.dirname(currentFile.virtualPath);
        const existingCopy = await findOrVerifyExistingRemoteCopy({
          targetAccountId: item.targetAccountId,
          targetPoolId: poolId,
          parentDir,
          virtualId: currentFile.id,
          existingDestDriveFileId: item.destDriveFileId,
          previousAttempts: item.attempts,
          expectedSizeBytes: currentFile.sizeBytes,
          expectedHash: currentFile.hash ?? item.expectedHash,
          expectedTrashed: Boolean(currentFile.isTrashed),
          contextLabel: 'Evacuation',
        });

        let copied = existingCopy;
        if (!copied) {
          recovery.releaseItem(item.id);
          const reserved = validateAndReserveTargetPlacement(
            item.targetAccountId,
            currentFile.sizeBytes,
            Date.now(),
            poolId
          );
          releaseCapacity = reserved.release;

          const targetRootFolderId = await getAccountRootFolderId(item.targetAccountId);
          const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
            driveTarget,
            targetRootFolderId,
            parentDir
          );

          const appProperties = buildTsubasaAppProperties({
            virtualId: currentFile.id,
            checksum: currentFile.hash,
            includeChecksum: true,
          });

          copied = await copyInternalFileWithFallbackAndVerify({
            release: reserved.release,
            sourceAccountId,
            sourceDriveFileId: currentFile.driveFileId,
            sourceFileId: currentFile.id,
            expectedSizeBytes: currentFile.sizeBytes,
            expectedHash: currentFile.hash ?? item.expectedHash,
            targetAccountId: item.targetAccountId,
            targetAccountEmail: accountEmailMap.get(item.targetAccountId),
            targetPoolId: poolId,
            targetRemoteFolderId,
            destFileName: currentFile.name,
            destVirtualPath: currentFile.virtualPath,
            appProperties,
            contextLabel: 'Evacuation',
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

        const enqueueTrash = currentFile.isTrashed
          ? await preserveCopiedTrash(driveTarget, item.targetAccountId, poolId, currentFile.id, copied.id)
          : undefined;

        let sourceDeleteOutboxId = '';
        sqlite.transaction(() => {
          assertMoveSourceUnchanged(currentFile, poolId, sourceAccountId);
          assertJobCopyAvailable(item.targetAccountId, poolId, copied.id);
          enqueueTrash?.();
          const updated = sqlite
            .prepare(
              `UPDATE files
               SET account_id = ?, drive_file_id = ?, hash = COALESCE(?, hash), updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(item.targetAccountId, copied.id, copied.md5Checksum, currentFile.id);

          if (updated.changes !== 1) throw new Error('Source file update failed');

          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
            )
            .run(currentFile.sizeBytes, sourceAccountId);
          if (!existingCopy || recovery.hasHold(item.id)) {
            sqlite
              .prepare(
                'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
              )
              .run(currentFile.sizeBytes, item.targetAccountId);
          }

          const [outboxId] = insertOutboxEntries([
            {
              accountId: sourceAccountId,
              poolId,
              opType: 'file_delete',
              driveFileId: currentFile.driveFileId,
              payload: {
                fileId: currentFile.id,
                driveFileId: currentFile.driveFileId,
                virtualPath: currentFile.virtualPath,
              },
            },
          ]);
          sourceDeleteOutboxId = outboxId;

          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET status = 'completed',
                   dest_drive_file_id = ?,
                   verified_hash = ?,
                   verified_hash_source = ?,
                   transferred_bytes = ?,
                   last_error = NULL,
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(copied.id, verifiedHash, verifiedHashSource, currentFile.sizeBytes, item.id);

          incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: currentFile.sizeBytes });
        }).immediate();

        uncommittedCopyId = undefined;
        bumpPoolRevision(poolId);
        invalidatePooledStorageOverview(poolId);
        recovery.releaseItem(item.id);
        releaseCapacity?.();
        releaseCapacity = undefined;
        touchedAccounts.add(item.targetAccountId);

        await completeCommittedSourceDelete(driveSource, {
          outboxId: sourceDeleteOutboxId,
          accountId: sourceAccountId,
          driveFileId: currentFile.driveFileId,
          contextLabel: 'evacuation source cleanup',
        });
      } catch (err) {
        if (uncommittedCopyId) {
          await cleanupUnreferencedJobCopy(getDriveClient(item.targetAccountId), {
            accountId: item.targetAccountId,
            poolId,
            fileId: item.sourceFileId,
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
  } finally {
    recovery.releaseAll();
    await awaitOwnedAclMutations(jobId);
    if (countActiveJobShares(jobId) > 0) {
      updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'revoking_shares' }));
    }
    await revokeJobShares(jobId);
    bumpPoolRevision(poolId);
    invalidatePooledStorageOverview(poolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);
  const remainingActiveShares = countActiveJobShares(jobId);
  const wasCancelled = cancelledEvacuationJobs.has(jobId);
  if (wasCancelled) {
    cancelledEvacuationJobs.delete(jobId);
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
        .run(fatalError ?? `${finalCounts.failed} file(s) failed to evacuate`, jobId);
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
    const removalDeferred = Boolean(meta.removeAfterEvacuate);
    const shareWarning = formatEvacuationShareWarning(remainingActiveShares, removalDeferred);
    sqlite.transaction(() => {
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: 'SHARES_NOT_REVOKED',
        ...(removalDeferred ? { removalDeferred: true } : {}),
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
    if (meta.removeAfterEvacuate) {
      try {
        await drainAndRemoveEmptyAccountFromSystem(
          sourceAccountId,
          poolId,
          sourceAccountRow?.rootFolderId ?? null
        );
        removed = true;
      } catch (rmErr) {
        const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
        sqlite.transaction(() => {
          updateTransferJobMetadata(jobId, (current) => ({
            ...current,
            phase: null,
            errorCode: null,
            removalDeferred: false,
          }));
          sqlite
            .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
            .run(msg, jobId);
        }).immediate();
        return readEvacuationJobResult(jobId, false, false);
      }
    }

    sqlite.transaction(() => {
      updateTransferJobMetadata(jobId, (current) => ({
        ...current,
        phase: null,
        errorCode: null,
        ...(current.removalDeferred ? { removalDeferred: false } : {}),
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

  return readEvacuationJobResult(jobId, false, removed);
}

export async function startAccountEvacuation(
  accountId: string,
  options: StartAccountEvacuationOptions = {}
): Promise<AccountEvacuationResult> {
  const {
    removeAfterEvacuate = false,
    wait = false,
    targetAccountId,
    keepEnabled = false,
    excludeAccountIds,
    credentialOnlyPoolId,
  } = options;
  const normalizedExcludes = normalizeExcludeAccountIds(excludeAccountIds);

  if (keepEnabled && removeAfterEvacuate) {
    throw new UploadValidationError('Cannot combine keepEnabled with account removal');
  }
  if (targetAccountId && normalizedExcludes.includes(targetAccountId)) {
    throw new UploadValidationError(
      `Target account '${targetAccountId}' cannot be included in excludeAccountIds`
    );
  }

  const existingActive = findActiveAccountEvacuationJob(accountId);
  if (existingActive) {
    throw new EvacuationInProgressError(existingActive.id);
  }

  if (credentialOnlyPoolId !== undefined) {
    assertCredentialOnlyRemovalPrecondition(accountId, credentialOnlyPoolId);
  }

  const account = sqlite
    .prepare(
      `SELECT id, pool_id as poolId, is_disabled as isDisabled, root_folder_id as rootFolderId
       FROM accounts WHERE id = ? LIMIT 1`
    )
    .get(accountId) as
    | { id: string; poolId: number; isDisabled: number; rootFolderId: string | null }
    | undefined;

  if (!account) {
    if (removeAfterEvacuate) {
      const resolvedPoolId = sqlite.transaction(() => {
        let checkedPoolId = 1;
        if (credentialOnlyPoolId !== undefined) {
          checkedPoolId = assertCredentialOnlyRemovalPrecondition(accountId, credentialOnlyPoolId);
          const appearedAccount = sqlite
            .prepare('SELECT id FROM accounts WHERE id = ? LIMIT 1')
            .get(accountId);
          if (appearedAccount) {
            throw new CredentialOnlyPreconditionError();
          }
        }
        assertNoActiveSharesForSourceAccount(accountId);
        return checkedPoolId;
      }).immediate();
      authPool.removeAccount(accountId);
      return {
        jobId: null,
        status: 'completed',
        phase: null,
        errorCode: null,
        activeShareCount: 0,
        sourceAccountId: accountId,
        poolId: resolvedPoolId,
        totalItems: 0,
        filesMoved: 0,
        failedItems: 0,
        totalBytes: 0,
        bytesMoved: 0,
        removed: true,
        queued: false,
      };
    }
    throw new ItemNotFoundError(`Account '${accountId}' not found`);
  }

  const accountFiles = sqlite
    .prepare(
      `SELECT id, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType,
              hash, drive_file_id as driveFileId
       FROM files
       WHERE account_id = ?
       ORDER BY size_bytes DESC, virtual_path ASC`
    )
    .all(accountId) as Array<{
    id: string;
    virtualPath: string;
    name: string;
    sizeBytes: number;
    mimeType: string;
    hash: string | null;
    driveFileId: string;
  }>;

  if (accountFiles.length > 0 && credentialOnlyPoolId !== undefined) {
    throw new CredentialOnlyPreconditionError();
  }

  if (accountFiles.length === 0) {
    if (targetAccountId) {
      await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId, normalizedExcludes);
    }
    if (removeAfterEvacuate) {
      await drainAndRemoveEmptyAccountFromSystem(
        accountId,
        account.poolId,
        account.rootFolderId,
        credentialOnlyPoolId
      );
    } else if (!keepEnabled && !account.isDisabled) {
      sqlite
        .prepare('UPDATE accounts SET is_disabled = 1, updated_at = unixepoch() WHERE id = ?')
        .run(accountId);
    }

    return {
      jobId: null,
      status: 'completed',
      phase: null,
      errorCode: null,
      activeShareCount: 0,
      sourceAccountId: accountId,
      poolId: account.poolId,
      totalItems: 0,
      filesMoved: 0,
      failedItems: 0,
      totalBytes: 0,
      bytesMoved: 0,
      removed: removeAfterEvacuate,
      queued: false,
    };
  }

  const otherEligible = await resolveEvacuationCandidates(
    accountId,
    account.poolId,
    targetAccountId,
    normalizedExcludes
  );

  const plan = await simulateBatchPlacement(
    accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
    otherEligible,
    account.poolId
  );

  const targetQueueByPath = new Map<string, string[]>();
  for (const decision of plan.decisions) {
    const queue = targetQueueByPath.get(decision.virtualPath) ?? [];
    queue.push(decision.accountId);
    targetQueueByPath.set(decision.virtualPath, queue);
  }

  const jobId = randomUUID();
  const totalBytes = accountFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const meta: EvacuationJobMetadata = {
    sourceAccountId: accountId,
    removeAfterEvacuate,
    ...(targetAccountId ? { targetAccountId } : {}),
    ...(keepEnabled ? { keepEnabled: true } : {}),
    ...(normalizedExcludes.length > 0 ? { excludeAccountIds: normalizedExcludes } : {}),
    phase: 'preparing_shares',
    errorCode: null,
  };

  sqlite.transaction(() => {
    if (!keepEnabled && !account.isDisabled) {
      sqlite
        .prepare('UPDATE accounts SET is_disabled = 1, updated_at = unixepoch() WHERE id = ?')
        .run(accountId);
    }

    sqlite
      .prepare(
        `INSERT INTO transfer_jobs (
          id, kind, status, pool_id, account_id, conflict_policy, mode,
          total_items, completed_items, failed_items, skipped_items,
          total_bytes, transferred_bytes, metadata_json, created_at, updated_at
        ) VALUES (?, 'account_evacuate', 'running', ?, ?, 'replace', 'copy', ?, 0, 0, 0, ?, 0, ?, unixepoch(), unixepoch())`
      )
      .run(jobId, account.poolId, accountId, accountFiles.length, totalBytes, JSON.stringify(meta));

    const insertItemStmt = sqlite.prepare(
      `INSERT INTO transfer_job_items (
        id, job_id, status, source_account_id, target_account_id,
        source_file_id, source_drive_file_id, virtual_path, file_name,
        mime_type, size_bytes, transferred_bytes, expected_hash, transfer_mode,
        created_at, updated_at
      ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'copy', unixepoch(), unixepoch())`
    );

    for (const file of accountFiles) {
      const queue = targetQueueByPath.get(file.virtualPath);
      const destAccountId = queue?.shift();
      if (!destAccountId) {
        throw new InsufficientStorageError(
          `Failed to assign evacuation destination account for "${file.virtualPath}"`
        );
      }
      insertItemStmt.run(
        randomUUID(),
        jobId,
        accountId,
        destAccountId,
        file.id,
        file.driveFileId,
        file.virtualPath,
        file.name,
        file.mimeType,
        file.sizeBytes,
        file.hash
      );
    }
  }).immediate();

  const runPromise = executeAccountEvacuationJobInternal(jobId).finally(() => {
    activeEvacuationJobs.delete(jobId);
    cancelledEvacuationJobs.delete(jobId);
  });
  activeEvacuationJobs.set(jobId, runPromise);

  if (wait) {
    return runPromise;
  }

  void runPromise.catch((err) => {
    if (!(err instanceof InsufficientStorageError) && !(err instanceof FileExceedsCeilingError)) {
      console.error(`Account evacuation job ${jobId} for ${accountId} failed:`, err);
    }
  });

  return readEvacuationJobResult(jobId, true, false);
}

export async function resumeAccountEvacuationJob(
  jobId: string,
  wait = false
): Promise<AccountEvacuationResult> {
  const existingPromise = activeEvacuationJobs.get(jobId);
  if (existingPromise) {
    return wait ? existingPromise : readEvacuationJobResult(jobId, true, false);
  }

  const job = sqlite
    .prepare(
      `SELECT id, status, pool_id as poolId, account_id as accountId,
              last_error as lastError, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'account_evacuate'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: string;
        poolId: number | null;
        accountId: string | null;
        lastError: string | null;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Account evacuation job '${jobId}' not found`);
  }
  if (job.status === 'cancelled') {
    throw new UploadJobStateError(`Account evacuation job '${jobId}' was cancelled and cannot be resumed`);
  }
  if (job.status === 'completed') {
    const meta = parseTransferJobMetadataJson(job.metadataJson) as Partial<EvacuationJobMetadata>;
    const activeShares = countActiveJobShares(jobId);
    const sourceAccountId = job.accountId || meta.sourceAccountId || '';
    const poolId = job.poolId ?? 1;
    const removalDeferred = meta.removalDeferred === true;

    if (activeShares > 0 || removalDeferred) {
      const cleanupPromise = (async () => {
        let phaseCleared = false;
        if (activeShares > 0) {
          updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: 'revoking_shares' }));
        }
        try {
          if (activeShares > 0) {
            await awaitOwnedAclMutations(jobId);
            await revokeJobShares(jobId);
          }
          const remaining = countActiveJobShares(jobId);
          const shouldDeferRemoval = Boolean(meta.removeAfterEvacuate || removalDeferred);
          if (remaining > 0) {
            const shareWarning = formatEvacuationShareWarning(remaining, shouldDeferRemoval);
            sqlite.transaction(() => {
              updateTransferJobMetadata(jobId, (current) => ({
                ...current,
                phase: null,
                errorCode: 'SHARES_NOT_REVOKED',
                ...(shouldDeferRemoval ? { removalDeferred: true } : {}),
              }));
              sqlite
                .prepare('UPDATE transfer_jobs SET last_error = ?, updated_at = unixepoch() WHERE id = ?')
                .run(shareWarning, jobId);
            }).immediate();
            phaseCleared = true;
            return readEvacuationJobResult(jobId, false, false);
          }

          let removed = false;
          const sourceAccountRow = sourceAccountId
            ? (sqlite
                .prepare('SELECT id, root_folder_id as rootFolderId FROM accounts WHERE id = ? LIMIT 1')
                .get(sourceAccountId) as { id: string; rootFolderId: string | null } | undefined)
            : undefined;

          if (shouldDeferRemoval && sourceAccountRow) {
            try {
              await drainAndRemoveEmptyAccountFromSystem(
                sourceAccountId,
                poolId,
                sourceAccountRow.rootFolderId
              );
              removed = true;
            } catch (rmErr) {
              const msg = rmErr instanceof Error ? rmErr.message : String(rmErr);
              sqlite.transaction(() => {
                updateTransferJobMetadata(jobId, (current) => ({
                  ...current,
                  phase: null,
                  errorCode: null,
                  removalDeferred: false,
                }));
                sqlite
                  .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
                  .run(msg, jobId);
              }).immediate();
              phaseCleared = true;
              return readEvacuationJobResult(jobId, false, false);
            }
          }

          sqlite.transaction(() => {
            updateTransferJobMetadata(jobId, (current) => ({
              ...current,
              phase: null,
              errorCode: null,
              ...(current.removalDeferred ? { removalDeferred: false } : {}),
            }));
            sqlite
              .prepare('UPDATE transfer_jobs SET last_error = NULL, updated_at = unixepoch() WHERE id = ?')
              .run(jobId);
          }).immediate();
          phaseCleared = true;
          return readEvacuationJobResult(jobId, false, removed);
        } finally {
          if (!phaseCleared) {
            updateTransferJobMetadata(jobId, (current) => ({ ...current, phase: null }));
          }
        }
      })().finally(() => {
        activeEvacuationJobs.delete(jobId);
      });
      activeEvacuationJobs.set(jobId, cleanupPromise);
      return cleanupPromise;
    }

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
    return readEvacuationJobResult(jobId, false, false);
  }

  cancelledEvacuationJobs.delete(jobId);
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
      .prepare(
        `UPDATE transfer_jobs SET status = 'running', pause_reason = NULL, last_error = NULL, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(jobId);
  }).immediate();

  const runPromise = executeAccountEvacuationJobInternal(jobId).finally(() => {
    activeEvacuationJobs.delete(jobId);
    cancelledEvacuationJobs.delete(jobId);
  });
  activeEvacuationJobs.set(jobId, runPromise);

  if (wait) {
    return runPromise;
  }
  void runPromise.catch((err) => {
    console.error(`Resumed evacuation job ${jobId} failed:`, err);
  });
  return readEvacuationJobResult(jobId, true, false);
}

export async function cancelAccountEvacuationJob(jobId: string): Promise<AccountEvacuationResult> {
  const job = sqlite
    .prepare(`SELECT id, status FROM transfer_jobs WHERE id = ? AND kind = 'account_evacuate' LIMIT 1`)
    .get(jobId) as { id: string; status: string } | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Account evacuation job '${jobId}' not found`);
  }

  if (activeEvacuationJobs.has(jobId)) {
    if (job.status === 'running') cancelledEvacuationJobs.add(jobId);
  } else {
    await cancelInactiveInternalJob(jobId, job.status);
  }

  return readEvacuationJobResult(jobId, false, false);
}
