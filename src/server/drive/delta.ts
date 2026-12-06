import { clearOrphanAppProperties } from './appProperties.js';
import {
  clearAccountSyncError,
  getDriveClient,
  markAccountSyncError,
  refreshAccountLiveQuota,
} from './client.js';
import { withDriveRetry } from './errors.js';
import { resolveRemoteParentPath } from './remoteTree.js';
import {
  runColdReconciliationLocked,
  runWithAccountSyncLock,
  extractFolderPaths,
  formatFolderId,
  insertFolderRecord,
  upsertFileRecord,
  deleteFileStmt,
  trashFileStmt,
} from './sync.js';
import {
  evictRemoteFolderByDriveId,
  getCachedVirtualPathByDriveId,
  getRemoteFolderCacheGeneration,
  setCachedRemoteFolder,
} from './mirror.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { MAX_SINGLE_FILE_BYTES } from '../storage/index.js';
import { invalidateDiscrepancyCache } from './discrepancyCache.js';
import { db, sqlite, bumpPoolRevision } from '../db/index.js';
import {
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
  getPendingOutboxSuppressedFolderPaths,
  isFolderPathSuppressed,
} from './outboxQueue.js';
import { accounts } from '../db/schema.js';
import { eq } from 'drizzle-orm';

export interface DeltaSyncReport {
  accountId: string;
  changesProcessed: number;
  filesUpdated: number;
  filesRemoved: number;
  newToken: string | null;
}

function normalizeFolderPath(rawPath: string): string {
  const normalized = normalizeVirtualPath(rawPath);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') || '/' : normalized;
}

function evictSuppressedCachedFolders(
  rootFolderId: string,
  folderPathCache: Map<string, string | null>,
  suppressedFolders: Set<string>
): void {
  if (suppressedFolders.size === 0) {
    return;
  }
  for (const [folderId, folderPath] of folderPathCache.entries()) {
    if (folderPath && isFolderPathSuppressed(folderPath, suppressedFolders)) {
      evictRemoteFolderByDriveId(rootFolderId, folderId);
    }
  }
}

const inFlightIncrementalSyncs = new Map<string, Promise<DeltaSyncReport>>();

export function getInFlightIncrementalSyncAccountsSnapshot(): string[] {
  return Array.from(inFlightIncrementalSyncs.keys());
}

export function resetDeltaSyncStateForTests(): void {
  inFlightIncrementalSyncs.clear();
}

function isExpiredTokenError(err: unknown): boolean {
  const e = err as { status?: number; code?: number; response?: { status?: number } } | null;
  return e?.status === 410 || e?.code === 410 || e?.response?.status === 410;
}

async function fallbackToColdSync(accountId: string): Promise<DeltaSyncReport> {
  const coldReport = await runColdReconciliationLocked(accountId);
  invalidateDiscrepancyCache(accountId);
  const refreshed = await db.query.accounts.findFirst({
    where: eq(accounts.id, accountId),
  });

  return {
    accountId,
    changesProcessed: coldReport.filesIndexed,
    filesUpdated: coldReport.filesIndexed,
    filesRemoved: 0,
    newToken: refreshed?.lastSyncToken || null,
  };
}

export function runIncrementalSync(accountId: string): Promise<DeltaSyncReport> {
  const existing = inFlightIncrementalSyncs.get(accountId);
  if (existing) {
    return existing;
  }

  const promise = runWithAccountSyncLock(accountId, () => executeIncrementalSync(accountId)).finally(() => {
    if (inFlightIncrementalSyncs.get(accountId) === promise) {
      inFlightIncrementalSyncs.delete(accountId);
    }
  });
  inFlightIncrementalSyncs.set(accountId, promise);
  return promise;
}

