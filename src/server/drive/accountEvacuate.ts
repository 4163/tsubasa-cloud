import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { bumpPoolRevision, sqlite } from '../db/index.js';
import {
  FileExceedsCeilingError,
  getEligibleAccounts,
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  recordTransferSync,
  simulateBatchPlacement,
  validateAndReserveTargetPlacement,
} from '../storage/index.js';
import {
  buildTsubasaAppProperties,
  type VirtualPathLimitViolation,
} from './appProperties.js';
import { authPool } from './auth.js';
import { getDriveClient } from './client.js';
import {
  readTransferJobDiagnostics,
  type TransferJobFailedItemSummary,
  type TransferJobTargetAccountSummary,
} from './crossPoolMove.js';
import { invalidateDiscrepancyCache } from './discrepancyCache.js';
import {
  ItemNotFoundError,
  runBoundedConcurrency,
  withDriveRetry,
} from './errors.js';
import {
  completeCommittedSourceDelete,
  copyInternalFileWithFallbackAndVerify,
  ensureFolderShareForJob,
  findOrVerifyExistingRemoteCopy,
  incrementTransferJobProgress,
  normalizeMd5,
  reconcileTransferJobCounters,
  revokeJobShares,
} from './jobHelpers.js';
import { clearRemoteFolderCache, ensureRemoteFolderHierarchy } from './mirror.js';
import { enqueueDriveOutbox } from './outbox.js';
import { drainOutboxForAccount, insertOutboxEntries } from './outboxQueue.js';
import { getAccountRootFolderId } from './remoteTree.js';
import { UploadJobStateError } from './resumableUpload.js';
import { UploadValidationError } from './transfer.js';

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

export class EvacuationInProgressError extends Error {
  readonly code = 'EVACUATION_IN_PROGRESS' as const;
  readonly jobId: string;

  constructor(jobId: string, message = 'Account evacuation is already in progress') {
    super(message);
    this.name = 'EvacuationInProgressError';
    this.jobId = jobId;
  }
}

export interface StartAccountEvacuationOptions {
  removeAfterEvacuate?: boolean;
  wait?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
}

export interface PlanAccountEvacuationOptions {
  removeAfterEvacuate?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
}

export interface AccountEvacuationPlanTargetSummary {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

export interface AccountEvacuationPlanResult {
  canProceed: boolean;
  blockedReason: string | null;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  totalBytes: number;
  willDisableSource: boolean;
  targetAccountSummary: AccountEvacuationPlanTargetSummary[];
  availableDailyBudgetBytes: number;
  dailyCapPauseExpected: boolean;
  pathLimitViolations: VirtualPathLimitViolation[];
}

export interface AccountEvacuationResult {
  jobId: string | null;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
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

async function drainAndRemoveEmptyAccountFromSystem(
  accountId: string,
  poolId: number,
  rootFolderId: string | null
): Promise<void> {
  // Drain any queued drive_outbox operations (e.g., fallback source file_delete rows)
  // before deleting the account row, because ON DELETE CASCADE would otherwise wipe them
  // and orphan files on the removed Drive account.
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
      // Checked authoritatively below against drive_outbox state.
    }
  }

