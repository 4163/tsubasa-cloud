import type { drive_v3 } from 'googleapis';
import { sqlite } from '../../db/index.js';
import { type CapacityRelease, recordTransferSync, reserveAccountCapacity } from '../../storage/index.js';
import { extractJobKnownLocalPaths, redactLocalPathsInError } from '../../storage/transferJobs.js';
import { getDriveClient, refreshAccountLiveQuota } from '../core/client.js';
import { copyDriveFileCrossAccountWithMeta, type CopyCrossAccountResult } from '../core/crossAccountCopy.js';
import { scaleDriveDelayMs } from '../core/endpoint.js';
import {
  getDriveErrorStatus,
  isCopiedFileIntegrityValid,
  isDriveNotFoundError,
  ItemConflictError,
  runBoundedConcurrency,
  normalizeMd5,
  withDriveRetry,
} from '../core/errors.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { deleteRemoteFileIgnoreNotFound } from '../outbox/executors.js';
import { getPendingOutboxDeleteDriveIds, hasPendingOutboxDelete, notifyAccountDrainWaitersIfIdle } from '../outbox/queue.js';
import { deleteDriveFileWithOutboxFallback, enqueueDriveOutbox, scheduleOutboxDrain } from '../outbox/worker.js';

export const INTERNAL_ACL_PROPAGATION_BACKOFF_MS = [300, 800, 1_500, 2_500] as const;
export const EXTERNAL_ACL_PROPAGATION_BACKOFF_MS = [300, 800, 1_500, 2_500, 4_000] as const;

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureTransferJobFolderShare(params: {
  jobId: string;
  sourceDrive: drive_v3.Drive;
  sourceAccountId: string | null;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
  supportsAllDrives: boolean;
}): Promise<string> {
  const {
    jobId,
    sourceDrive,
    sourceAccountId,
    sourceFolderId,
    targetAccountId,
    targetAccountEmail,
    supportsAllDrives,
  } = params;

  const existing = sqlite
    .prepare(
      `SELECT permission_id as permissionId
       FROM transfer_job_shares
       WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND revoked_at IS NULL
       LIMIT 1`
    )
    .get(jobId, sourceFolderId, targetAccountId) as { permissionId: string } | undefined;

  if (existing) {
    return existing.permissionId;
  }

  const shareRes = await withDriveRetry(() =>
    sourceDrive.permissions.create({
      fileId: sourceFolderId,
      sendNotificationEmail: false,
      supportsAllDrives,
      requestBody: {
        role: 'reader',
        type: 'user',
        emailAddress: targetAccountEmail,
      },
    })
  );

  const permissionId = shareRes.data.id;
  if (!permissionId) {
    throw new Error(`Google Drive did not return a permission ID when sharing folder ${sourceFolderId}`);
  }

  sqlite
    .prepare(
      `INSERT OR IGNORE INTO transfer_job_shares (
        job_id, source_folder_id, target_account_id, permission_id, source_account_id, created_at
      ) VALUES (?, ?, ?, ?, ?, unixepoch())`
    )
    .run(jobId, sourceFolderId, targetAccountId, permissionId, sourceAccountId);

  return permissionId;
}

export async function ensureFolderShareForJob(params: {
  jobId: string;
  sourceAccountId: string;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
}): Promise<string> {
  return ensureTransferJobFolderShare({
    ...params,
    sourceDrive: getDriveClient(params.sourceAccountId),
    supportsAllDrives: false,
  });
}

export async function ensureExternalFolderShareForJob(params: {
  jobId: string;
  sourceDrive: drive_v3.Drive;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
}): Promise<string> {
  return ensureTransferJobFolderShare({
    ...params,
    sourceAccountId: null,
    supportsAllDrives: true,
  });
}

interface UnrevokedJobShareRow {
  sourceFolderId: string;
  targetAccountId: string;
  permissionId: string;
  sourceAccountId: string | null;
}

