import path from 'node:path';
import { bumpPoolRevision, chunkArray, db, sqlite } from '../db/index.js';
import { accounts, files, type FileRecord } from '../db/schema.js';
import { eq, inArray } from 'drizzle-orm';
import { getDriveClient } from './client.js';
import { runBoundedConcurrency, withDriveRetry } from './errors.js';
import { buildTsubasaAppProperties } from './appProperties.js';
import { copyDriveFileCrossAccountWithMeta } from './crossAccountCopy.js';
import {
  completeCommittedSourceDelete,
  deleteDriveFileWithOutboxFallback,
  isCopiedFileIntegrityValid,
  normalizeMd5,
} from './jobHelpers.js';
import { enqueueDriveOutbox } from './outbox.js';
import { insertOutboxEntries } from './outboxQueue.js';
import { ensureRemoteFolderHierarchy } from './mirror.js';
import { invalidateDiscrepancyCache } from './discrepancyCache.js';
import {
  calculateHeadroom,
  calculateUsableLimit,
  recordTransferSync,
  validateAndReserveTargetPlacement,
} from '../storage/index.js';
import { getTransferStatsByAccountMap } from '../storage/quota.js';

export class RebalanceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RebalanceValidationError';
  }
}

export class RebalanceBusyError extends Error {
  constructor(message = 'One of the selected accounts is already transferring files') {
    super(message);
    this.name = 'RebalanceBusyError';
  }
}

const activeRebalanceAccounts = new Set<string>();

export function getActiveRebalanceAccountsSnapshot(): string[] {
  return Array.from(activeRebalanceAccounts);
}

export function resetRebalanceStateForTests(): void {
  activeRebalanceAccounts.clear();
  _rebalanceCommitStmts = null;
}

function assertAccountsNotBusy(sourceAccountId: string, targetAccountId: string): void {
  if (activeRebalanceAccounts.has(sourceAccountId) || activeRebalanceAccounts.has(targetAccountId)) {
    throw new RebalanceBusyError();
  }
}

export interface RebalanceOperationResult {
  fileId: string;
  virtualPath: string;
  sourceAccountId: string;
  targetAccountId: string;
  newDriveFileId: string;
  bytesMoved: number;
}

export interface BatchRebalanceResult {
  sourceAccountId: string;
  targetAccountId: string;
  totalFiles: number;
  totalBytesMoved: number;
  results: RebalanceOperationResult[];
}

export type RebalanceProgressEvent =
  | { type: 'start'; totalFiles: number; totalBytes: number }
  | { type: 'file_start'; fileId: string; virtualPath: string }
  | { type: 'file_done'; fileId: string; bytesMoved: number; newDriveFileId: string }
  | { type: 'file_error'; fileId: string; virtualPath: string; error: string }
  | {
      type: 'complete';
      movedCount: number;
      failedCount: number;
      movedBytes: number;
    };

export interface RebalanceBatchOptions {
  onProgress?: (event: RebalanceProgressEvent) => void;
  continueOnError?: boolean;
  signal?: AbortSignal;
}

export interface PreparedRebalanceBatch {
  sourceAccountId: string;
  targetAccountId: string;
  sourcePoolId: number;
  targetPoolId: number;
  targetAccountEmail: string;
  targetRootFolderId: string;
  batchFiles: FileRecord[];
  totalBytes: number;
  driveSource: ReturnType<typeof getDriveClient>;
  driveTarget: ReturnType<typeof getDriveClient>;
  release: () => void;
  releaseFileCapacity?: (fileId: string) => void;
}

export interface AccountRebalancePlan {
  sourceAccountId: string;
  excessBytes: number;
  candidateFiles: FileRecord[];
}

export async function rebalanceFile(
  fileId: string,
  targetAccountId: string
): Promise<RebalanceOperationResult> {
  const batch = await rebalanceFilesBatch([fileId], targetAccountId);
  const result = batch.results[0];
  if (!result) {
    throw new Error(`Failed to rebalance file ${fileId}`);
  }
  return result;
}