  sqlite.transaction(() => {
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

  let sourceAccountId = row.accountId ?? '';
  if (!sourceAccountId && row.metadataJson) {
    try {
      const meta = JSON.parse(row.metadataJson) as Partial<EvacuationJobMetadata>;
      sourceAccountId = meta.sourceAccountId ?? '';
    } catch {
      sourceAccountId = '';
    }
  }

  const diagnostics = !queued ? readTransferJobDiagnostics(jobId, 50) : null;

  return {
    jobId: row.id,
    status: row.status,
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

  const meta: EvacuationJobMetadata = job.metadataJson
    ? (JSON.parse(job.metadataJson) as EvacuationJobMetadata)
    : { sourceAccountId: job.accountId ?? '', removeAfterEvacuate: false };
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

  // Crash recovery: revoke any orphaned unrevoked shares from an interrupted previous run before starting.
  await revokeJobShares(jobId);

  try {
    if (sourceAccountRow && pendingItems.length > 0) {
      let sourceRootFolderId: string | null = sourceAccountRow.rootFolderId;
      if (!sourceRootFolderId) {
        try {
          sourceRootFolderId = await getAccountRootFolderId(sourceAccountId);
        } catch {
          sourceRootFolderId = null;
        }
      }

      if (sourceRootFolderId) {
        for (const item of pendingItems) {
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

    await runBoundedConcurrency(pendingItems, EVACUATE_CONCURRENCY, async (item) => {
      if (cancelledEvacuationJobs.has(jobId)) {
        return;
      }

      sqlite
        .prepare(`UPDATE transfer_job_items SET status = 'running', attempts = attempts + 1, updated_at = unixepoch() WHERE id = ?`)
        .run(item.id);

      let releaseCapacity: () => void = () => {};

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
          // File was already moved or removed before resume.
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

        // Atomically verify live headroom (512 MB reserve), 24h cap, and disabled status right before copy,
        // and reserve target capacity in-flight until commit finishes.
        const reserved = validateAndReserveTargetPlacement(
          item.targetAccountId,
          currentFile.sizeBytes,
          Date.now(),
          poolId
        );
        releaseCapacity = reserved.release;

        const driveSource = getDriveClient(sourceAccountId);
        const driveTarget = getDriveClient(item.targetAccountId);
        const targetRootFolderId = await getAccountRootFolderId(item.targetAccountId);
        const parentDir = path.posix.dirname(currentFile.virtualPath);
        const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
          driveTarget,
          targetRootFolderId,
          parentDir
        );

        const expectedMd5 = normalizeMd5(currentFile.hash ?? item.expectedHash);
        const existingCopy = await findOrVerifyExistingRemoteCopy({
          driveTarget,
          targetAccountId: item.targetAccountId,
          targetPoolId: poolId,
          targetRemoteFolderId,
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
          const appProperties = buildTsubasaAppProperties({
            virtualId: currentFile.id,
            checksum: currentFile.hash,
            includeChecksum: true,
          });

          copied = await copyInternalFileWithFallbackAndVerify({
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

        // Persist the copied target Drive file ID before SQLite commit so a pre-commit crash resumes without duplicating.
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET dest_drive_file_id = ?, verified_hash = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(copied.id, copied.md5Checksum ?? expectedMd5, item.id);

        if (Boolean(currentFile.isTrashed)) {
          try {
            await withDriveRetry(() =>
              driveTarget.files.update({
                fileId: copied.id,
                requestBody: { trashed: true },
                supportsAllDrives: false,
              })
            );
          } catch (trashErr) {
            console.warn(`Failed to preserve trashed state on evacuated file ${copied.id}:`, trashErr);
            enqueueDriveOutbox([
              {
                accountId: item.targetAccountId,
                poolId,
                opType: 'file_trash',
                driveFileId: copied.id,
                payload: { fileId: currentFile.id, driveFileId: copied.id },
              },
            ]);
          }
        }

        let sourceDeleteOutboxId = '';
        sqlite.transaction(() => {
          sqlite
            .prepare(
              `UPDATE files
               SET account_id = ?, drive_file_id = ?, hash = COALESCE(?, hash), updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(item.targetAccountId, copied.id, copied.md5Checksum, currentFile.id);

          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
            )
            .run(currentFile.sizeBytes, sourceAccountId);
          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
            )
            .run(currentFile.sizeBytes, item.targetAccountId);

          recordTransferSync(item.targetAccountId, 'upload', currentFile.sizeBytes, Date.now(), poolId);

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
                   transferred_bytes = ?,
                   last_error = NULL,
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(copied.id, copied.md5Checksum ?? expectedMd5, currentFile.sizeBytes, item.id);

          incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: currentFile.sizeBytes });
        }).immediate();

        touchedAccounts.add(item.targetAccountId);

        await completeCommittedSourceDelete(driveSource, {
          outboxId: sourceDeleteOutboxId,
          accountId: sourceAccountId,
          driveFileId: currentFile.driveFileId,
          contextLabel: 'evacuation source cleanup',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        fatalError = fatalError ?? msg;
        sqlite.transaction(() => {
          sqlite
            .prepare(`UPDATE transfer_job_items SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
            .run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }).immediate();
      } finally {
        releaseCapacity();
      }
    });
  } finally {
    await revokeJobShares(jobId);
    bumpPoolRevision(poolId);
    invalidatePooledStorageOverview(poolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);

  if (cancelledEvacuationJobs.has(jobId)) {
    cancelledEvacuationJobs.delete(jobId);
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('pending', 'running')`
        )
        .run(jobId);
      sqlite
        .prepare(`UPDATE transfer_jobs SET status = 'cancelled', updated_at = unixepoch() WHERE id = ?`)
        .run(jobId);
    }).immediate();
  } else if (finalCounts.failed > 0) {
    sqlite
      .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
      .run(fatalError ?? `${finalCounts.failed} file(s) failed to evacuate`, jobId);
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
        sqlite
          .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
          .run(msg, jobId);
        return readEvacuationJobResult(jobId, false, false);
      }
    }

    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'completed', last_error = NULL, completed_at = unixepoch(), updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(jobId);
  }

  return readEvacuationJobResult(jobId, false, removed);
}

async function resolveEvacuationCandidates(
  sourceAccountId: string,
  poolId: number,
  targetAccountId?: string
) {
  if (targetAccountId) {
    if (targetAccountId === sourceAccountId) {
      throw new UploadValidationError('Target account must be different from source account');
    }

    const targetRow = sqlite
      .prepare('SELECT id, pool_id as poolId, is_disabled as isDisabled FROM accounts WHERE id = ? LIMIT 1')
      .get(targetAccountId) as { id: string; poolId: number; isDisabled: number } | undefined;

    if (!targetRow) {
      throw new UploadValidationError(`Target account '${targetAccountId}' not found`);
    }
    if (targetRow.poolId !== poolId) {
      throw new UploadValidationError(
        `Target account '${targetAccountId}' belongs to pool ${targetRow.poolId}, not pool ${poolId}`
      );
    }
    if (targetRow.isDisabled) {
      throw new UploadValidationError(`Target account '${targetAccountId}' is disabled`);
    }
    if (!authPool.getRecord(targetAccountId)?.authorized) {
      throw new UploadValidationError(`Target account '${targetAccountId}' is not authorized`);
    }

    const eligible = (await getEligibleAccounts(poolId)).filter((c) => c.id === targetAccountId);
    if (eligible.length === 0) {
      throw new InsufficientStorageError(
        `Target account '${targetAccountId}' has no available storage headroom or daily transfer budget`
      );
    }
    return eligible;
  }

  const otherEligible = (await getEligibleAccounts(poolId)).filter((c) => c.id !== sourceAccountId);
  if (otherEligible.length === 0) {
    throw new InsufficientStorageError(
      'No other active account available in this pool to evacuate files to'
    );
  }
  return otherEligible;
}

export async function planAccountEvacuation(
  accountId: string,
  options: PlanAccountEvacuationOptions = {}
): Promise<AccountEvacuationPlanResult> {
  const { removeAfterEvacuate = false, targetAccountId, keepEnabled = false } = options;

  if (keepEnabled && removeAfterEvacuate) {
    throw new UploadValidationError('Cannot combine keepEnabled with account removal');
  }

  const account = sqlite
    .prepare(
      `SELECT id, pool_id as poolId, is_disabled as isDisabled
       FROM accounts WHERE id = ? LIMIT 1`
    )
    .get(accountId) as { id: string; poolId: number; isDisabled: number } | undefined;

  if (!account) {
    throw new ItemNotFoundError(`Account '${accountId}' not found`);
  }

  const accountFiles = sqlite
    .prepare(
      `SELECT virtual_path as virtualPath, size_bytes as sizeBytes
       FROM files
       WHERE account_id = ?
       ORDER BY size_bytes DESC, virtual_path ASC`
    )
    .all(accountId) as Array<{ virtualPath: string; sizeBytes: number }>;

  const totalItems = accountFiles.length;
  const totalBytes = accountFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const willDisableSource = !removeAfterEvacuate && !keepEnabled && !account.isDisabled;
  const pathLimitViolations: VirtualPathLimitViolation[] = [];

  if (totalItems === 0) {
    if (targetAccountId) {
      await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId);
    }
    return {
      canProceed: true,
      blockedReason: null,
      sourceAccountId: accountId,
      poolId: account.poolId,
      totalItems: 0,
      totalBytes: 0,
      willDisableSource,
      targetAccountSummary: [],
      availableDailyBudgetBytes: 0,
      dailyCapPauseExpected: false,
      pathLimitViolations: [],
    };
  }

  let candidates: Awaited<ReturnType<typeof getEligibleAccounts>> = [];
  let blockedReason: string | null = null;
  try {
    candidates = await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId);
  } catch (err) {
    if (err instanceof InsufficientStorageError) {
      blockedReason = err.message;
    } else {
      throw err;
    }
  }

  const availableDailyBudgetBytes = candidates.reduce(
    (sum, c) => sum + c.transferStats.remainingUploadBytes24h,
    0
  );
  const dailyCapPauseExpected = totalBytes > availableDailyBudgetBytes;
  const targetAccountSummary: AccountEvacuationPlanTargetSummary[] = [];

  if (candidates.length > 0) {
    try {
      const plan = await simulateBatchPlacement(
        accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
        candidates,
        account.poolId
      );
      const candidateById = new Map(candidates.map((c) => [c.id, c]));
      const allocMap = new Map<string, { filesCount: number; bytesAllocated: number }>();

      for (const decision of plan.decisions) {
        const cur = allocMap.get(decision.accountId) ?? { filesCount: 0, bytesAllocated: 0 };
        cur.filesCount += 1;
        cur.bytesAllocated += decision.sizeBytes;
        allocMap.set(decision.accountId, cur);
      }

      for (const [accId, alloc] of allocMap.entries()) {
        const cand = candidateById.get(accId);
        const headroomBeforeBytes = cand?.headroomBytes ?? 0;
        targetAccountSummary.push({
          accountId: accId,
          filesCount: alloc.filesCount,
          bytesAllocated: alloc.bytesAllocated,
          headroomBeforeBytes,
          headroomAfterBytes: Math.max(0, headroomBeforeBytes - alloc.bytesAllocated),
        });
      }
      targetAccountSummary.sort((a, b) => b.bytesAllocated - a.bytesAllocated || a.accountId.localeCompare(b.accountId));
    } catch (err) {
      if (err instanceof InsufficientStorageError || err instanceof FileExceedsCeilingError) {
        blockedReason = blockedReason ?? err.message;
      } else {
        throw err;
      }
    }
  }

  return {
    canProceed: blockedReason === null,
    blockedReason,
    sourceAccountId: accountId,
    poolId: account.poolId,
    totalItems,
    totalBytes,
    willDisableSource,
    targetAccountSummary,
    availableDailyBudgetBytes,
    dailyCapPauseExpected,
    pathLimitViolations,
  };
}

export async function startAccountEvacuation(
  accountId: string,
  options: StartAccountEvacuationOptions = {}
): Promise<AccountEvacuationResult> {
  const { removeAfterEvacuate = false, wait = false, targetAccountId, keepEnabled = false } = options;

  if (keepEnabled && removeAfterEvacuate) {
    throw new UploadValidationError('Cannot combine keepEnabled with account removal');
  }

  const existingActive = findActiveAccountEvacuationJob(accountId);
  if (existingActive) {
    throw new EvacuationInProgressError(existingActive.id);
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
      authPool.removeAccount(accountId);
      return {
        jobId: null,
        status: 'completed',
        sourceAccountId: accountId,
        poolId: 1,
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

  if (accountFiles.length === 0) {
    if (targetAccountId) {
      await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId);
    }
    if (removeAfterEvacuate) {
      await drainAndRemoveEmptyAccountFromSystem(accountId, account.poolId, account.rootFolderId);
    } else if (!keepEnabled && !account.isDisabled) {
      sqlite
        .prepare('UPDATE accounts SET is_disabled = 1, updated_at = unixepoch() WHERE id = ?')
        .run(accountId);
    }

    return {
      jobId: null,
      status: 'completed',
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

  const otherEligible = await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId);

  const plan = await simulateBatchPlacement(
    accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
    otherEligible,
    account.poolId
  );

  // Map decisions back to files (preserving duplicates if any via queue by virtualPath)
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
      const targetAccountId = queue?.shift();
      if (!targetAccountId) {
        throw new InsufficientStorageError(
          `Failed to assign evacuation destination account for "${file.virtualPath}"`
        );
      }
      insertItemStmt.run(
        randomUUID(),
        jobId,
        accountId,
        targetAccountId,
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
      `SELECT id, status, pool_id as poolId, account_id as accountId
       FROM transfer_jobs
       WHERE id = ? AND kind = 'account_evacuate'
       LIMIT 1`
    )
    .get(jobId) as { id: string; status: string; poolId: number | null; accountId: string | null } | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Account evacuation job '${jobId}' not found`);
  }
  if (job.status === 'cancelled') {
    throw new UploadJobStateError(`Account evacuation job '${jobId}' was cancelled and cannot be resumed`);
  }
  if (job.status === 'completed') {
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
    sqlite
      .prepare(
        `UPDATE transfer_jobs SET status = 'running', pause_reason = NULL, last_error = NULL, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(jobId);
  }).immediate();

  const runPromise = executeAccountEvacuationJobInternal(jobId).finally(() => {
    activeEvacuationJobs.delete(jobId);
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

  cancelledEvacuationJobs.add(jobId);

  // Only revoke folder shares immediately when no in-process runner is active;
  // an active worker revokes shares in its finally block after in-flight copies finish.
  if (!activeEvacuationJobs.has(jobId)) {
    await revokeJobShares(jobId);
    if (job.status !== 'completed') {
      sqlite.transaction(() => {
        sqlite
          .prepare(
            `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
             WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
          )
          .run(jobId);
        sqlite
          .prepare(`UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch() WHERE id = ?`)
          .run(jobId);
      }).immediate();
    }
  }

  return readEvacuationJobResult(jobId, false, false);
}
