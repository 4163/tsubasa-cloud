import type { drive_v3 } from 'googleapis';
import { sqlite } from '../db/index.js';
import { getDriveClient } from './client.js';
import { scaleDriveDelayMs } from './endpoint.js';
import { copyDriveFileCrossAccountWithMeta, type CopyCrossAccountResult } from './crossAccountCopy.js';
import { getDriveErrorStatus, isDriveNotFoundError, withDriveRetry } from './errors.js';
import { enqueueDriveOutbox, scheduleOutboxDrain } from './outbox.js';
import { deleteRemoteFileIgnoreNotFound } from './outboxExecutors.js';
import { notifyAccountDrainWaitersIfIdle } from './outboxQueue.js';

const MD5_HEX_RE = /^[a-f0-9]{32}$/i;
const ACL_PROPAGATION_BACKOFF_MS = [300, 800, 1_500, 2_500];

export function normalizeMd5(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return MD5_HEX_RE.test(trimmed) ? trimmed : null;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureFolderShareForJob(params: {
  jobId: string;
  sourceAccountId: string;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
}): Promise<string> {
  const { jobId, sourceAccountId, sourceFolderId, targetAccountId, targetAccountEmail } = params;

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

  const driveSource = getDriveClient(sourceAccountId);
  const shareRes = await withDriveRetry(() =>
    driveSource.permissions.create({
      fileId: sourceFolderId,
      sendNotificationEmail: false,
      requestBody: {
        role: 'reader',
        type: 'user',
        emailAddress: targetAccountEmail,
      },
      supportsAllDrives: false,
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

export async function revokeJobShares(jobId: string): Promise<{ revokedCount: number; failedCount: number }> {
  const shares = sqlite
    .prepare(
      `SELECT source_folder_id as sourceFolderId,
              target_account_id as targetAccountId,
              permission_id as permissionId,
              source_account_id as sourceAccountId
       FROM transfer_job_shares
       WHERE job_id = ? AND revoked_at IS NULL`
    )
    .all(jobId) as Array<{
    sourceFolderId: string;
    targetAccountId: string;
    permissionId: string;
    sourceAccountId: string | null;
  }>;

  let revokedCount = 0;
  let failedCount = 0;

  const markRevokedStmt = sqlite.prepare(
    `UPDATE transfer_job_shares
     SET revoked_at = unixepoch()
     WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND permission_id = ?`
  );

  for (const share of shares) {
    if (!share.sourceAccountId) {
      continue;
    }
    try {
      const driveSource = getDriveClient(share.sourceAccountId);
      await withDriveRetry(() =>
        driveSource.permissions.delete({
          fileId: share.sourceFolderId,
          permissionId: share.permissionId,
          supportsAllDrives: false,
        })
      );
      markRevokedStmt.run(jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
      revokedCount += 1;
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        markRevokedStmt.run(jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
        revokedCount += 1;
      } else {
        failedCount += 1;
        console.warn(
          `Failed to revoke temporary permission ${share.permissionId} on folder ${share.sourceFolderId} (job ${jobId}):`,
          err
        );
      }
    }
  }

  return { revokedCount, failedCount };
}

export async function copyDriveFileWithAclRetry(params: {
  driveTarget: drive_v3.Drive;
  sourceDriveFileId: string;
  targetRemoteFolderId: string;
  destFileName: string;
  appProperties: Record<string, string>;
}): Promise<{ id: string; size: number | null; md5Checksum: string | null }> {
  let lastErr: unknown;

  for (let attempt = 0; attempt <= ACL_PROPAGATION_BACKOFF_MS.length; attempt += 1) {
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
          supportsAllDrives: false,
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
      if (status === 404 && attempt < ACL_PROPAGATION_BACKOFF_MS.length) {
        await sleepMs(scaleDriveDelayMs(ACL_PROPAGATION_BACKOFF_MS[attempt]));
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

export function isCopiedFileIntegrityValid(params: {
  expectedSizeBytes: number;
  expectedHash: string | null;
  actualSize: number | null;
  actualMd5: string | null;
}): boolean {
  const expectedMd5 = normalizeMd5(params.expectedHash);
  const actualMd5 = normalizeMd5(params.actualMd5);
  if (expectedMd5 && actualMd5 && actualMd5 !== expectedMd5) {
    return false;
  }
  if (params.actualSize !== null && params.actualSize !== params.expectedSizeBytes) {
    return false;
  }
  return true;
}

export async function findOrVerifyExistingRemoteCopy(params: {
  driveTarget: drive_v3.Drive;
  targetAccountId: string;
  targetPoolId: number;
  targetRemoteFolderId: string;
  virtualId: string;
  existingDestDriveFileId: string | null;
  previousAttempts: number;
  expectedSizeBytes: number;
  expectedHash: string | null;
  expectedTrashed?: boolean;
  contextLabel: string;
}): Promise<CopyCrossAccountResult | null> {
  const expectedTrashed = params.expectedTrashed ?? false;

  const inspectById = async (fileId: string): Promise<CopyCrossAccountResult | null> => {
    try {
      const res = await withDriveRetry(() =>
        params.driveTarget.files.get({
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
        await deleteDriveFileWithOutboxFallback(params.driveTarget, {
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

  if (params.existingDestDriveFileId) {
    const verified = await inspectById(params.existingDestDriveFileId);
    if (verified) {
      return verified;
    }
  }

  if (params.previousAttempts <= 0) {
    return null;
  }

  const escapedParent = params.targetRemoteFolderId.replace(/'/g, "\\'");
  const escapedVirtualId = params.virtualId.replace(/'/g, "\\'");
  const listRes = await withDriveRetry(() =>
    params.driveTarget.files.list({
      q: `'${escapedParent}' in parents and appProperties has { key='tsubasa_virtual_id' and value='${escapedVirtualId}' } and trashed = ${expectedTrashed ? 'true' : 'false'}`,
      spaces: 'drive',
      fields: 'files(id, size, md5Checksum, trashed)',
      pageSize: 10,
      supportsAllDrives: false,
    })
  );

  const candidates = listRes.data.files ?? [];
  let matched: CopyCrossAccountResult | null = null;
  for (const cand of candidates) {
    if (!cand.id) continue;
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
      await deleteDriveFileWithOutboxFallback(params.driveTarget, {
        accountId: params.targetAccountId,
        poolId: params.targetPoolId,
        fileId: params.virtualId,
        driveFileId: cand.id,
        contextLabel: `${params.contextLabel} duplicate pre-commit copy cleanup`,
      });
    }
  }

  return matched;
}

/**
 * Shared internal cross-account copy with ACL-propagation retry, per-file share fallback,
 * MD5 + byte-size verification, and remote cleanup on verification mismatch.
 */
export async function copyInternalFileWithFallbackAndVerify(params: {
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

  const expectedMd5 = normalizeMd5(params.expectedHash);
  if (
    !isCopiedFileIntegrityValid({
      expectedSizeBytes: params.expectedSizeBytes,
      expectedHash: params.expectedHash,
      actualSize: copied.size,
      actualMd5: copied.md5Checksum,
    })
  ) {
    await deleteDriveFileWithOutboxFallback(driveTarget, {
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

/**
 * Completes a source file deletion whose durable file_delete outbox row was already
 * committed atomically inside the SQLite move/rebalance/evacuate transaction.
 * Removes the outbox row once Drive confirms deletion; otherwise schedules outbox retries.
 */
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

export async function deleteDriveFileWithOutboxFallback(
  drive: drive_v3.Drive,
  params: {
    accountId: string;
    poolId: number;
    fileId: string;
    driveFileId: string;
    virtualPath?: string;
    contextLabel: string;
  }
): Promise<void> {
  try {
    await deleteRemoteFileIgnoreNotFound(drive, params.driveFileId);
  } catch (err) {
    console.warn(`Failed to delete Drive file ${params.driveFileId} (${params.contextLabel}):`, err);
    enqueueDriveOutbox([
      {
        accountId: params.accountId,
        poolId: params.poolId,
        opType: 'file_delete',
        driveFileId: params.driveFileId,
        payload: {
          fileId: params.fileId,
          driveFileId: params.driveFileId,
          ...(params.virtualPath ? { virtualPath: params.virtualPath } : {}),
        },
      },
    ]);
  }
}

/**
 * O(1) incremental counter update for transfer_jobs instead of per-item GROUP BY scans.
 */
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

/**
 * Reconciles transfer_jobs summary columns once at job end or resume.
 */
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
