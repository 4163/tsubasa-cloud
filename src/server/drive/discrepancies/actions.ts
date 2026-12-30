import path from 'node:path';
import { db, sqlite } from '../../db/index.js';
import { accounts, files, type FileRecord } from '../../db/schema.js';
import { eq, and } from 'drizzle-orm';
import {
  getDriveClient,
  refreshAccountLiveQuota,
} from '../core/client.js';
import { getClearedAppPropertiesRequest } from '../core/appProperties.js';
import { resolveRemoteParentPath } from '../core/remoteTree.js';
import { ItemConflictError, withDriveRetry, runBoundedConcurrency } from '../core/errors.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { FileExceedsCeilingError, MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { isMutationLocked, pendingAppPropertyDriveIds } from '../core/localIndex.js';
import {
  bumpScanGeneration,
  getCachedDiscrepancyReport,
  getCachedUnindexedConflictTargetDriveIds,
  invalidateDiscrepancyCache,
  promoteCachedConflictTarget,
  removeDriveIdFromCachedReport,
  findCachedDiscrepancyItem,
} from './cache.js';
import {
  acquireMutationLock,
  clearPendingDriveSync,
  releaseMutationLock,
  stampAcceptedAppProperties,
  commitIndexedFileTx,
  upsertIndexedFileInCurrentTx,
  performEjectFileToDriveRoot,
  DRIVE_BATCH_CONCURRENCY,
} from './indexing.js';
import { scanAccountDiscrepancies } from './scan.js';
import type { PreScannedExternalFile, AppPropertyStamp } from './types.js';
import type { PreScannedBatchItem } from './conflicts.js';

export async function acceptExternalFile(
  accountId: string,
  driveFileId: string,
  targetVirtualPath?: string,
  preScanned?: PreScannedExternalFile
): Promise<FileRecord> {
  let lockKey: string | null = null;
  let committed: { driveFileId: string; fileId: string; virtualPath: string } | null = null;

  try {
    lockKey = acquireMutationLock(accountId, driveFileId);

    const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
    const poolId = account?.poolId ?? 1;

    const cachedItem = findCachedDiscrepancyItem(accountId, driveFileId);
    const fastVirtualPath = targetVirtualPath ?? cachedItem?.virtualPath;
    const fastSizeBytes = preScanned?.sizeBytes ?? cachedItem?.sizeBytes;

    if (fastVirtualPath && fastSizeBytes !== undefined && Number.isFinite(fastSizeBytes)) {
      if (fastSizeBytes > MAX_SINGLE_FILE_BYTES) {
        throw new FileExceedsCeilingError(fastSizeBytes);
      }
      const virtualPath = normalizeVirtualPath(fastVirtualPath);
      const fileName = path.posix.basename(virtualPath);
      const mimeType = preScanned?.mimeType ?? cachedItem?.mimeType ?? 'application/octet-stream';
      const hash = preScanned?.hash !== undefined ? preScanned.hash : (cachedItem?.hash ?? null);

      const committedFileId = commitIndexedFileTx({
        poolId,
        accountId,
        driveFileId,
        virtualPath,
        fileName,
        sizeBytes: fastSizeBytes,
        mimeType,
        hash,
        markPendingDriveSync: true,
      });

      promoteCachedConflictTarget(accountId, {
        driveFileId,
        fileId: committedFileId,
        virtualPath,
      });
      removeDriveIdFromCachedReport(accountId, driveFileId);
      bumpScanGeneration(accountId);
      committed = { driveFileId, fileId: committedFileId, virtualPath };
    } else {
      const drive = getDriveClient(accountId);
      const fileRes = await withDriveRetry(() =>
        drive.files.get({
          fileId: driveFileId,
          fields: 'id, name, size, mimeType, md5Checksum, parents, trashed, appProperties',
          supportsAllDrives: false,
        })
      );

      const remote = fileRes.data;
      if (!remote.id || !remote.name) {
        throw new Error(`File ${driveFileId} not found in Google Drive`);
      }
      if (remote.trashed === true) {
        throw new ItemConflictError('This file was trashed in Google Drive. Scan again before accepting it.');
      }
      const remoteId = remote.id;

      let finalVirtualPath = targetVirtualPath;
      if (!finalVirtualPath) {
        if (account?.rootFolderId && remote.parents?.length) {
          const parentCache = new Map<string, string | null>();
          const parentResult = await resolveRemoteParentPath(
            drive,
            account.rootFolderId,
            remote.parents[0],
            parentCache
          );
          const parentFolderPath = parentResult.isInsidePool ? parentResult.path : '/';
          finalVirtualPath = parentFolderPath === '/' ? `/${remote.name}` : `${parentFolderPath}/${remote.name}`;
        } else {
          finalVirtualPath = `/${remote.name}`;
        }
      }

      const sizeBytes = Number(remote.size || 0);
      if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
        throw new FileExceedsCeilingError(sizeBytes);
      }
      const virtualPath = normalizeVirtualPath(finalVirtualPath);
      const fileName = path.posix.basename(virtualPath);
      const mimeType = remote.mimeType || 'application/octet-stream';
      const hash = remote.md5Checksum || null;

      const committedFileId = commitIndexedFileTx({
        poolId,
        accountId,
        driveFileId: remoteId,
        virtualPath,
        fileName,
        sizeBytes,
        mimeType,
        hash,
        preferredFileId: remote.appProperties?.tsubasa_virtual_id || undefined,
        markPendingDriveSync: true,
      });

      promoteCachedConflictTarget(accountId, {
        driveFileId: remoteId,
        fileId: committedFileId,
        virtualPath,
      });
      removeDriveIdFromCachedReport(accountId, driveFileId);
      bumpScanGeneration(accountId);
      committed = { driveFileId: remoteId, fileId: committedFileId, virtualPath };
    }
  } catch (err) {
    if (err instanceof ItemConflictError) {
      invalidateDiscrepancyCache(accountId);
    }
    throw err;
  } finally {
    releaseMutationLock(lockKey);
  }

  pendingAppPropertyDriveIds.add(committed.driveFileId);
  void stampAcceptedAppProperties(accountId, [
    { driveFileId: committed.driveFileId, fileId: committed.fileId },
  ]);

  const inserted = await db.query.files.findFirst({ where: eq(files.id, committed.fileId) });
  if (!inserted) {
    throw new Error(`Failed to load accepted file ${committed.fileId}`);
  }
  return inserted;
}