function prepareRebalanceCommitStmts() {
  return {
    updateFile: sqlite.prepare<[string, string, string | null, string]>(
      'UPDATE files SET account_id = ?, drive_file_id = ?, hash = COALESCE(?, hash), updated_at = unixepoch() WHERE id = ?'
    ),
    decrementSourceQuota: sqlite.prepare<[number, string]>(
      'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
    ),
    incrementTargetQuota: sqlite.prepare<[number, string]>(
      'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
    ),
  };
}

let _rebalanceCommitStmts: ReturnType<typeof prepareRebalanceCommitStmts> | null = null;

function getRebalanceCommitStmts() {
  if (!_rebalanceCommitStmts) {
    _rebalanceCommitStmts = prepareRebalanceCommitStmts();
  }
  return _rebalanceCommitStmts;
}

export async function prepareRebalanceBatch(
  fileIds: string[],
  targetAccountId: string
): Promise<PreparedRebalanceBatch> {
  if (!Array.isArray(fileIds) || fileIds.length === 0) {
    throw new RebalanceValidationError('fileIds must be a non-empty array');
  }

  const uniqueFileIds = Array.from(new Set(fileIds));

  const fetchedFiles: FileRecord[] = [];
  for (const idChunk of chunkArray(uniqueFileIds, 400)) {
    const chunkRows = await db.query.files.findMany({
      where: inArray(files.id, idChunk),
    });
    fetchedFiles.push(...chunkRows);
  }

  const fileById = new Map(fetchedFiles.map((f) => [f.id, f]));
  const missing: string[] = [];
  const batchFiles: FileRecord[] = [];
  for (const id of uniqueFileIds) {
    const file = fileById.get(id);
    if (!file) {
      missing.push(id);
    } else {
      batchFiles.push(file);
    }
  }

  if (missing.length > 0) {
    if (uniqueFileIds.length === 1 && missing.length === 1) {
      throw new RebalanceValidationError(`File ${missing[0]} not found`);
    }
    throw new RebalanceValidationError(`Files not found: ${missing.join(', ')}`);
  }

  const sourceAccountId = batchFiles[0].accountId;
  const hasMultipleSources = batchFiles.some((f) => f.accountId !== sourceAccountId);
  if (hasMultipleSources) {
    throw new RebalanceValidationError('All files in a single batch rebalance must belong to the same source account');
  }

  if (sourceAccountId === targetAccountId) {
    throw new RebalanceValidationError('Target account must be different from source account');
  }

  assertAccountsNotBusy(sourceAccountId, targetAccountId);

  const sourceAccount = await db.query.accounts.findFirst({
    where: eq(accounts.id, sourceAccountId),
  });

  if (!sourceAccount) {
    throw new RebalanceValidationError(`Source account ${sourceAccountId} not registered`);
  }

  const targetAccount = await db.query.accounts.findFirst({
    where: eq(accounts.id, targetAccountId),
  });

  if (!targetAccount || !targetAccount.rootFolderId) {
    throw new RebalanceValidationError(`Target account ${targetAccountId} not registered or missing root folder`);
  }

  if (targetAccount.poolId !== sourceAccount.poolId) {
    throw new RebalanceValidationError('Cannot rebalance files across different storage pools');
  }

  if (targetAccount.isDisabled) {
    throw new RebalanceValidationError(`Target account ${targetAccountId} is disabled`);
  }

  const totalBytes = batchFiles.reduce((sum, f) => sum + f.sizeBytes, 0);

  const driveSource = getDriveClient(sourceAccountId);
  const driveTarget = getDriveClient(targetAccountId);

  // Re-check and claim synchronously after all async pre-flight reads so overlapping moves
  // and concurrent uploads/evacuations cannot race on target headroom or 24h transfer quota.
  assertAccountsNotBusy(sourceAccountId, targetAccountId);

  const nowMs = Date.now();
  const capacityReleaseByFile = new Map<string, () => void>();
  try {
    for (const file of batchFiles) {
      const reserved = validateAndReserveTargetPlacement(
        targetAccountId,
        file.sizeBytes,
        nowMs,
        sourceAccount.poolId
      );
      capacityReleaseByFile.set(file.id, reserved.release);
    }
  } catch (err) {
    for (const releaseFn of capacityReleaseByFile.values()) {
      releaseFn();
    }
    throw err;
  }

  activeRebalanceAccounts.add(sourceAccountId);
  activeRebalanceAccounts.add(targetAccountId);

  const releaseFileCapacity = (fileId: string) => {
    const releaseFn = capacityReleaseByFile.get(fileId);
    if (releaseFn) {
      capacityReleaseByFile.delete(fileId);
      releaseFn();
    }
  };

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const releaseFn of capacityReleaseByFile.values()) {
      releaseFn();
    }
    capacityReleaseByFile.clear();
    activeRebalanceAccounts.delete(sourceAccountId);
    activeRebalanceAccounts.delete(targetAccountId);
  };

  return {
    sourceAccountId,
    targetAccountId,
    sourcePoolId: sourceAccount.poolId,
    targetPoolId: targetAccount.poolId,
    targetAccountEmail: targetAccount.email,
    targetRootFolderId: targetAccount.rootFolderId,
    batchFiles,
    totalBytes,
    driveSource,
    driveTarget,
    release,
    releaseFileCapacity,
  };
}

