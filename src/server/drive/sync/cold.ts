import type Database from 'better-sqlite3';
import type { drive_v3 } from 'googleapis';
import { eq, and } from 'drizzle-orm';
import { db, sqlite, bumpPoolRevision } from '../../db/index.js';
import { accounts, files } from '../../db/schema.js';
import { MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { clearOrphanAppProperties } from '../core/appProperties.js';
import {
  clearAccountSyncError,
  getDriveClient,
  markAccountSyncError,
  refreshAccountLiveQuota,
} from '../core/client.js';
import { resolveRemoteFolderTree } from '../core/remoteTree.js';
import { isDriveNotFoundError, runBoundedConcurrency, withDriveRetry } from '../core/errors.js';
import {
  deleteFileStmt,
  extractFolderPaths,
  formatFolderId,
  getDeletePendingDriveSyncStmt,
  getPendingAppPropertyDriveIdsSnapshot,
  getSelectFolderExistsStmt,
  insertFolderRecord,
  pendingAppPropertyDriveIds,
  upsertFileRecord,
  type DiscoveredFile,
} from '../core/localIndex.js';
import {
  getPendingDriveSyncDriveIds,
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
  getPendingOutboxSuppressedFolderPaths,
  isFolderPathSuppressed,
} from '../outbox/queue.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';

const COLD_SCAN_FOLDER_CHUNK_SIZE = 20;
const COLD_SCAN_CHUNK_CONCURRENCY = 5;

export interface ColdSyncReport {
  accountId: string;
  filesIndexed: number;
  foldersIndexed: number;
  bytesTotal: number;
  conflictsDetected: number;
}

type SqliteStatement = Database.Statement<unknown[], unknown>;

let _updateAccountSyncCompleteStmt: SqliteStatement | null = null;
function getUpdateAccountSyncCompleteStmt(): SqliteStatement {
  if (!_updateAccountSyncCompleteStmt) {
    _updateAccountSyncCompleteStmt = sqlite.prepare(`
      UPDATE accounts
      SET sync_state = 'idle', last_sync_token = ?, updated_at = unixepoch()
      WHERE id = ?
    `);
  }
  return _updateAccountSyncCompleteStmt;
}

const accountSyncChains = new Map<string, Promise<unknown>>();

export function runWithAccountSyncLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const previous = accountSyncChains.get(accountId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  accountSyncChains.set(accountId, tail);
  tail.finally(() => {
    if (accountSyncChains.get(accountId) === tail) {
      accountSyncChains.delete(accountId);
    }
  });
  return next;
}

const inFlightColdSyncs = new Map<string, Promise<ColdSyncReport>>();

export function getSyncDebugSnapshot(): {
  inFlightColdSyncAccounts: string[];
  activeSyncLockAccounts: string[];
  pendingAppPropertyDriveIds: string[];
} {
  return {
    inFlightColdSyncAccounts: Array.from(inFlightColdSyncs.keys()),
    activeSyncLockAccounts: Array.from(accountSyncChains.keys()),
    pendingAppPropertyDriveIds: getPendingAppPropertyDriveIdsSnapshot(),
  };
}

export function resetSyncStateForTests(): void {
  accountSyncChains.clear();
  inFlightColdSyncs.clear();
  _updateAccountSyncCompleteStmt = null;
}

async function isRemoteFolderInsidePool(
  drive: drive_v3.Drive,
  rootFolderId: string,
  folderId: string,
  memo: Map<string, boolean>,
  visiting: Set<string>
): Promise<boolean> {
  if (folderId === rootFolderId) {
    return true;
  }
  const cached = memo.get(folderId);
  if (cached !== undefined) {
    return cached;
  }
  if (visiting.has(folderId)) {
    return false;
  }

  visiting.add(folderId);
  try {
    const res = await withDriveRetry(() =>
      drive.files.get({
        fileId: folderId,
        fields: 'id, parents, trashed',
        supportsAllDrives: false,
      })
    );
    const folder = res.data;
    if (!folder.id || folder.trashed || !folder.parents?.length) {
      memo.set(folderId, false);
      return false;
    }

    for (const parentId of folder.parents) {
      if (await isRemoteFolderInsidePool(drive, rootFolderId, parentId, memo, visiting)) {
        memo.set(folderId, true);
        return true;
      }
    }

    memo.set(folderId, false);
    return false;
  } catch (err) {
    if (isDriveNotFoundError(err)) {
      memo.set(folderId, false);
      return false;
    }
    throw err;
  } finally {
    visiting.delete(folderId);
  }
}

export function runColdReconciliationLocked(accountId: string): Promise<ColdSyncReport> {
  const existing = inFlightColdSyncs.get(accountId);
  if (existing) {
    return existing;
  }

  const promise = executeColdReconciliation(accountId).finally(() => {
    if (inFlightColdSyncs.get(accountId) === promise) {
      inFlightColdSyncs.delete(accountId);
    }
  });
  inFlightColdSyncs.set(accountId, promise);
  return promise;
}

export function runColdReconciliation(accountId: string): Promise<ColdSyncReport> {
  const existing = inFlightColdSyncs.get(accountId);
  if (existing) {
    return existing;
  }

  return runWithAccountSyncLock(accountId, () => runColdReconciliationLocked(accountId));
}

async function executeColdReconciliation(accountId: string): Promise<ColdSyncReport> {
  const drive = getDriveClient(accountId);

  await db.update(accounts).set({ syncState: 'syncing' }).where(eq(accounts.id, accountId));

  try {
    const accountRecord = await db.query.accounts.findFirst({
      where: eq(accounts.id, accountId),
    });

    if (!accountRecord?.rootFolderId) {
      throw new Error(`Account ${accountId} does not have a registered root folder`);
    }

    // Capture the change token before crawling so edits made during the crawl are replayed on the next delta sync.
    const tokenRes = await withDriveRetry(() =>
      drive.changes.getStartPageToken({
        supportsAllDrives: false,
      })
    );
    const startToken = tokenRes.data.startPageToken || null;
    if (!startToken) {
      throw new Error(`Drive did not return a startPageToken for account ${accountId}`);
    }

    const poolId = accountRecord.poolId ?? 1;
    // Capture outbox, pending stamp, and local file state before Drive calls so ops and uploads
    // that complete mid-crawl are neither pruned nor stripped as false orphans.
    const suppressedFoldersBefore = getPendingOutboxSuppressedFolderPaths(poolId, accountId);
    const pendingOutboxDeleteIdsBefore = getPendingOutboxDeleteDriveIds(accountId);
    const pendingOutboxDriveIdsBefore = getPendingOutboxDriveIds(accountId);
    const pendingAppPropertyDriveIdsBefore = new Set<string>(pendingAppPropertyDriveIds);
    const pendingDbDriveIdsBefore = getPendingDriveSyncDriveIds(accountId);
    const localAccountFilesBefore = await db.query.files.findMany({
      where: and(eq(files.accountId, accountId), eq(files.poolId, poolId)),
    });

    const folderTree = await resolveRemoteFolderTree(drive, accountRecord.rootFolderId);
    const validFolderIds = folderTree.folderIds;
    const candidateOrphans: Array<{ id: string; parents: string[] }> = [];

    const folderIdList = Array.from(validFolderIds);
    const folderChunks: Array<{ chunk: string[]; index: number }> = [];
    for (let i = 0; i < folderIdList.length; i += COLD_SCAN_FOLDER_CHUNK_SIZE) {
      folderChunks.push({
        chunk: folderIdList.slice(i, i + COLD_SCAN_FOLDER_CHUNK_SIZE),
        index: folderChunks.length,
      });
    }

    const chunkResults: Array<DiscoveredFile[]> = Array.from(
      { length: folderChunks.length },
      () => []
    );

    const scanMirroredFolders = runBoundedConcurrency(
      folderChunks,
      COLD_SCAN_CHUNK_CONCURRENCY,
      async ({ chunk, index }) => {
        const parentQuery = chunk.map((id) => `'${id}' in parents`).join(' or ');
        const query = `(${parentQuery}) and mimeType != 'application/vnd.google-apps.folder'`;
        let pageToken: string | undefined = undefined;

        do {
          const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
            drive.files.list({
              q: query,
              fields:
                'nextPageToken, files(id, name, size, mimeType, md5Checksum, sha256Checksum, trashed, parents, appProperties)',
              pageSize: 1000,
              pageToken,
              spaces: 'drive',
              supportsAllDrives: false,
            })
          );

          for (const item of res.data.files || []) {
            if (!item.id || !item.name) continue;
            // Match delta sync: leave unstamped external files for the discrepancy scanner.
            if (item.appProperties?.tsubasa_managed !== 'true') {
              continue;
            }

            const sizeBytes = Number(item.size || 0);
            if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
              continue;
            }

            const parentFolderPath =
              item.parents?.map((p) => folderTree.folderPathById.get(p)).find(Boolean) || '/';
            const computedPath = parentFolderPath === '/' ? `/${item.name}` : `${parentFolderPath}/${item.name}`;
            const virtualPath = normalizeVirtualPath(computedPath);
            const fileId = item.appProperties?.tsubasa_virtual_id || item.id;
            const hash = item.appProperties?.tsubasa_checksum || item.md5Checksum || item.sha256Checksum || null;

            chunkResults[index].push({
              id: fileId,
              virtualPath,
              name: item.name,
              sizeBytes,
              mimeType: item.mimeType || 'application/octet-stream',
              hash,
              accountId,
              driveFileId: item.id,
              isTrashed: Boolean(item.trashed),
              poolId,
            });
          }

          pageToken = res.data.nextPageToken || undefined;
        } while (pageToken);
      }
    );

    const scanOrphanStampedFiles = (async () => {
      let pageToken: string | undefined = undefined;

      do {
        const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
          drive.files.list({
            q: "appProperties has { key='tsubasa_managed' and value='true' } and mimeType != 'application/vnd.google-apps.folder'",
            fields: 'nextPageToken, files(id, parents)',
            pageSize: 1000,
            pageToken,
            spaces: 'drive',
            supportsAllDrives: false,
          })
        );

        for (const item of res.data.files || []) {
          if (!item.id) continue;
          const parents = item.parents ?? [];
          const isInside = parents.some((p) => validFolderIds.has(p));
          if (!isInside) {
            candidateOrphans.push({ id: item.id, parents });
          }
        }

        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);
    })();

    await Promise.all([scanMirroredFolders, scanOrphanStampedFiles]);

    const discoveredDriveIds = new Set<string>();
    const discoveredFiles: DiscoveredFile[] = [];

    for (const entries of chunkResults) {
      for (const file of entries) {
        if (discoveredDriveIds.has(file.driveFileId)) {
          continue;
        }
        discoveredDriveIds.add(file.driveFileId);
        discoveredFiles.push(file);
      }
    }

    const pendingDbDriveIds = new Set<string>([
      ...pendingDbDriveIdsBefore,
      ...getPendingDriveSyncDriveIds(accountId),
    ]);
    const pendingAppPropertyIds = new Set<string>([
      ...pendingAppPropertyDriveIdsBefore,
      ...pendingAppPropertyDriveIds,
    ]);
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

    const orphanDriveIds: string[] = [];
    if (candidateOrphans.length > 0) {
      const folderInsidePoolMemo = new Map<string, boolean>();
      for (const folderId of validFolderIds) {
        folderInsidePoolMemo.set(folderId, true);
      }
      const seenCandidateIds = new Set<string>();
      for (const candidate of candidateOrphans) {
        if (seenCandidateIds.has(candidate.id)) continue;
        seenCandidateIds.add(candidate.id);

        if (
          discoveredDriveIds.has(candidate.id) ||
          pendingOutboxDriveIds.has(candidate.id) ||
          pendingOutboxDeleteIds.has(candidate.id) ||
          pendingAppPropertyIds.has(candidate.id) ||
          pendingDbDriveIds.has(candidate.id)
        ) {
          continue;
        }

        let isInsidePool = false;
        for (const parentId of candidate.parents) {
          if (
            await isRemoteFolderInsidePool(
              drive,
              accountRecord.rootFolderId,
              parentId,
              folderInsidePoolMemo,
              new Set()
            )
          ) {
            isInsidePool = true;
            break;
          }
        }
        if (!isInsidePool) {
          orphanDriveIds.push(candidate.id);
        }
      }
    }

    await clearOrphanAppProperties(drive, orphanDriveIds);

    let indexedCount = 0;
    let conflictsDetected = 0;
    let indexedActiveBytes = 0;
    const indexedFolderPaths = new Set<string>();

    const applySync = sqlite.transaction(() => {
      indexedCount = 0;
      conflictsDetected = 0;
      indexedActiveBytes = 0;
      indexedFolderPaths.clear();

      for (const lf of localAccountFilesBefore) {
        if (
          !discoveredDriveIds.has(lf.driveFileId) &&
          !pendingAppPropertyIds.has(lf.driveFileId) &&
          !pendingDbDriveIds.has(lf.driveFileId) &&
          !pendingOutboxDriveIds.has(lf.driveFileId)
        ) {
          deleteFileStmt.run(lf.driveFileId, accountId);
        }
      }

      for (const driveFileId of discoveredDriveIds) {
        if (pendingDbDriveIds.has(driveFileId)) {
          getDeletePendingDriveSyncStmt().run(accountId, driveFileId);
        }
      }

      // Only pre-insert Tsubasa-managed folders; unmanaged folders are created below only when a file inside them is indexed.
      for (const folder of folderTree.folders) {
        if (!folder.isManaged) {
          continue;
        }
        const normalizedFolderPath = normalizeVirtualPath(folder.virtualPath);
        if (
          normalizedFolderPath === '/' ||
          indexedFolderPaths.has(normalizedFolderPath) ||
          isFolderPathSuppressed(normalizedFolderPath, suppressedFolders)
        ) {
          continue;
        }
        const ancestorPaths = extractFolderPaths(normalizedFolderPath);
        for (let i = ancestorPaths.length - 1; i >= 0; i--) {
          const ancestorPath = ancestorPaths[i];
          if (
            indexedFolderPaths.has(ancestorPath) ||
            isFolderPathSuppressed(ancestorPath, suppressedFolders)
          ) {
            continue;
          }
          insertFolderRecord(ancestorPath, poolId);
          indexedFolderPaths.add(ancestorPath);
        }
        insertFolderRecord(normalizedFolderPath, poolId);
        indexedFolderPaths.add(normalizedFolderPath);
      }

      for (const f of discoveredFiles) {
        if (pendingOutboxDeleteIds.has(f.driveFileId) || pendingOutboxDriveIds.has(f.driveFileId)) {
          continue;
        }

        if (!f.isTrashed) {
          const parentFolders = extractFolderPaths(f.virtualPath);
          const immediateParent = parentFolders[0];
          if (
            immediateParent &&
            isFolderPathSuppressed(immediateParent, suppressedFolders) &&
            !getSelectFolderExistsStmt().get(formatFolderId(poolId, immediateParent))
          ) {
            continue;
          }
          for (let i = parentFolders.length - 1; i >= 0; i--) {
            const folderPath = parentFolders[i];
            if (
              indexedFolderPaths.has(folderPath) ||
              isFolderPathSuppressed(folderPath, suppressedFolders)
            ) {
              continue;
            }
            insertFolderRecord(folderPath, poolId);
            indexedFolderPaths.add(folderPath);
          }
        }

        const status = upsertFileRecord(f);
        if (status === 'conflict') {
          if (!f.isTrashed) {
            conflictsDetected++;
          }
        } else {
          indexedCount++;
          if (!f.isTrashed) {
            indexedActiveBytes += f.sizeBytes;
          }
        }
      }

      getUpdateAccountSyncCompleteStmt().run(startToken, accountId);
    });

    applySync();
    bumpPoolRevision(poolId);
    invalidateDiscrepancyCache(accountId);
    clearAccountSyncError(accountId);

    await refreshAccountLiveQuota(accountId).catch((err) => {
      console.warn(`[cold-sync] Failed to refresh live quota for ${accountId}:`, err);
    });

    return {
      accountId,
      filesIndexed: indexedCount,
      foldersIndexed: indexedFolderPaths.size,
      bytesTotal: indexedActiveBytes,
      conflictsDetected,
    };
  } catch (err) {
    await markAccountSyncError(accountId, err);
    throw err;
  }
}