async function revokeTransferJobShares(params: {
  jobId: string;
  scope: 'internal' | 'external';
  externalDrive?: drive_v3.Drive | null;
}): Promise<{ revokedCount: number; failedCount: number }> {
  const scopeFilter =
    params.scope === 'internal' ? 'AND source_account_id IS NOT NULL' : 'AND source_account_id IS NULL';

  const shares = sqlite
    .prepare(
      `SELECT source_folder_id as sourceFolderId,
              target_account_id as targetAccountId,
              permission_id as permissionId,
              source_account_id as sourceAccountId
       FROM transfer_job_shares
       WHERE job_id = ? AND revoked_at IS NULL ${scopeFilter}`
    )
    .all(params.jobId) as UnrevokedJobShareRow[];

  if (shares.length === 0) {
    return { revokedCount: 0, failedCount: 0 };
  }

  if (params.scope === 'external' && !params.externalDrive) {
    return { revokedCount: 0, failedCount: shares.length };
  }

  const supportsAllDrives = params.scope === 'external';
  const warnLabel = params.scope === 'external' ? 'external import permission' : 'temporary permission';

  let revokedCount = 0;
  let failedCount = 0;

  const markRevokedStmt = sqlite.prepare(
    `UPDATE transfer_job_shares
     SET revoked_at = unixepoch()
     WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND permission_id = ?`
  );

  for (const share of shares) {
    try {
      const driveSource = share.sourceAccountId ? getDriveClient(share.sourceAccountId) : params.externalDrive;
      if (!driveSource) {
        failedCount += 1;
        continue;
      }
      await withDriveRetry(() =>
        driveSource.permissions.delete({
          fileId: share.sourceFolderId,
          permissionId: share.permissionId,
          supportsAllDrives,
        })
      );
      markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
      revokedCount += 1;
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
        revokedCount += 1;
      } else {
        failedCount += 1;
        console.warn(
          `Failed to revoke ${warnLabel} ${share.permissionId} on folder ${share.sourceFolderId} (job ${params.jobId}):`,
          err
        );
      }
    }
  }

  return { revokedCount, failedCount };
}

export function appendJobWarning(jobId: string, status: string, warning: string): void {
  sqlite.prepare(
    `UPDATE transfer_jobs
     SET last_error = COALESCE(NULLIF(last_error, '') || ' ', '') || ?, updated_at = unixepoch()
     WHERE id = ? AND status = ?`
  ).run(warning, jobId, status);
}