export async function executePreparedRebalanceBatch(
  prepared: PreparedRebalanceBatch,
  options?: RebalanceBatchOptions
): Promise<BatchRebalanceResult> {
  const {
    sourceAccountId,
    targetAccountId,
    sourcePoolId,
    targetPoolId,
    targetAccountEmail,
    targetRootFolderId,
    batchFiles,
    totalBytes,
    driveSource,
    driveTarget,
    release,
  } = prepared;
  const onProgress = options?.onProgress;
  const continueOnError = options?.continueOnError ?? false;
  const signal = options?.signal;

  const results: RebalanceOperationResult[] = [];
  let totalBytesMoved = 0;
  let failedCount = 0;

  try {
    if (signal?.aborted) {
      return {
        sourceAccountId,
        targetAccountId,
        totalFiles: 0,
        totalBytesMoved: 0,
        results,
      };
    }

    onProgress?.({
      type: 'start',
      totalFiles: batchFiles.length,
      totalBytes,
    });

    await runBoundedConcurrency(
      batchFiles,
      5,
      async (file) => {
        if (signal?.aborted) {
          return;
        }
        onProgress?.({
          type: 'file_start',
          fileId: file.id,
          virtualPath: file.virtualPath,
        });

        let createdTargetDriveFileId: string | null = null;
        let committedToSqlite = false;
        try {
          const parentDir = path.posix.dirname(file.virtualPath);
          const targetFolderId = await ensureRemoteFolderHierarchy(
            driveTarget,
            targetRootFolderId,
            parentDir
          );
          if (signal?.aborted) {
            return;
          }

          const copied = await copyDriveFileCrossAccountWithMeta({
            sourceAccountId,
            sourceDriveFileId: file.driveFileId,
            targetAccountId,
            targetAccountEmail,
            targetRemoteFolderId: targetFolderId,
            destFileName: file.name,
            appProperties: buildTsubasaAppProperties({
              virtualId: file.id,
              checksum: file.hash,
              includeChecksum: true,
            }),
            fields: 'id, name, size, mimeType, md5Checksum',
            signal,
          });
          createdTargetDriveFileId = copied.id;

          const expectedMd5 = normalizeMd5(file.hash);
          if (
            !isCopiedFileIntegrityValid({
              expectedSizeBytes: file.sizeBytes,
              expectedHash: file.hash,
              actualSize: copied.size,
              actualMd5: copied.md5Checksum,
            })
          ) {
            await deleteDriveFileWithOutboxFallback(driveTarget, {
              accountId: targetAccountId,
              poolId: targetPoolId,
              fileId: file.id,
              driveFileId: copied.id,
              contextLabel: 'rebalance verification cleanup',
            });
            createdTargetDriveFileId = null;
            throw new Error(
              `Rebalance verification failed for "${file.virtualPath}": expected md5=${expectedMd5} size=${file.sizeBytes}, got md5=${copied.md5Checksum} size=${copied.size}`
            );
          }

          if (signal?.aborted) {
            await deleteDriveFileWithOutboxFallback(driveTarget, {
              accountId: targetAccountId,
              poolId: targetPoolId,
              fileId: file.id,
              driveFileId: copied.id,
              contextLabel: 'rebalance abort cleanup',
            });
            createdTargetDriveFileId = null;
            return;
          }

          const newDriveFileId = copied.id;

          if (file.isTrashed) {
            try {
              await withDriveRetry(
                () =>
                  driveTarget.files.update({
                    fileId: newDriveFileId,
                    requestBody: { trashed: true },
                    supportsAllDrives: false,
                  }),
                { signal }
              );
            } catch (err) {
              console.warn(`Failed to preserve trashed state on copied file ${newDriveFileId}:`, err);
              enqueueDriveOutbox([
                {
                  accountId: targetAccountId,
                  poolId: targetPoolId,
                  opType: 'file_trash',
                  driveFileId: newDriveFileId,
                  payload: { fileId: file.id, driveFileId: newDriveFileId },
                },
              ]);
            }
          }

          const stmts = getRebalanceCommitStmts();
          let sourceDeleteOutboxId = '';
          sqlite.transaction(() => {
            stmts.updateFile.run(targetAccountId, newDriveFileId, copied.md5Checksum, file.id);
            stmts.decrementSourceQuota.run(file.sizeBytes, sourceAccountId);
            stmts.incrementTargetQuota.run(file.sizeBytes, targetAccountId);
            recordTransferSync(targetAccountId, 'upload', file.sizeBytes, Date.now(), sourcePoolId);
            const [outboxId] = insertOutboxEntries([
              {
                accountId: sourceAccountId,
                poolId: sourcePoolId,
                opType: 'file_delete',
                driveFileId: file.driveFileId,
                payload: {
                  fileId: file.id,
                  driveFileId: file.driveFileId,
                  virtualPath: file.virtualPath,
                },
              },
            ]);
            sourceDeleteOutboxId = outboxId;
          }).immediate();
          committedToSqlite = true;
          prepared.releaseFileCapacity?.(file.id);

          await completeCommittedSourceDelete(driveSource, {
            outboxId: sourceDeleteOutboxId,
            accountId: sourceAccountId,
            driveFileId: file.driveFileId,
            contextLabel: 'rebalance source cleanup',
          });

          totalBytesMoved += file.sizeBytes;
          results.push({
            fileId: file.id,
            virtualPath: file.virtualPath,
            sourceAccountId,
            targetAccountId,
            newDriveFileId,
            bytesMoved: file.sizeBytes,
          });

          onProgress?.({
            type: 'file_done',
            fileId: file.id,
            bytesMoved: file.sizeBytes,
            newDriveFileId,
          });
        } catch (err) {
          if (createdTargetDriveFileId && !committedToSqlite) {
            await deleteDriveFileWithOutboxFallback(driveTarget, {
              accountId: targetAccountId,
              poolId: targetPoolId,
              fileId: file.id,
              driveFileId: createdTargetDriveFileId,
              contextLabel: 'rebalance pre-commit failure cleanup',
            });
          }
          if (signal?.aborted) {
            return;
          }
          failedCount += 1;
          onProgress?.({
            type: 'file_error',
            fileId: file.id,
            virtualPath: file.virtualPath,
            error: err instanceof Error ? err.message : String(err),
          });
          if (!continueOnError) {
            throw err;
          }
        } finally {
          prepared.releaseFileCapacity?.(file.id);
        }
      },
      { continueOnError }
    );
  } finally {
    release();
    // Bump pool revision before emitting complete so immediate client reloads bypass stale ETags.
    if (results.length > 0) {
      bumpPoolRevision(sourcePoolId);
      invalidateDiscrepancyCache(sourceAccountId);
      invalidateDiscrepancyCache(targetAccountId);
    }
  }

  if (!signal?.aborted) {
    onProgress?.({
      type: 'complete',
      movedCount: results.length,
      failedCount,
      movedBytes: totalBytesMoved,
    });
  }

  return {
    sourceAccountId,
    targetAccountId,
    totalFiles: results.length,
    totalBytesMoved,
    results,
  };
}