async function executeIncrementalSync(accountId: string): Promise<DeltaSyncReport> {
  const accountRecord = await db.query.accounts.findFirst({
    where: eq(accounts.id, accountId),
  });

  if (!accountRecord) {
    throw new Error(`Account ${accountId} not found in database`);
  }

  if (!accountRecord.lastSyncToken) {
    return fallbackToColdSync(accountId);
  }

  const drive = getDriveClient(accountId);
  await db.update(accounts).set({ syncState: 'syncing' }).where(eq(accounts.id, accountId));

  let report: DeltaSyncReport;

  try {
    const rootFolderId = accountRecord.rootFolderId;
    if (!rootFolderId) {
      throw new Error(`Account ${accountId} does not have a registered root folder`);
    }

    const poolId = accountRecord.poolId ?? 1;
    const folderPathCache = new Map<string, string | null>([[rootFolderId, '/']]);
    const orphanDriveIds: string[] = [];

    let pageToken: string | undefined = accountRecord.lastSyncToken;
    let newStartToken: string | null = null;
    let changesCount = 0;
    let updatedCount = 0;
    let removedCount = 0;

    let suppressedFoldersBefore = getPendingOutboxSuppressedFolderPaths(poolId, accountId);
    let pendingOutboxDeleteIdsBefore = getPendingOutboxDeleteDriveIds(accountId);
    let pendingOutboxDriveIdsBefore = getPendingOutboxDriveIds(accountId);
    let cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);
    const selectFolderExistsStmt = sqlite.prepare('SELECT 1 FROM folders WHERE id = ? LIMIT 1');

    while (pageToken) {
      const res: any = await withDriveRetry(() =>
        drive.changes.list({
          pageToken,
          pageSize: 1000,
          fields: 'nextPageToken, newStartPageToken, changes(fileId, removed, file(id, name, size, mimeType, trashed, parents, appProperties, md5Checksum, sha256Checksum))',
          spaces: 'drive',
          supportsAllDrives: false,
          includeItemsFromAllDrives: false,
        })
      );

      const batch = res.data.changes || [];
      changesCount += batch.length;

      const pendingOutboxDeleteIds = new Set<string>([
        ...pendingOutboxDeleteIdsBefore,
        ...getPendingOutboxDeleteDriveIds(accountId),
      ]);
      const pendingOutboxDriveIds = new Set<string>([
        ...pendingOutboxDriveIdsBefore,
        ...getPendingOutboxDriveIds(accountId),
      ]);
      const suppressedFolders = new Set<string>([
        ...suppressedFoldersBefore,
        ...getPendingOutboxSuppressedFolderPaths(poolId, accountId),
      ]);
      const batchFolderPaths = new Set<string>();
      const batchOperations: Array<() => void> = [];

      for (const change of batch) {
        if (!change.fileId) continue;
        if (pendingOutboxDeleteIds.has(change.fileId) || pendingOutboxDriveIds.has(change.fileId)) {
          continue;
        }

        if (change.removed) {
          folderPathCache.delete(change.fileId);
          evictRemoteFolderByDriveId(rootFolderId, change.fileId);
          batchOperations.push(() => {
            deleteFileStmt.run(change.fileId, accountId);
          });
          removedCount++;
          continue;
        }

        const file = change.file;
        if (!file) continue;

        if (file.mimeType === 'application/vnd.google-apps.folder') {
          // Defer unmanaged Drive folders until the user accepts external files inside them.
          const isManagedFolder = file.appProperties?.tsubasa_managed === 'true';
          if (!isManagedFolder) {
            folderPathCache.delete(change.fileId);
            evictRemoteFolderByDriveId(rootFolderId, change.fileId);
            continue;
          }

          let folderInsidePool = false;
          if (!file.trashed && file.parents && file.parents.length > 0) {
            for (const parentId of file.parents) {
              const parentRes = await resolveRemoteParentPath(
                drive,
                rootFolderId,
                parentId,
                folderPathCache,
                { cacheGeneration: cacheGenerationBefore }
              );
              if (parentRes.isInsidePool) {
                const folderPath = normalizeFolderPath(
                  parentRes.path === '/' ? `/${file.name}` : `${parentRes.path}/${file.name}`
                );
                if (isFolderPathSuppressed(folderPath, suppressedFolders)) {
                  folderPathCache.delete(change.fileId);
                  evictRemoteFolderByDriveId(rootFolderId, change.fileId);
                  evictSuppressedCachedFolders(rootFolderId, folderPathCache, suppressedFolders);
                  folderInsidePool = true;
                  break;
                }
                const ancestorPaths = extractFolderPaths(folderPath);
                for (let i = ancestorPaths.length - 1; i >= 0; i--) {
                  const ancestor = ancestorPaths[i];
                  if (!isFolderPathSuppressed(ancestor, suppressedFolders)) {
                    batchFolderPaths.add(ancestor);
                  }
                }
                batchFolderPaths.add(folderPath);
                folderPathCache.set(change.fileId, folderPath);
                const cachedFolderPath = getCachedVirtualPathByDriveId(rootFolderId, change.fileId);
                if (cachedFolderPath && cachedFolderPath !== folderPath) {
                  const cacheFresh = getRemoteFolderCacheGeneration(rootFolderId) === cacheGenerationBefore;
                  evictRemoteFolderByDriveId(rootFolderId, change.fileId);
                  if (cacheFresh) {
                    setCachedRemoteFolder(rootFolderId, folderPath, change.fileId);
                    cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);
                  }
                }
                folderInsidePool = true;
                break;
              }
            }
          }
          if (!folderInsidePool) {
            folderPathCache.delete(change.fileId);
            evictRemoteFolderByDriveId(rootFolderId, change.fileId);
          }
          continue;
        }

        if (file.trashed) {
          const driveFileId = change.fileId;
          batchOperations.push(() => {
            const info = trashFileStmt.run(driveFileId, accountId);
            if (info.changes > 0) {
              updatedCount++;
            }
          });
          continue;
        }

        let isInsidePool = false;
        let parentFolderPath = '/';

        if (file.parents && file.parents.length > 0) {
          for (const parentId of file.parents) {
            const res = await resolveRemoteParentPath(
              drive,
              rootFolderId,
              parentId,
              folderPathCache,
              { cacheGeneration: cacheGenerationBefore }
            );
            if (res.isInsidePool) {
              if (isFolderPathSuppressed(res.path, suppressedFolders)) {
                evictRemoteFolderByDriveId(rootFolderId, parentId);
                evictSuppressedCachedFolders(rootFolderId, folderPathCache, suppressedFolders);
              }
              isInsidePool = true;
              parentFolderPath = res.path;
              break;
            }
          }
        }

        if (!isInsidePool) {
          batchOperations.push(() => {
            deleteFileStmt.run(change.fileId, accountId);
          });
          removedCount++;

          if (file.appProperties?.tsubasa_managed === 'true') {
            orphanDriveIds.push(change.fileId);
          }
          continue;
        }

        if (file.appProperties?.tsubasa_managed === 'true') {
          const sizeBytes = Number(file.size || 0);
          if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
            continue;
          }

          const computedPath =
            parentFolderPath === '/' ? `/${file.name}` : `${parentFolderPath}/${file.name}`;
          const virtualPath = normalizeVirtualPath(computedPath);
          const fileId = file.appProperties.tsubasa_virtual_id || file.id || change.fileId;
          const hash =
            file.appProperties.tsubasa_checksum || file.md5Checksum || file.sha256Checksum || null;

          const fileParentFolders = extractFolderPaths(virtualPath);
          const immediateParent = fileParentFolders[0];
          const driveFileId = file.id || change.fileId;

          for (let i = fileParentFolders.length - 1; i >= 0; i--) {
            const folder = fileParentFolders[i];
            if (!isFolderPathSuppressed(folder, suppressedFolders)) {
              batchFolderPaths.add(folder);
            }
          }

          batchOperations.push(() => {
            if (
              pendingOutboxDeleteIds.has(driveFileId) ||
              pendingOutboxDriveIds.has(driveFileId)
            ) {
              return;
            }
            if (
              immediateParent &&
              isFolderPathSuppressed(immediateParent, suppressedFolders) &&
              !selectFolderExistsStmt.get(formatFolderId(poolId, immediateParent))
            ) {
              return;
            }
            const status = upsertFileRecord({
              id: fileId,
              virtualPath,
              name: file.name || 'unnamed',
              sizeBytes,
              mimeType: file.mimeType || 'application/octet-stream',
              hash,
              accountId,
              driveFileId,
              isTrashed: false,
              poolId,
            });
            if (status === 'indexed') {
              updatedCount++;
            }
          });
        }
      }

      const suppressedFoldersAtCommit = getPendingOutboxSuppressedFolderPaths(poolId, accountId);
      for (const prefix of suppressedFoldersAtCommit) {
        suppressedFolders.add(prefix);
      }
      const pendingOutboxDeleteIdsAtCommit = getPendingOutboxDeleteDriveIds(accountId);
      for (const id of pendingOutboxDeleteIdsAtCommit) {
        pendingOutboxDeleteIds.add(id);
      }
      const pendingOutboxDriveIdsAtCommit = getPendingOutboxDriveIds(accountId);
      for (const id of pendingOutboxDriveIdsAtCommit) {
        pendingOutboxDriveIds.add(id);
      }

      evictSuppressedCachedFolders(rootFolderId, folderPathCache, suppressedFolders);

      sqlite.transaction(() => {
        for (const folder of batchFolderPaths) {
          if (isFolderPathSuppressed(folder, suppressedFolders)) {
            continue;
          }
          insertFolderRecord(folder, poolId);
        }
        for (const op of batchOperations) {
          op();
        }
      })();

      suppressedFoldersBefore = suppressedFoldersAtCommit;
      pendingOutboxDeleteIdsBefore = pendingOutboxDeleteIdsAtCommit;
      pendingOutboxDriveIdsBefore = pendingOutboxDriveIdsAtCommit;
      cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);

      if (res.data.newStartPageToken) {
        newStartToken = res.data.newStartPageToken;
        break;
      }

      pageToken = res.data.nextPageToken || undefined;
    }

    await clearOrphanAppProperties(drive, orphanDriveIds);

    const finalToken = newStartToken || accountRecord.lastSyncToken;

    await db
      .update(accounts)
      .set({
        syncState: 'idle',
        lastSyncToken: finalToken,
        updatedAt: new Date(),
      })
      .where(eq(accounts.id, accountId));
    clearAccountSyncError(accountId);

    if (updatedCount > 0 || removedCount > 0) {
      invalidateDiscrepancyCache(accountId);
      bumpPoolRevision(poolId);
    }

    report = {
      accountId,
      changesProcessed: changesCount,
      filesUpdated: updatedCount,
      filesRemoved: removedCount,
      newToken: finalToken,
    };
  } catch (err) {
    if (isExpiredTokenError(err)) {
      await db
        .update(accounts)
        .set({ lastSyncToken: null })
        .where(eq(accounts.id, accountId));
      return fallbackToColdSync(accountId);
    }

    await markAccountSyncError(accountId, err);
    throw err;
  }

  // Refresh quota outside the error-marking try/catch so an about.get failure doesn't flip syncState to 'error'.
  await refreshAccountLiveQuota(accountId).catch((err) => {
    console.warn(`[delta-sync] Failed to refresh live quota for ${accountId}:`, err);
  });

  return report;
}
