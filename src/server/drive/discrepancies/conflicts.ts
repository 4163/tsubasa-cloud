import type { ExpectedConflictTarget } from '../../../shared/discrepancyConflict.js';
import { claimInlineOutboxEntries, getPendingOutboxDriveIds } from '../outbox/queue.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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
import { allocateUniqueVirtualPath } from '../operations/db.js';
import {
  bumpScanGeneration,
  collectCachedDiscrepancyPaths,
  findCachedDiscrepancyItem,
  findCachedSiblingAtPath,
  getCachedDiscrepancyReport,
  hasOtherCachedConflictAtPath,
  invalidateDiscrepancyCache,
  removeDriveIdFromCachedReport,
} from './cache.js';
import {
  clearPendingDriveSync,
  upsertIndexedFileInCurrentTx,
  performEjectFileToDriveRoot,
  DRIVE_BATCH_CONCURRENCY,
} from './indexing.js';
import { scanAccountDiscrepancies } from './scan.js';
import { applyCommittedPatch, captureCommitSnapshot, persistCommittedPatch, type CommitRollbackSnapshot } from './provisional.js';

export type ConflictResolutionAction = 'keep_both' | 'deduplicate' | 'replace_existing' | 'eject';

export interface PreScannedBatchItem {
  driveFileId: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType?: string;
  hash?: string | null;
}

function assertNoQueuedConflictWrite(accountId: string, driveFileId: string, queuedDriveIds = getPendingOutboxDriveIds(accountId)): void {
  if (queuedDriveIds.has(driveFileId)) {
    throw new ItemConflictError('This file has pending Drive changes. Retry after they finish.');
  }
}

function buildOccupiedPathsForKeepBoth(
  poolId: number,
  accountId: string,
  excludeDriveFileId?: string
): Set<string> {
  const activeRows = sqlite
    .prepare('SELECT virtual_path FROM files WHERE pool_id = ? AND is_trashed = 0')
    .all(poolId) as Array<{ virtual_path: string }>;
  const occupiedPaths = new Set(activeRows.map((r) => r.virtual_path));
  for (const cachedPath of collectCachedDiscrepancyPaths(accountId, excludeDriveFileId)) {
    occupiedPaths.add(cachedPath);
  }
  return occupiedPaths;
}

function reserveAvailableCopyPath(targetDir: string, baseName: string, occupiedPaths: Set<string>): string {
  const candidatePath = allocateUniqueVirtualPath({
    targetDir,
    baseName,
    kind: 'file',
    style: 'copy',
    startCounter: 1,
    skipBase: true,
    isTaken: (pathCandidate) => occupiedPaths.has(pathCandidate),
  });
  occupiedPaths.add(candidatePath);
  return candidatePath;
}