export async function rebalanceFilesBatch(
  fileIds: string[],
  targetAccountId: string,
  options?: RebalanceBatchOptions
): Promise<BatchRebalanceResult> {
  const prepared = await prepareRebalanceBatch(fileIds, targetAccountId);
  return executePreparedRebalanceBatch(prepared, options);
}

export async function planAccountRebalance(
  sourceAccountId: string
): Promise<AccountRebalancePlan | null> {
  const account = await db.query.accounts.findFirst({
    where: eq(accounts.id, sourceAccountId),
  });

  if (!account) {
    throw new Error(`Account ${sourceAccountId} not found`);
  }

  const usable = calculateUsableLimit(account.quotaLimitBytes);
  if (account.quotaUsedBytes <= usable) {
    return null;
  }

  const excessBytes = account.quotaUsedBytes - usable;
  const candidateFiles = await db.query.files.findMany({
    where: eq(files.accountId, sourceAccountId),
    orderBy: (files, { desc }) => [desc(files.sizeBytes)],
  });

  return {
    sourceAccountId,
    excessBytes,
    candidateFiles,
  };
}

export async function executeAutoRebalance(
  sourceAccountId: string
): Promise<RebalanceOperationResult[]> {
  const sourceAccount = await db.query.accounts.findFirst({
    where: eq(accounts.id, sourceAccountId),
  });

  if (!sourceAccount) {
    throw new Error(`Source account ${sourceAccountId} not found`);
  }

  const plan = await planAccountRebalance(sourceAccountId);
  if (!plan || plan.candidateFiles.length === 0) {
    return [];
  }

  const allAccounts = await db.query.accounts.findMany();
  const targetCandidates = allAccounts.filter(
    (a) => a.poolId === sourceAccount.poolId && a.id !== sourceAccountId && !a.isDisabled
  );

  const transferStatsByAccount = await getTransferStatsByAccountMap(
    targetCandidates.map((cand) => cand.id)
  );
  const targetStates = targetCandidates.map((cand) => ({
    id: cand.id,
    headroomBytes: calculateHeadroom(cand.quotaLimitBytes, cand.quotaUsedBytes),
    remainingDailyBytes: transferStatsByAccount.get(cand.id)!.remainingUploadBytes24h,
  }));

  let remainingExcess = plan.excessBytes;
  const groupedByTarget = new Map<string, string[]>();

  for (const candidateFile of plan.candidateFiles) {
    if (remainingExcess <= 0) break;

    const eligibleTargets = targetStates.filter(
      (t) => t.headroomBytes >= candidateFile.sizeBytes && t.remainingDailyBytes >= candidateFile.sizeBytes
    );

    if (eligibleTargets.length === 0) {
      console.warn(
        `Auto-rebalance: No candidate account has both headroom and daily transfer quota for ${candidateFile.virtualPath} (${candidateFile.sizeBytes} bytes)`
      );
      continue;
    }

    eligibleTargets.sort((a, b) => b.headroomBytes - a.headroomBytes);
    const chosenTarget = eligibleTargets[0];

    const existing = groupedByTarget.get(chosenTarget.id);
    if (existing) {
      existing.push(candidateFile.id);
    } else {
      groupedByTarget.set(chosenTarget.id, [candidateFile.id]);
    }

    remainingExcess -= candidateFile.sizeBytes;
    chosenTarget.headroomBytes -= candidateFile.sizeBytes;
    chosenTarget.remainingDailyBytes -= candidateFile.sizeBytes;
  }

  const results: RebalanceOperationResult[] = [];
  const batchErrors: unknown[] = [];
  for (const [targetAccountId, fileIds] of groupedByTarget) {
    try {
      const batchResult = await rebalanceFilesBatch(fileIds, targetAccountId);
      results.push(...batchResult.results);
    } catch (err) {
      console.error(`Auto-rebalance failed for target ${targetAccountId}:`, err);
      batchErrors.push(err);
    }
  }

  if (batchErrors.length > 0) {
    if (batchErrors.length === 1) {
      throw batchErrors[0];
    }
    throw new AggregateError(
      batchErrors,
      `Auto-rebalance failed for ${batchErrors.length} target account(s)`
    );
  }

  return results;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const val = bytes / Math.pow(k, i);
  return `${val >= 10 || i === 0 ? Math.round(val) : val.toFixed(2)} ${sizes[i]}`;
}