export function cancelInactiveJob(jobId: string): void {
  sqlite.transaction(() => {
    const result = sqlite.prepare(
      `UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch()
       WHERE id = ? AND status NOT IN ('completed', 'cancelled')`
    ).run(jobId);
    if (!result.changes) return;
    sqlite.prepare(
      `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
       WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
    ).run(jobId);
  }).immediate();
}

export async function cancelInactiveInternalJob(jobId: string, status: string): Promise<void> {
  cancelInactiveJob(jobId);
  const { failedCount } = await revokeJobShares(jobId);
  if (failedCount > 0) {
    appendJobWarning(jobId, status === 'completed' ? status : 'cancelled',
      `${failedCount} temporary Drive share(s) could not be revoked.`);
  }
}

export async function revokeJobShares(jobId: string): Promise<{ revokedCount: number; failedCount: number }> {
  return revokeTransferJobShares({ jobId, scope: 'internal' });
}

export async function revokeExternalImportJobShares(
  jobId: string,
  sourceDrive: drive_v3.Drive | null
): Promise<{ revokedCount: number; failedCount: number }> {
  return revokeTransferJobShares({ jobId, scope: 'external', externalDrive: sourceDrive });
}

export async function copyDriveFileWithAclRetry(params: {
  driveTarget: drive_v3.Drive;
  sourceDriveFileId: string;
  targetRemoteFolderId: string;
  destFileName: string;
  appProperties: Record<string, string>;
  supportsAllDrives?: boolean;
  backoffMs?: readonly number[];
}): Promise<{ id: string; size: number | null; md5Checksum: string | null }> {
  const supportsAllDrives = params.supportsAllDrives ?? false;
  const backoffMs = params.backoffMs ?? INTERNAL_ACL_PROPAGATION_BACKOFF_MS;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= backoffMs.length; attempt += 1) {
    try {
      const res = await withDriveRetry(() =>
        params.driveTarget.files.copy({
          fileId: params.sourceDriveFileId,
          requestBody: {
            name: params.destFileName,
            parents: [params.targetRemoteFolderId],
            appProperties: params.appProperties,
          },
          fields: 'id, name, size, md5Checksum',
          supportsAllDrives,
        })
      );
      const id = res.data.id;
      if (!id) {
        throw new Error('Google Drive copy returned an empty file ID');
      }
      const parsedSize = res.data.size !== undefined && res.data.size !== null ? Number(res.data.size) : null;
      return {
        id,
        size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
        md5Checksum: res.data.md5Checksum ? res.data.md5Checksum.toLowerCase() : null,
      };
    } catch (err) {
      lastErr = err;
      const status = getDriveErrorStatus(err);
      if (status === 404 && attempt < backoffMs.length) {
        await sleepMs(scaleDriveDelayMs(backoffMs[attempt]));
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

export async function preserveCopiedTrash(
  drive: drive_v3.Drive,
  accountId: string,
  poolId: number,
  fileId: string,
  driveFileId: string,
  signal?: AbortSignal
): Promise<(() => void) | undefined> {
  try {
    await withDriveRetry(
      () => drive.files.update(
        { fileId: driveFileId, requestBody: { trashed: true }, supportsAllDrives: false },
        { signal }
      ),
      { signal }
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn(`Failed to preserve trashed state on copied file ${driveFileId}:`, err);
    return () => enqueueDriveOutbox([{
      accountId,
      poolId,
      opType: 'file_trash',
      driveFileId,
      payload: { fileId, driveFileId },
    }]);
  }
}

export function assertMoveSourceUnchanged(source: {
  id: string;
  poolId: number;
  accountId: string;
  driveFileId: string;
  virtualPath: string;
  hash: string | null;
  sizeBytes: number;
  isTrashed: boolean | number;
}, sourcePoolId: number, sourceAccountId: string): void {
  const current = sqlite.prepare(
    `SELECT 1 FROM files WHERE id = ? AND pool_id = ? AND account_id = ? AND drive_file_id = ?
     AND virtual_path = ? AND hash IS ? AND size_bytes = ? AND is_trashed = ?`
  ).get(source.id, sourcePoolId, sourceAccountId, source.driveFileId, source.virtualPath,
    source.hash, source.sizeBytes, Number(source.isTrashed));
  if (!current || source.poolId !== sourcePoolId || source.accountId !== sourceAccountId) {
    throw new ItemConflictError(`Source file changed during transfer: ${source.virtualPath}`);
  }
}

function isEligibleJobTarget(accountId: string, poolId: number): boolean {
  return Boolean(sqlite.prepare(
    "SELECT 1 FROM accounts WHERE id = ? AND pool_id = ? AND is_disabled = 0 AND sync_state != 'error'"
  ).get(accountId, poolId));
}

export function assertJobCopyAvailable(accountId: string, poolId: number, driveFileId: string): void {
  if (!isEligibleJobTarget(accountId, poolId) || hasPendingOutboxDelete(accountId, driveFileId)) {
    throw new ItemConflictError(`Drive copy ${driveFileId} is no longer available in pool ${poolId}`);
  }
}

export async function cleanupUnreferencedJobCopy(
  drive: drive_v3.Drive,
  params: Parameters<typeof deleteDriveFileWithOutboxFallback>[1]
): Promise<void> {
  const { accountId, driveFileId } = params;
  if (sqlite.prepare('SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1')
    .get(accountId, driveFileId) || hasPendingOutboxDelete(accountId, driveFileId)) return;
  await deleteDriveFileWithOutboxFallback(drive, params);
}

export async function prepareCopyRecovery(
  items: readonly {
    id: string;
    targetAccountId: string | null;
    sizeBytes: number;
    destDriveFileId: string | null;
    attempts: number;
  }[],
  poolId: number
) {
  const pendingByAccount = new Map<string, string[]>();
  const holds = new Map<string, CapacityRelease>();
  const releaseItem = (itemId: string) => {
    holds.get(itemId)?.();
    holds.delete(itemId);
  };
  const releaseAll = () => {
    for (const release of holds.values()) release();
    holds.clear();
  };

  try {
    for (const item of items) {
      const { targetAccountId, sizeBytes } = item;
      if (!targetAccountId || (!item.destDriveFileId && !item.attempts)) continue;
      let ids = pendingByAccount.get(targetAccountId);
      if (!ids) {
        if (!isEligibleJobTarget(targetAccountId, poolId)) continue;
        ids = [];
        pendingByAccount.set(targetAccountId, ids);
      }
      ids.push(item.id);
      holds.set(item.id, reserveAccountCapacity(targetAccountId, sizeBytes, sizeBytes));
    }
    await runBoundedConcurrency([...pendingByAccount], 4, async ([accountId, ids]) => {
      try {
        if (await refreshAccountLiveQuota(accountId) === null) return;
        for (const id of ids) releaseItem(id);
      } catch (err) {
        console.warn(`Could not refresh Drive quota for ${accountId} during copy recovery:`, err);
      }
    });
    return { releaseItem, releaseAll, hasHold: (itemId: string) => holds.has(itemId) };
  } catch (err) {
    releaseAll();
    throw err;
  }
}

export function recordJobCopy(accountId: string, poolId: number, driveFileId: string, bytes: number): void {
  recordTransferSync(accountId, 'upload', bytes, Date.now(), poolId, `job-copy:${accountId}:${driveFileId}`);
}

export async function findOrVerifyExistingRemoteCopy(params: {
  targetAccountId: string;
  targetPoolId: number;
  parentDir: string;
  virtualId: string;
  existingDestDriveFileId: string | null;
  previousAttempts: number;
  expectedSizeBytes: number;
  expectedHash: string | null;
  expectedTrashed?: boolean;
  contextLabel: string;
}): Promise<CopyCrossAccountResult | null> {
  const { targetAccountId, targetPoolId } = params;
  if ((!params.existingDestDriveFileId && params.previousAttempts <= 0)
      || !isEligibleJobTarget(targetAccountId, targetPoolId)) return null;

  const pendingDeletes = getPendingOutboxDeleteDriveIds(targetAccountId);
  const driveTarget = getDriveClient(targetAccountId);
  const expectedTrashed = params.expectedTrashed ?? false;

  const inspectById = async (fileId: string): Promise<CopyCrossAccountResult | null> => {
    try {
      const res = await withDriveRetry(() =>
        driveTarget.files.get({
          fileId,
          fields: 'id, size, md5Checksum, trashed',
          supportsAllDrives: false,
        })
      );
      const id = res.data.id;
      if (!id) {
        return null;
      }
      if (!expectedTrashed && Boolean(res.data.trashed)) {
        return null;
      }
      const parsedSize = res.data.size !== undefined && res.data.size !== null ? Number(res.data.size) : null;
      const actualSize = parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null;
      const actualMd5 = res.data.md5Checksum ? res.data.md5Checksum.toLowerCase() : null;

      if (
        !isCopiedFileIntegrityValid({
          expectedSizeBytes: params.expectedSizeBytes,
          expectedHash: params.expectedHash,
          actualSize,
          actualMd5,
        })
      ) {
        await cleanupUnreferencedJobCopy(driveTarget, {
          accountId: params.targetAccountId,
          poolId: params.targetPoolId,
          fileId: params.virtualId,
          driveFileId: id,
          contextLabel: `${params.contextLabel} corrupt pre-commit copy cleanup`,
        });
        return null;
      }

      return { id, size: actualSize, md5Checksum: actualMd5 };
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  };

  if (params.existingDestDriveFileId && !pendingDeletes.has(params.existingDestDriveFileId)) {
    const verified = await inspectById(params.existingDestDriveFileId);
    if (verified) {
      recordJobCopy(targetAccountId, targetPoolId, verified.id, verified.size ?? params.expectedSizeBytes);
      return verified;
    }
  }

  if (params.previousAttempts <= 0) {
    return null;
  }

  const root = await getAccountRootFolderId(targetAccountId);
  const folderId = await ensureRemoteFolderHierarchy(driveTarget, root, params.parentDir);
  const escapedParent = folderId.replace(/'/g, "\\'");
  const escapedVirtualId = params.virtualId.replace(/'/g, "\\'");
  const listRes = await withDriveRetry(() =>
    driveTarget.files.list({
      q: `'${escapedParent}' in parents and appProperties has { key='tsubasa_virtual_id' and value='${escapedVirtualId}' }${expectedTrashed ? '' : ' and trashed = false'}`,
      spaces: 'drive',
      fields: 'files(id, size, md5Checksum, trashed)',
      pageSize: 10,
      supportsAllDrives: false,
    })
  );

  const candidates = listRes.data.files ?? [];
  let matched: CopyCrossAccountResult | null = null;
  for (const cand of candidates) {
    if (!cand.id || pendingDeletes.has(cand.id)) continue;
    const parsedSize = cand.size !== undefined && cand.size !== null ? Number(cand.size) : null;
    const actualSize = parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null;
    const actualMd5 = cand.md5Checksum ? cand.md5Checksum.toLowerCase() : null;
    const valid = isCopiedFileIntegrityValid({
      expectedSizeBytes: params.expectedSizeBytes,
      expectedHash: params.expectedHash,
      actualSize,
      actualMd5,
    });

    if (valid && !matched) {
      matched = { id: cand.id, size: actualSize, md5Checksum: actualMd5 };
    } else {
      await cleanupUnreferencedJobCopy(driveTarget, {
        accountId: params.targetAccountId,
        poolId: params.targetPoolId,
        fileId: params.virtualId,
        driveFileId: cand.id,
        contextLabel: `${params.contextLabel} duplicate pre-commit copy cleanup`,
      });
    }
  }

  if (matched) {
    recordJobCopy(targetAccountId, targetPoolId, matched.id, matched.size ?? params.expectedSizeBytes);
  }
  return matched;
}

export async function copyInternalFileWithFallbackAndVerify(params: {
  release: CapacityRelease;
  sourceAccountId: string;
  sourceDriveFileId: string;
  sourceFileId: string;
  expectedSizeBytes: number;
  expectedHash: string | null;
  targetAccountId: string;
  targetAccountEmail?: string;
  targetPoolId: number;
  targetRemoteFolderId: string;
  destFileName: string;
  destVirtualPath: string;
  appProperties: Record<string, string>;
  contextLabel: string;
  jobId?: string;
}): Promise<CopyCrossAccountResult> {
  const driveTarget = getDriveClient(params.targetAccountId);
  let copied: CopyCrossAccountResult;

  try {
    copied = await copyDriveFileWithAclRetry({
      driveTarget,
      sourceDriveFileId: params.sourceDriveFileId,
      targetRemoteFolderId: params.targetRemoteFolderId,
      destFileName: params.destFileName,
      appProperties: params.appProperties,
    });
  } catch (copyErr) {
    if (isDriveNotFoundError(copyErr) && params.sourceAccountId !== params.targetAccountId) {
      copied = await copyDriveFileCrossAccountWithMeta({
        sourceAccountId: params.sourceAccountId,
        sourceDriveFileId: params.sourceDriveFileId,
        targetAccountId: params.targetAccountId,
        targetAccountEmail: params.targetAccountEmail,
        targetRemoteFolderId: params.targetRemoteFolderId,
        destFileName: params.destFileName,
        appProperties: params.appProperties,
        fields: 'id, name, size, md5Checksum',
        jobId: params.jobId,
      });
    } else {
      throw copyErr;
    }
  }

  const uploadedBytes = copied.size ?? params.expectedSizeBytes;
  recordJobCopy(params.targetAccountId, params.targetPoolId, copied.id, uploadedBytes);
  params.release.accountForLoggedBytes(uploadedBytes);
  const expectedMd5 = normalizeMd5(params.expectedHash);
  if (
    !isCopiedFileIntegrityValid({
      expectedSizeBytes: params.expectedSizeBytes,
      expectedHash: params.expectedHash,
      actualSize: copied.size,
      actualMd5: copied.md5Checksum,
    })
  ) {
    await cleanupUnreferencedJobCopy(driveTarget, {
      accountId: params.targetAccountId,
      poolId: params.targetPoolId,
      fileId: params.sourceFileId,
      driveFileId: copied.id,
      contextLabel: `${params.contextLabel} verification cleanup`,
    });
    throw new Error(
      `${params.contextLabel} verification failed for "${params.destVirtualPath}": expected md5=${expectedMd5} size=${params.expectedSizeBytes}, got md5=${copied.md5Checksum} size=${copied.size}`
    );
  }

  return copied;
}

export async function completeCommittedSourceDelete(
  drive: drive_v3.Drive,
  params: {
    outboxId: string;
    accountId: string;
    driveFileId: string;
    contextLabel: string;
  }
): Promise<void> {
  try {
    await deleteRemoteFileIgnoreNotFound(drive, params.driveFileId);
    if (sqlite.open) {
      sqlite
        .prepare(`DELETE FROM drive_outbox WHERE id = ? AND status IN ('pending', 'failed')`)
        .run(params.outboxId);
      notifyAccountDrainWaitersIfIdle(params.accountId);
    }
  } catch (err) {
    console.warn(`Failed to delete Drive file ${params.driveFileId} (${params.contextLabel}):`, err);
    scheduleOutboxDrain(0);
  }
}

export function incrementTransferJobProgress(
  jobId: string,
  delta: {
    completedDelta?: number;
    failedDelta?: number;
    skippedDelta?: number;
    bytesDelta?: number;
  }
): void {
  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET completed_items = MAX(0, completed_items + ?),
           failed_items = MAX(0, failed_items + ?),
           skipped_items = MAX(0, skipped_items + ?),
           transferred_bytes = MAX(0, transferred_bytes + ?),
           updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(
      delta.completedDelta ?? 0,
      delta.failedDelta ?? 0,
      delta.skippedDelta ?? 0,
      delta.bytesDelta ?? 0,
      jobId
    );
}

export function reconcileTransferJobCounters(jobId: string): {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  skipped: number;
  cancelled: number;
  transferredBytes: number;
} {
  const rows = sqlite
    .prepare(
      `SELECT status, COUNT(*) as cnt, COALESCE(SUM(transferred_bytes), 0) as bytes
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY status`
    )
    .all(jobId) as Array<{ status: string; cnt: number; bytes: number }>;

  const counts = {
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    transferredBytes: 0,
  };

  for (const r of rows) {
    const cnt = Number(r.cnt);
    if (r.status === 'pending') counts.pending = cnt;
    else if (r.status === 'running') counts.running = cnt;
    else if (r.status === 'completed') {
      counts.completed = cnt;
      counts.transferredBytes += Number(r.bytes);
    } else if (r.status === 'failed') counts.failed = cnt;
    else if (r.status === 'skipped') counts.skipped = cnt;
    else if (r.status === 'cancelled') counts.cancelled = cnt;
  }

  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET completed_items = ?, failed_items = ?, skipped_items = ?, transferred_bytes = ?, updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(counts.completed, counts.failed, counts.skipped, counts.transferredBytes, jobId);

  return counts;
}

export interface TransferJobTargetAccountSummary {
  accountId: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  pendingItems: number;
  totalBytes: number;
  transferredBytes: number;
}

export interface TransferJobFailedItemSummary {
  id: string;
  virtualPath: string;
  fileName: string;
  sourceAccountId: string | null;
  targetAccountId: string | null;
  sizeBytes: number;
  lastError: string | null;
}

export interface TransferJobDiagnostics {
  targetAccountSummary: TransferJobTargetAccountSummary[];
  failedItems: TransferJobFailedItemSummary[];
  failedItemsTotal: number;
}

export interface ReadTransferJobDiagnosticsOptions {
  redactLocalPaths?: boolean;
}

export function readTransferJobDiagnostics(
  jobId: string,
  failedLimit = 50,
  options?: ReadTransferJobDiagnosticsOptions
): TransferJobDiagnostics {
  const redactLocalPaths = options?.redactLocalPaths === true;
  const accountRows = sqlite
    .prepare(
      `SELECT target_account_id as accountId,
              COUNT(*) as totalItems,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completedItems,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failedItems,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) as skippedItems,
              SUM(CASE WHEN status IN ('pending', 'running', 'paused') THEN 1 ELSE 0 END) as pendingItems,
              COALESCE(SUM(size_bytes), 0) as totalBytes,
              COALESCE(SUM(transferred_bytes), 0) as transferredBytes
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY target_account_id
       ORDER BY totalBytes DESC, accountId ASC`
    )
    .all(jobId) as Array<{
    accountId: string | null;
    totalItems: number;
    completedItems: number;
    failedItems: number;
    skippedItems: number;
    pendingItems: number;
    totalBytes: number;
    transferredBytes: number;
  }>;

  const targetAccountSummary: TransferJobTargetAccountSummary[] = accountRows.map((r) => ({
    accountId: r.accountId ?? null,
    totalItems: Number(r.totalItems ?? 0),
    completedItems: Number(r.completedItems ?? 0),
    failedItems: Number(r.failedItems ?? 0),
    skippedItems: Number(r.skippedItems ?? 0),
    pendingItems: Number(r.pendingItems ?? 0),
    totalBytes: Number(r.totalBytes ?? 0),
    transferredBytes: Number(r.transferredBytes ?? 0),
  }));

  const failedCountRow = sqlite
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM transfer_job_items
       WHERE job_id = ? AND status = 'failed'`
    )
    .get(jobId) as { cnt: number } | undefined;
  const failedItemsTotal = Number(failedCountRow?.cnt ?? 0);

  let failedItems: TransferJobFailedItemSummary[] = [];
  if (failedItemsTotal > 0) {
    const rawFailedItems = sqlite
      .prepare(
        `SELECT id, virtual_path as virtualPath, file_name as fileName,
                source_account_id as sourceAccountId, target_account_id as targetAccountId,
                size_bytes as sizeBytes, last_error as lastError, local_path as localPath
         FROM transfer_job_items
         WHERE job_id = ? AND status = 'failed'
         ORDER BY updated_at DESC, rowid ASC
         LIMIT ?`
      )
      .all(jobId, failedLimit) as Array<TransferJobFailedItemSummary & { localPath: string | null }>;

    const jobMetaJson = redactLocalPaths
      ? (sqlite
          .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
          .get(jobId) as { metadataJson: string | null } | undefined)?.metadataJson
      : undefined;
    const knownJobPaths = redactLocalPaths ? extractJobKnownLocalPaths(jobMetaJson) : undefined;

    failedItems = rawFailedItems.map(({ localPath, ...item }) => {
      if (!redactLocalPaths) {
        return item;
      }
      const itemKnownPaths = localPath
        ? extractJobKnownLocalPaths(jobMetaJson, [localPath])
        : knownJobPaths;
      return {
        ...item,
        lastError: redactLocalPathsInError(item.lastError, itemKnownPaths),
      };
    });
  }

  return {
    targetAccountSummary,
    failedItems,
    failedItemsTotal,
  };
}