export async function resolvePathConflict(
  accountId: string,
  driveFileId: string,
  resolution: ConflictResolutionAction,
  targetVirtualPath?: string,
  replacedDriveFileId?: string,
  expectedTarget?: ExpectedConflictTarget
): Promise<{
  resolution: ConflictResolutionAction;
  accountId: string;
  driveFileId: string;
  virtualPath?: string;
  file?: FileRecord;
  replacedDriveFileId?: string;
}> {
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!account) {
    throw new Error(`Account ${accountId} not registered`);
  }
  const poolId = account.poolId ?? 1;

  if (resolution === 'eject') {
    await performEjectFileToDriveRoot(accountId, driveFileId);
    return { resolution: 'eject', accountId, driveFileId };
  }

  if (resolution === 'deduplicate') {
    const drive = getDriveClient(accountId);
    await withDriveRetry(() =>
      drive.files.update({
        fileId: driveFileId,
        requestBody: {
          trashed: true,
          appProperties: getClearedAppPropertiesRequest(),
        },
        supportsAllDrives: false,
      })
    );
    await db.delete(files).where(and(eq(files.driveFileId, driveFileId), eq(files.accountId, accountId)));
    clearPendingDriveSync(accountId, driveFileId);
    await refreshAccountLiveQuota(accountId).catch(() => {});
    removeDriveIdFromCachedReport(accountId, driveFileId);
    bumpScanGeneration(accountId);
    return { resolution: 'deduplicate', accountId, driveFileId };
  }

  let validatedTarget = expectedTarget;
  if (resolution === 'replace_existing' && !validatedTarget && targetVirtualPath) {
    const initial = sqlite.prepare(
      'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
    ).get(poolId, normalizeVirtualPath(targetVirtualPath)) as { id: string; account_id: string; drive_file_id: string } | undefined;
    if (initial && initial.drive_file_id !== driveFileId) {
      validatedTarget = { source: 'indexed', fileId: initial.id, accountId: initial.account_id, driveFileId: initial.drive_file_id };
    }
  }
  const drive = getDriveClient(accountId);
  const fileRes = await withDriveRetry(() =>
    drive.files.get({
      fileId: driveFileId,
      fields: 'id, name, size, mimeType, md5Checksum, sha256Checksum, parents, appProperties',
      supportsAllDrives: false,
    })
  );

  const remote = fileRes.data;
  if (!remote.id || !remote.name) {
    throw new Error(`File ${driveFileId} not found in Google Drive`);
  }
  const remoteId = remote.id;

  let rawPath = targetVirtualPath;
  if (!rawPath) {
    if (account.rootFolderId && remote.parents?.length) {
      const parentCache = new Map<string, string | null>();
      const parentResult = await resolveRemoteParentPath(
        drive,
        account.rootFolderId,
        remote.parents[0],
        parentCache
      );
      const parentFolderPath = parentResult.isInsidePool ? parentResult.path : '/';
      rawPath = parentFolderPath === '/' ? `/${remote.name}` : `${parentFolderPath}/${remote.name}`;
    } else {
      rawPath = `/${remote.name}`;
    }
  }

  const baseVirtualPath = normalizeVirtualPath(rawPath);
  const sizeBytes = Number(remote.size || 0);
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    throw new FileExceedsCeilingError(sizeBytes);
  }
  const checksum = remote.appProperties?.tsubasa_checksum || remote.md5Checksum || remote.sha256Checksum || null;
  const mimeType = remote.mimeType || 'application/octet-stream';

  const resolveNonCollidingFileId = (): string => {
    const candidateId = remote.appProperties?.tsubasa_virtual_id;
    if (!candidateId) return randomUUID();
    const idCollision = sqlite
      .prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1')
      .get(candidateId) as { id: string; drive_file_id: string; account_id: string } | undefined;
    if (!idCollision || (idCollision.drive_file_id === remoteId && idCollision.account_id === accountId)) {
      return candidateId;
    }
    return randomUUID();
  };

  if (resolution === 'keep_both') {
    const parentDir = path.posix.dirname(baseVirtualPath);
    const baseName = path.posix.basename(baseVirtualPath);
    let newVirtualPath = '';
    let newFileName = '';
    let fileId = '';
    let snapshot: CommitRollbackSnapshot | null = null;

    try {
      sqlite
        .transaction(() => {
          assertNoQueuedConflictWrite(accountId, remoteId);
          const occupiedPaths = buildOccupiedPathsForKeepBoth(poolId, accountId, remoteId);
          newVirtualPath = reserveAvailableCopyPath(parentDir, baseName, occupiedPaths);
          newFileName = path.posix.basename(newVirtualPath);
          fileId = resolveNonCollidingFileId();
          snapshot = captureCommitSnapshot(poolId, accountId, remoteId, newVirtualPath, null);
          upsertIndexedFileInCurrentTx({
            poolId,
            accountId,
            driveFileId: remoteId,
            virtualPath: newVirtualPath,
            fileName: newFileName,
            sizeBytes,
            mimeType,
            hash: checksum,
            resolvedFileId: fileId,
          });
          persistCommittedPatch(snapshot, poolId, {
            fileId, driveFileId: remoteId, newName: newFileName, newVirtualPath, checksum,
          });
        })
        .immediate();
    } catch (err) {
      if (err instanceof ItemConflictError) {
        invalidateDiscrepancyCache(accountId);
      }
      throw err;
    }

    if (snapshot) await applyCommittedPatch(snapshot);

    removeDriveIdFromCachedReport(accountId, driveFileId);
    bumpScanGeneration(accountId);
    const inserted = await db.query.files.findFirst({ where: eq(files.id, fileId) });
    return {
      resolution: 'keep_both',
      accountId,
      driveFileId,
      virtualPath: newVirtualPath,
      file: inserted,
    };
  }

  const existingActive = sqlite.prepare(
    'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
  ).get(poolId, baseVirtualPath) as { id: string; account_id: string; drive_file_id: string } | undefined;
  const targetChanged: () => never = () => {
    invalidateDiscrepancyCache(accountId);
    throw new ItemConflictError(`The conflict target at "${baseVirtualPath}" changed. Scan again before replacing it.`);
  };
  if (validatedTarget?.driveFileId === remoteId && validatedTarget.accountId === accountId) targetChanged();
  if (validatedTarget?.source === 'indexed' && (
    !existingActive || existingActive.id !== validatedTarget.fileId ||
    existingActive.account_id !== validatedTarget.accountId || existingActive.drive_file_id !== validatedTarget.driveFileId
  )) targetChanged();
  if (validatedTarget?.source === 'unindexed' && existingActive) targetChanged();
  let replacedTarget: {
    id: string; accountId: string; driveFileId: string; virtualPath: string;
    expectedName?: string; expectedParents?: string[];
  } | null = null;
  if (existingActive && (existingActive.drive_file_id !== remoteId || existingActive.account_id !== accountId)) {
    if (replacedDriveFileId && replacedDriveFileId !== existingActive.drive_file_id) targetChanged();
    replacedTarget = {
      id: existingActive.id, accountId: existingActive.account_id,
      driveFileId: existingActive.drive_file_id, virtualPath: baseVirtualPath,
    };
  } else if (!existingActive) {
    let candidateSiblingDriveId = validatedTarget?.driveFileId ?? replacedDriveFileId ??
      findCachedSiblingAtPath(accountId, baseVirtualPath, remoteId)?.driveFileId;
    if (!candidateSiblingDriveId && !getCachedDiscrepancyReport(accountId)) {
      await scanAccountDiscrepancies(accountId, true);
      candidateSiblingDriveId = findCachedSiblingAtPath(accountId, baseVirtualPath, remoteId)?.driveFileId;
    }
    if (candidateSiblingDriveId && candidateSiblingDriveId !== remoteId) {
      if (validatedTarget && validatedTarget.accountId !== accountId) targetChanged();
      const indexedSibling = sqlite.prepare('SELECT id FROM files WHERE drive_file_id = ? AND account_id = ? LIMIT 1')
        .get(candidateSiblingDriveId, accountId);
      if (indexedSibling) targetChanged();
      let sibling;
      try {
        sibling = (await withDriveRetry(() => drive.files.get({
          fileId: candidateSiblingDriveId, fields: 'id, name, parents, trashed', supportsAllDrives: false,
        }))).data;
      } catch {
        targetChanged();
      }
      if (!sibling || sibling.id !== candidateSiblingDriveId || !sibling.name || sibling.trashed) targetChanged();
      if (!account.rootFolderId || !sibling.parents?.length) targetChanged();
      let siblingPath = `/${sibling.name}`;
      if (account.rootFolderId && sibling.parents?.[0]) {
        const parent = await resolveRemoteParentPath(drive, account.rootFolderId, sibling.parents[0], new Map());
        if (!parent.isInsidePool) targetChanged();
        siblingPath = parent.path === '/' ? `/${sibling.name}` : `${parent.path}/${sibling.name}`;
      }
      if (normalizeVirtualPath(siblingPath) !== baseVirtualPath) targetChanged();
      replacedTarget = {
        id: '', accountId, driveFileId: candidateSiblingDriveId, virtualPath: baseVirtualPath,
        expectedName: sibling.name, expectedParents: sibling.parents ?? [],
      };
    } else if (validatedTarget) targetChanged();
  }

  const hadSiblingConflicts = hasOtherCachedConflictAtPath(accountId, baseVirtualPath, remoteId);
  const fileName = path.posix.basename(baseVirtualPath);
  let fileId = '';
  let snapshot: CommitRollbackSnapshot | null = null;

  try {
    sqlite
      .transaction(() => {
        const currentActive = sqlite
          .prepare(
            'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
          )
          .get(poolId, baseVirtualPath) as { id: string; account_id: string; drive_file_id: string } | undefined;

        if (replacedTarget?.id) {
          if (!currentActive || currentActive.id !== replacedTarget.id ||
            currentActive.drive_file_id !== replacedTarget.driveFileId || currentActive.account_id !== replacedTarget.accountId) {
            targetChanged();
          }
        } else if (currentActive && (currentActive.drive_file_id !== remoteId || currentActive.account_id !== accountId)) {
          targetChanged();
        }
        if (replacedTarget && !replacedTarget.id && sqlite.prepare(
          'SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1'
        ).get(replacedTarget.accountId, replacedTarget.driveFileId)) targetChanged();
        if (replacedTarget) assertNoQueuedConflictWrite(replacedTarget.accountId, replacedTarget.driveFileId);

        assertNoQueuedConflictWrite(accountId, remoteId);
        fileId = resolveNonCollidingFileId();
        snapshot = captureCommitSnapshot(poolId, accountId, remoteId, baseVirtualPath, replacedTarget?.id || null);
        upsertIndexedFileInCurrentTx({
          poolId,
          accountId,
          driveFileId: remoteId,
          virtualPath: baseVirtualPath,
          fileName,
          sizeBytes,
          mimeType,
          hash: checksum,
          resolvedFileId: fileId,
          replacedActiveFile: replacedTarget,
        });
        persistCommittedPatch(snapshot, poolId, {
          fileId, driveFileId: remoteId, newName: fileName, newVirtualPath: baseVirtualPath, checksum,
          ...(replacedTarget ? { conditionalTrash: { ...replacedTarget, fileId: replacedTarget.id || replacedTarget.driveFileId, poolId } } : {}),
        });
      })
      .immediate();
  } catch (err) {
    if (err instanceof ItemConflictError) {
      invalidateDiscrepancyCache(accountId);
    }
    throw err;
  }

  if (snapshot) await applyCommittedPatch(snapshot);
  const targetToTrash = replacedTarget as { id: string; accountId: string; driveFileId: string; virtualPath: string } | null;

  removeDriveIdFromCachedReport(accountId, driveFileId);
  if (targetToTrash && targetToTrash.accountId === accountId) {
    removeDriveIdFromCachedReport(accountId, targetToTrash.driveFileId);
  }
  if (hadSiblingConflicts) {
    invalidateDiscrepancyCache(accountId);
  } else {
    bumpScanGeneration(accountId);
  }
  const inserted = await db.query.files.findFirst({ where: eq(files.id, fileId) });
  return {
    resolution: 'replace_existing',
    accountId,
    driveFileId,
    virtualPath: baseVirtualPath,
    file: inserted,
    ...(targetToTrash ? { replacedDriveFileId: targetToTrash.driveFileId } : {}),
  };
}