export async function ejectAllExternalFiles(
  accountId: string
): Promise<{ ejectedCount: number; failedCount: number }> {
  const report = await scanAccountDiscrepancies(accountId);
  const items = [...report.unindexed, ...report.modified];
  let failedCount = 0;

  await runBoundedConcurrency(items, DRIVE_BATCH_CONCURRENCY, async (item) => {
    try {
      await ejectFileToDriveRoot(accountId, item.driveFileId);
    } catch (err) {
      failedCount++;
      console.warn(`Failed to eject ${item.driveFileId} (${accountId}):`, err);
    }
  });

  return { ejectedCount: items.length - failedCount, failedCount };
}

export interface SkippedAcceptConflict {
  driveFileId: string;
  virtualPath: string;
  reason: string;
}

export interface PromotedConflictTarget {
  driveFileId: string;
  fileId: string;
  virtualPath: string;
}

export interface AcceptAllExternalFilesResult {
  acceptedCount: number;
  skippedConflicts: SkippedAcceptConflict[];
  promotedTargets: PromotedConflictTarget[];
}

export async function acceptAllExternalFiles(
  accountId: string,
  preScannedItems?: PreScannedBatchItem[],
  conflictTargetDriveFileIds?: string[]
): Promise<AcceptAllExternalFilesResult> {
  let items: Array<{
    driveFileId: string;
    virtualPath: string;
    sizeBytes: number;
    mimeType: string;
    hash: string | null;
  }>;

  if (preScannedItems && preScannedItems.length > 0) {
    items = preScannedItems.map((item) => ({
      driveFileId: item.driveFileId,
      virtualPath: item.virtualPath,
      sizeBytes: item.sizeBytes,
      mimeType: item.mimeType || 'application/octet-stream',
      hash: item.hash ?? null,
    }));
  } else {
    const cached = getCachedDiscrepancyReport(accountId);
    const report = cached ?? (await scanAccountDiscrepancies(accountId));
    items = [...report.unindexed, ...report.modified];
  }

  if (items.length === 0) {
    return { acceptedCount: 0, skippedConflicts: [], promotedTargets: [] };
  }

  for (const item of items) {
    if (item.sizeBytes > MAX_SINGLE_FILE_BYTES) {
      throw new FileExceedsCeilingError(item.sizeBytes);
    }
  }

  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  const poolId = account?.poolId ?? 1;

  const promotionTargetIds = getCachedUnindexedConflictTargetDriveIds(accountId);
  if (conflictTargetDriveFileIds) {
    for (const driveId of conflictTargetDriveFileIds) {
      if (driveId) {
        promotionTargetIds.add(driveId);
      }
    }
  }

  const stamps: AppPropertyStamp[] = [];
  const skippedConflicts: SkippedAcceptConflict[] = [];
  const promotedTargets: PromotedConflictTarget[] = [];
  const ensuredFolders = new Set<string>();

  const applyAccept = sqlite.transaction(() => {
    stamps.length = 0;
    skippedConflicts.length = 0;
    promotedTargets.length = 0;
    ensuredFolders.clear();
    const trashSuffix = `.trashed-${Date.now()}`;
    for (const item of items) {
      const virtualPath = normalizeVirtualPath(item.virtualPath);
      if (isMutationLocked(accountId, item.driveFileId)) {
        skippedConflicts.push({
          driveFileId: item.driveFileId,
          virtualPath,
          reason: 'This file is already being resolved. Retry after it finishes.',
        });
        continue;
      }
      try {
        const fileId = upsertIndexedFileInCurrentTx({
          poolId,
          accountId,
          driveFileId: item.driveFileId,
          virtualPath,
          sizeBytes: item.sizeBytes,
          mimeType: item.mimeType,
          hash: item.hash,
          trashSuffix,
          ensuredFolders,
          markPendingDriveSync: true,
        });

        stamps.push({ driveFileId: item.driveFileId, fileId });
        if (promotionTargetIds.has(item.driveFileId)) {
          promotedTargets.push({ driveFileId: item.driveFileId, fileId, virtualPath });
        }
      } catch (err) {
        if (err instanceof ItemConflictError) {
          skippedConflicts.push({
            driveFileId: item.driveFileId,
            virtualPath,
            reason: err.message,
          });
          continue;
        }
        throw err;
      }
    }
  });

  applyAccept();
  for (const stamp of stamps) {
    pendingAppPropertyDriveIds.add(stamp.driveFileId);
  }

  if (skippedConflicts.length > 0) {
    invalidateDiscrepancyCache(accountId);
  } else {
    const cachedReport = getCachedDiscrepancyReport(accountId);
    if (cachedReport) {
      for (const target of promotedTargets) {
        promoteCachedConflictTarget(accountId, target);
      }
      const acceptedSet = new Set(stamps.map((stamp) => stamp.driveFileId));
      cachedReport.unindexed = cachedReport.unindexed.filter((item) => !acceptedSet.has(item.driveFileId));
      cachedReport.modified = cachedReport.modified.filter((item) => !acceptedSet.has(item.driveFileId));
      cachedReport.conflicts = cachedReport.conflicts.filter((item) => !acceptedSet.has(item.driveFileId));
      cachedReport.overCeiling = cachedReport.overCeiling.filter((item) => !acceptedSet.has(item.driveFileId));
      cachedReport.missingRemote = cachedReport.missingRemote.filter((item) => !acceptedSet.has(item.driveFileId));
    }
    bumpScanGeneration(accountId);
  }

  if (stamps.length > 0) {
    void stampAcceptedAppProperties(accountId, stamps);
    void refreshAccountLiveQuota(accountId).catch(() => {});
  }

  return { acceptedCount: stamps.length, skippedConflicts, promotedTargets };
}

export async function ejectFileToDriveRoot(accountId: string, driveFileId: string): Promise<void> {
  return performEjectFileToDriveRoot(accountId, driveFileId);
}

export async function removeMissingFile(accountId: string, driveFileId: string): Promise<void> {
  await db.delete(files).where(and(eq(files.driveFileId, driveFileId), eq(files.accountId, accountId)));
  clearPendingDriveSync(accountId, driveFileId);
  removeDriveIdFromCachedReport(accountId, driveFileId);
  bumpScanGeneration(accountId);

  try {
    const drive = getDriveClient(accountId);
    void withDriveRetry(() =>
      drive.files.update({
        fileId: driveFileId,
        requestBody: {
          appProperties: getClearedAppPropertiesRequest(),
        },
        supportsAllDrives: false,
      })
    ).catch(() => {
    });
  } catch {
  }
}