export async function resolvePathConflictsBatch(
  accountId: string,
  items: Array<{ driveFileId: string; targetVirtualPath?: string }>,
  resolution: 'keep_both' | 'deduplicate'
): Promise<{
  resolvedCount: number;
  failedCount: number;
  results: Array<{
    driveFileId: string;
    success: boolean;
    virtualPath?: string;
    error?: string;
  }>;
}> {
  if (items.length === 0) {
    return { resolvedCount: 0, failedCount: 0, results: [] };
  }

  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!account) {
    throw new Error(`Account ${accountId} not registered`);
  }
  const poolId = account.poolId ?? 1;
  const drive = getDriveClient(accountId);

  const results: Array<{
    driveFileId: string;
    success: boolean;
    virtualPath?: string;
    error?: string;
  }> = new Array(items.length);

  if (resolution === 'keep_both') {
    interface ResolvedKeepBothMeta {
      index: number;
      driveFileId: string;
      baseVirtualPath: string;
      sizeBytes: number;
      mimeType: string;
      checksum: string | null;
      candidateId?: string;
    }

    const resolvedMetas: ResolvedKeepBothMeta[] = [];
    const needDriveFetch: Array<{ index: number; driveFileId: string; targetVirtualPath?: string }> = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const cached = findCachedDiscrepancyItem(accountId, item.driveFileId);
      const rawPath = item.targetVirtualPath || cached?.virtualPath;
      if (cached && rawPath) {
        if (cached.sizeBytes > MAX_SINGLE_FILE_BYTES) {
          results[i] = {
            driveFileId: item.driveFileId,
            success: false,
            error: new FileExceedsCeilingError(cached.sizeBytes).message,
          };
          continue;
        }
        resolvedMetas.push({
          index: i,
          driveFileId: item.driveFileId,
          baseVirtualPath: normalizeVirtualPath(rawPath),
          sizeBytes: cached.sizeBytes,
          mimeType: cached.mimeType,
          checksum: cached.hash,
        });
      } else {
        needDriveFetch.push({ index: i, driveFileId: item.driveFileId, targetVirtualPath: item.targetVirtualPath });
      }
    }

    if (needDriveFetch.length > 0) {
      const parentCache = new Map<string, string | null>();
      await runBoundedConcurrency(needDriveFetch, DRIVE_BATCH_CONCURRENCY, async (entry) => {
        try {
          const fileRes = await withDriveRetry(() =>
            drive.files.get({
              fileId: entry.driveFileId,
              fields: 'id, name, size, mimeType, md5Checksum, sha256Checksum, parents, appProperties',
              supportsAllDrives: false,
            })
          );
          const remote = fileRes.data;
          if (!remote.id || !remote.name) {
            throw new Error(`File ${entry.driveFileId} not found in Google Drive`);
          }

          let rawPath = entry.targetVirtualPath;
          if (!rawPath) {
            if (account.rootFolderId && remote.parents?.length) {
              const parentResult = await resolveRemoteParentPath(
                drive,
                account.rootFolderId,
                remote.parents[0],
                parentCache
              );
              const parentFolderPath = parentResult.isInsidePool ? parentResult.path : '/';
              rawPath = parentFolderPath === '/' ? `/${remote.name}` : `${parentFolderPath}/${remote.name}`;
            } else {
              rawPath = `/${remote.name}`;
            }
          }

          const remoteSizeBytes = Number(remote.size || 0);
          if (remoteSizeBytes > MAX_SINGLE_FILE_BYTES) {
            throw new FileExceedsCeilingError(remoteSizeBytes);
          }

          resolvedMetas.push({
            index: entry.index,
            driveFileId: remote.id,
            baseVirtualPath: normalizeVirtualPath(rawPath),
            sizeBytes: remoteSizeBytes,
            mimeType: remote.mimeType || 'application/octet-stream',
            checksum: remote.appProperties?.tsubasa_checksum || remote.md5Checksum || remote.sha256Checksum || null,
            candidateId: remote.appProperties?.tsubasa_virtual_id || undefined,
          });
        } catch (err) {
          results[entry.index] = {
            driveFileId: entry.driveFileId,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });
    }

    interface CommittedKeepBothItem {
      index: number;
      driveFileId: string;
      fileId: string;
      newVirtualPath: string;
      newFileName: string;
      sizeBytes: number;
      mimeType: string;
      checksum: string | null;
      snapshot: CommitRollbackSnapshot;
    }

    resolvedMetas.sort((a, b) => a.index - b.index);
    const committedItems: CommittedKeepBothItem[] = [];

    if (resolvedMetas.length > 0) {
      const selectIdCollisionStmt = sqlite.prepare(
        'SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1'
      );
      const ensuredFolders = new Set<string>();
      const trashSuffix = `.trashed-${Date.now()}`;

      sqlite
        .transaction(() => {
          const occupiedPaths = buildOccupiedPathsForKeepBoth(poolId, accountId);
          const queuedDriveIds = getPendingOutboxDriveIds(accountId);
          const reservedFileIds = new Set<string>();

          for (const meta of resolvedMetas) {
            const parentDir = path.posix.dirname(meta.baseVirtualPath);
            const baseName = path.posix.basename(meta.baseVirtualPath);
            const newVirtualPath = reserveAvailableCopyPath(parentDir, baseName, occupiedPaths);
            const newFileName = path.posix.basename(newVirtualPath);

            let fileId = meta.candidateId || randomUUID();
            if (meta.candidateId) {
              const collision = selectIdCollisionStmt.get(meta.candidateId) as
                | { id: string; drive_file_id: string; account_id: string }
                | undefined;
              if (
                reservedFileIds.has(meta.candidateId) ||
                (collision && (collision.drive_file_id !== meta.driveFileId || collision.account_id !== accountId))
              ) {
                fileId = randomUUID();
              }
            }
            reservedFileIds.add(fileId);

            const snapshot = captureCommitSnapshot(poolId, accountId, meta.driveFileId, newVirtualPath, null);
            try {
              assertNoQueuedConflictWrite(accountId, meta.driveFileId, queuedDriveIds);
              upsertIndexedFileInCurrentTx({
                poolId,
                accountId,
                driveFileId: meta.driveFileId,
                virtualPath: newVirtualPath,
                fileName: newFileName,
                sizeBytes: meta.sizeBytes,
                mimeType: meta.mimeType,
                hash: meta.checksum,
                resolvedFileId: fileId,
                trashSuffix,
                ensuredFolders,
              });
              persistCommittedPatch(snapshot, poolId, {
                fileId, driveFileId: meta.driveFileId, newName: newFileName, newVirtualPath, checksum: meta.checksum,
              });
              queuedDriveIds.add(meta.driveFileId);
              committedItems.push({
                index: meta.index,
                driveFileId: meta.driveFileId,
                fileId,
                newVirtualPath,
                newFileName,
                sizeBytes: meta.sizeBytes,
                mimeType: meta.mimeType,
                checksum: meta.checksum,
                snapshot,
              });
            } catch (err) {
              if (err instanceof ItemConflictError) {
                results[meta.index] = {
                  driveFileId: meta.driveFileId,
                  success: false,
                  error: err.message,
                };
                continue;
              }
              throw err;
            }
          }
        })
        .immediate();
    }

    claimInlineOutboxEntries(committedItems.map((item) => item.snapshot.outboxId));
    const finalizedItems: CommittedKeepBothItem[] = [];
    await runBoundedConcurrency(committedItems, DRIVE_BATCH_CONCURRENCY, async (item) => {
      try {
        await applyCommittedPatch(item.snapshot);
        finalizedItems.push(item);
        results[item.index] = {
          driveFileId: item.driveFileId,
          success: true,
          virtualPath: item.newVirtualPath,
        };
      } catch (err) {
        results[item.index] = {
          driveFileId: item.driveFileId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    for (const item of finalizedItems) {
      removeDriveIdFromCachedReport(accountId, item.driveFileId);
    }
    if (finalizedItems.length > 0) {
      bumpScanGeneration(accountId);
    }
  } else {
    const indexedItems = items.map((item, index) => ({ index, driveFileId: item.driveFileId }));
    const succeededDriveIds: string[] = [];

    await runBoundedConcurrency(indexedItems, DRIVE_BATCH_CONCURRENCY, async ({ index, driveFileId }) => {
      try {
        await withDriveRetry(() =>
          drive.files.update({
            fileId: driveFileId,
            requestBody: {
              trashed: true,
              appProperties: getClearedAppPropertiesRequest(),
            },
            supportsAllDrives: false,
          })
        );
        succeededDriveIds.push(driveFileId);
        results[index] = { driveFileId, success: true };
      } catch (err) {
        results[index] = {
          driveFileId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    if (succeededDriveIds.length > 0) {
      const deleteByDriveIdStmt = sqlite.prepare('DELETE FROM files WHERE drive_file_id = ? AND account_id = ?');
      sqlite.transaction(() => {
        for (const driveFileId of succeededDriveIds) {
          deleteByDriveIdStmt.run(driveFileId, accountId);
          clearPendingDriveSync(accountId, driveFileId);
        }
      })();

      for (const driveFileId of succeededDriveIds) {
        removeDriveIdFromCachedReport(accountId, driveFileId);
      }
      bumpScanGeneration(accountId);
      await refreshAccountLiveQuota(accountId).catch(() => {});
    }
  }

  let resolvedCount = 0;
  let failedCount = 0;
  for (const r of results) {
    if (r.success) resolvedCount++;
    else failedCount++;
  }

  return { resolvedCount, failedCount, results };
}
