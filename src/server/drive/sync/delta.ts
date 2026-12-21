import type { drive_v3 } from 'googleapis';
import path from 'node:path';
import { clearOrphanAppProperties } from '../core/appProperties.js';
import {
  clearAccountSyncError,
  getDriveClient,
  markAccountSyncError,
  refreshAccountLiveQuota,
} from '../core/client.js';
import { runBoundedConcurrency, withDriveRetry } from '../core/errors.js';
import { reconcilePoolMetaFromRemote } from '../core/poolRegistry.js';
import { resolveRemoteParentPath } from '../core/remoteTree.js';
import {
  extractFolderPaths,
  formatFolderId,
  insertFolderRecord,
  upsertFileRecord,
  deleteFileStmt,
  trashFileStmt,
  type DiscoveredFile,
} from '../core/localIndex.js';
import { normalizeFolderPath } from '../core/pathHelpers.js';
import {
  runColdReconciliationLocked,
  runWithAccountSyncLock,
} from './cold.js';
import {
  evictRemoteFolderByDriveId,
  getRemoteFolderCacheGeneration,
  setCachedRemoteFolder,
} from '../core/mirror.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import { db, sqlite, bumpPoolRevision, buildDirectoryPrefixBounds } from '../../db/index.js';
import {
  getDriveFolderPath,
  listOtherDriveFolderIds,
  moveDriveFolderSubtree,
  removeDriveFolderSubtree,
  setDriveFolderPath,
} from '../../db/driveFolderPaths.js';
import {
  enqueuePoolMetaSyncForAccount,
  enqueuePoolMetaSyncForPool,
  isFolderPathSuppressed,
} from '../outbox/queue.js';
import { watchLocalWrites } from './localWrites.js';
import { accounts } from '../../db/schema.js';
import { eq } from 'drizzle-orm';

export interface DeltaSyncReport {
  accountId: string;
  changesProcessed: number;
  filesUpdated: number;
  filesRemoved: number;
  newToken: string | null;
}

function evictFolderPathCacheSubtree(
  folderPathCache: Map<string, string | null>,
  oldFolderPath: string
): void {
  const prefix = oldFolderPath === '/' ? '/' : `${oldFolderPath}/`;
  for (const [id, cachedPath] of folderPathCache.entries()) {
    if (cachedPath && (cachedPath === oldFolderPath || cachedPath.startsWith(prefix))) {
      folderPathCache.delete(id);
    }
  }
}

interface CrawledSubtreeFile {
  file: DiscoveredFile;
  relativePath: string;
}

interface CrawledRemoteSubtree {
  folderPathById: Map<string, string>;
  managedFolderPaths: string[];
  files: CrawledSubtreeFile[];
}

const SUBTREE_SCAN_CHUNK_SIZE = 20;
const SUBTREE_SCAN_CONCURRENCY = 5;

async function crawlRemoteFolderSubtree(
  drive: drive_v3.Drive,
  rootFolderId: string,
  accountId: string,
  poolId: number,
  folderDriveId: string,
  folderVirtualPath: string,
  cacheGeneration: number,
  skipFolderIds?: Set<string>
): Promise<CrawledRemoteSubtree> {
  const folderPathById = new Map<string, string>([[folderDriveId, folderVirtualPath]]);
  const relativePathById = new Map<string, string>([[folderDriveId, '']]);
  const folderIds = new Set<string>([folderDriveId]);
  const managedFolderPaths: string[] = [];

  let frontier: string[] = [folderDriveId];
  while (frontier.length > 0) {
    const chunks: string[][] = [];
    for (let i = 0; i < frontier.length; i += SUBTREE_SCAN_CHUNK_SIZE) {
      chunks.push(frontier.slice(i, i + SUBTREE_SCAN_CHUNK_SIZE));
    }
    const nextFrontier: string[] = [];

    await runBoundedConcurrency(chunks, SUBTREE_SCAN_CONCURRENCY, async (chunk) => {
      const parentQuery = chunk.map((id) => `'${id}' in parents`).join(' or ');
      const query = `(${parentQuery}) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
      let pageToken: string | undefined = undefined;

      do {
        const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
          drive.files.list({
            q: query,
            fields: 'nextPageToken, files(id, name, parents, appProperties)',
            pageSize: 1000,
            pageToken,
            spaces: 'drive',
            supportsAllDrives: false,
          })
        );

        for (const child of res.data.files || []) {
          if (!child.id || !child.name || folderIds.has(child.id)) continue;
          if (skipFolderIds?.has(child.id)) continue;
          const parentId = (child.parents || []).find((pid) => folderPathById.has(pid));
          if (!parentId) continue;

          folderIds.add(child.id);
          const parentPath = folderPathById.get(parentId)!;
          const parentRel = relativePathById.get(parentId)!;
          const childPath = normalizeFolderPath(
            parentPath === '/' ? `/${child.name}` : `${parentPath}/${child.name}`
          );
          const childRel = `${parentRel}/${child.name}`;

          folderPathById.set(child.id, childPath);
          relativePathById.set(child.id, childRel);
          setCachedRemoteFolder(rootFolderId, childPath, child.id, cacheGeneration);
          if (child.appProperties?.tsubasa_managed === 'true') {
            managedFolderPaths.push(childPath);
          }
          nextFrontier.push(child.id);
        }

        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);
    });

    frontier = nextFrontier;
  }

  const allFolderIds = Array.from(folderIds);
  const fileChunks: string[][] = [];
  for (let i = 0; i < allFolderIds.length; i += SUBTREE_SCAN_CHUNK_SIZE) {
    fileChunks.push(allFolderIds.slice(i, i + SUBTREE_SCAN_CHUNK_SIZE));
  }

  const seenDriveIds = new Set<string>();
  const discoveredFiles: CrawledSubtreeFile[] = [];

  await runBoundedConcurrency(fileChunks, SUBTREE_SCAN_CONCURRENCY, async (chunk) => {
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
        if (item.appProperties?.tsubasa_managed !== 'true') continue;
        if (seenDriveIds.has(item.id)) continue;

        const sizeBytes = Number(item.size || 0);
        if (sizeBytes > MAX_SINGLE_FILE_BYTES) continue;

        const parentId = (item.parents || []).find((pid) => folderPathById.has(pid));
        if (!parentId) continue;

        seenDriveIds.add(item.id);
        const parentPath = folderPathById.get(parentId)!;
        const parentRel = relativePathById.get(parentId)!;
        const virtualPath = normalizeVirtualPath(
          parentPath === '/' ? `/${item.name}` : `${parentPath}/${item.name}`
        );
        const relativePath = `${parentRel}/${item.name}`;
        const fileId = item.appProperties?.tsubasa_virtual_id || item.id;
        const hash =
          item.appProperties?.tsubasa_checksum || item.md5Checksum || item.sha256Checksum || null;

        discoveredFiles.push({
          file: {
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
          },
          relativePath,
        });
      }

      pageToken = res.data.nextPageToken || undefined;
    } while (pageToken);
  });

  return { folderPathById, managedFolderPaths, files: discoveredFiles };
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

  if (
    !accountRecord.lastSyncToken ||
    (accountRecord.rootFolderId &&
      getDriveFolderPath(accountId, accountRecord.rootFolderId, accountRecord.rootFolderId) !== '/')
  ) {
    return fallbackToColdSync(accountId);
  }

  const drive = getDriveClient(accountId);
  await db.update(accounts).set({ syncState: 'syncing' }).where(eq(accounts.id, accountId));

  let report: DeltaSyncReport;
  let writes: ReturnType<typeof watchLocalWrites> | undefined;

  try {
    const rootFolderId = accountRecord.rootFolderId;
    if (!rootFolderId) {
      throw new Error(`Account ${accountId} does not have a registered root folder`);
    }

    const poolId = accountRecord.poolId ?? 1;

    const initialSyncToken = accountRecord.lastSyncToken;
    let pageToken: string | undefined = initialSyncToken;
    let newStartToken: string | null = null;
    let heldBackToken: string | null = null;
    let finalToken = initialSyncToken;
    let committedIdleState = false;
    let changesCount = 0;
    let updatedCount = 0;
    let removedCount = 0;
    let foldersMutated = false;

    writes = watchLocalWrites(poolId, accountId);
    const { suppressedFolders, pendingOutboxDriveIds, refresh } = writes;
    let cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);

    const selectFolderExistsStmt = sqlite.prepare('SELECT 1 FROM folders WHERE id = ? LIMIT 1');
    const selectAccountFilesUnderPrefixStmt = sqlite.prepare(
      `SELECT id, virtual_path, name, size_bytes, mime_type, hash, drive_file_id, is_trashed
       FROM files
       WHERE pool_id = ? AND account_id = ? AND virtual_path >= ? AND virtual_path < ?`
    );
    const selectLocalFilePathByDriveIdStmt = sqlite.prepare(
      `SELECT virtual_path, is_trashed FROM files WHERE pool_id = ? AND account_id = ? AND drive_file_id = ? LIMIT 1`
    );
    const selectFoldersUnderPrefixStmt = sqlite.prepare(
      `SELECT virtual_path FROM folders WHERE pool_id = ?
       AND (virtual_path = ? OR (virtual_path >= ? AND virtual_path < ?))`
    );
    const hasOtherAccountActiveFileUnderPrefixStmt = sqlite.prepare(
      `SELECT 1 FROM files
       WHERE pool_id = ? AND account_id != ? AND is_trashed = 0 AND virtual_path >= ? AND virtual_path < ?
       LIMIT 1`
    );
    const hasAnyActiveFileInFolderSubtreeStmt = sqlite.prepare(
      `SELECT 1 FROM files
       WHERE pool_id = ? AND is_trashed = 0 AND (folder_id = ? OR (virtual_path >= ? AND virtual_path < ?))
       LIMIT 1`
    );
    const hasChildFolderStmt = sqlite.prepare(
      `SELECT 1 FROM folders WHERE pool_id = ? AND parent_folder_id = ? LIMIT 1`
    );
    const deleteFolderByIdStmt = sqlite.prepare('DELETE FROM folders WHERE id = ?');
    const trashFileDetachFolderStmt = sqlite.prepare(
      `UPDATE files
       SET is_trashed = 1, folder_id = NULL, trashed_at = COALESCE(trashed_at, unixepoch()), updated_at = unixepoch()
       WHERE drive_file_id = ? AND account_id = ? AND is_trashed = 0`
    );
    const updateAccountTokenStmt = sqlite.prepare(
      `UPDATE accounts SET last_sync_token = ?, updated_at = unixepoch() WHERE id = ?`
    );
    const updateAccountIdleAndTokenStmt = sqlite.prepare(
      `UPDATE accounts SET sync_state = 'idle', last_sync_token = ?, updated_at = unixepoch() WHERE id = ?`
    );

    const ensureFolderPathInTx = (folderPath: string, suppressed: Set<string>): boolean => {
      const normalized = normalizeFolderPath(folderPath);
      if (normalized === '/') return true;
      if (isFolderPathSuppressed(normalized, suppressed)) {
        return false;
      }
      const ancestors = extractFolderPaths(normalized);
      for (let i = ancestors.length - 1; i >= 0; i--) {
        const ancestor = ancestors[i];
        if (isFolderPathSuppressed(ancestor, suppressed)) {
          return false;
        }
        if (!selectFolderExistsStmt.get(formatFolderId(poolId, ancestor))) {
          foldersMutated = true;
        }
        insertFolderRecord(ancestor, poolId);
      }
      if (!selectFolderExistsStmt.get(formatFolderId(poolId, normalized))) {
        foldersMutated = true;
      }
      insertFolderRecord(normalized, poolId);
      return true;
    };

    const pruneStaleLocalFolderSubtree = (oldFolderPath: string, retained?: Set<string>): void => {
      const normalizedOld = normalizeFolderPath(oldFolderPath);
      if (normalizedOld === '/') return;

      const { lower, upper } = buildDirectoryPrefixBounds(normalizedOld);
      const existingFolders = selectFoldersUnderPrefixStmt.all(
        poolId,
        normalizedOld,
        lower,
        upper
      ) as Array<{ virtual_path: string }>;
      if (existingFolders.length === 0) return;

      existingFolders.sort((a, b) => b.virtual_path.length - a.virtual_path.length);

      for (const row of existingFolders) {
        if (retained?.has(row.virtual_path)) continue;
        const folderId = formatFolderId(poolId, row.virtual_path);
        const subtree = buildDirectoryPrefixBounds(row.virtual_path);
        const hasActiveFile = Boolean(
          hasAnyActiveFileInFolderSubtreeStmt.get(poolId, folderId, subtree.lower, subtree.upper)
        );
        if (hasActiveFile) {
          continue;
        }
        const hasChild = Boolean(hasChildFolderStmt.get(poolId, folderId));
        if (hasChild) {
          continue;
        }
        const delInfo = deleteFolderByIdStmt.run(folderId);
        if (delInfo.changes > 0) {
          foldersMutated = true;
        }
      }
    };

    const findSiblings = async (folderId: string, oldPath: string) => {
      const ids = listOtherDriveFolderIds(accountId, rootFolderId, folderId, oldPath);
      if (ids.length === 0) return;
      const fileIds = new Set<string>();
      const folders = new Map<string, string>();
      for (const id of ids) {
        const tree = await crawlRemoteFolderSubtree(
          drive, rootFolderId, accountId, poolId, id, oldPath, cacheGenerationBefore
        );
        for (const { file } of tree.files) fileIds.add(file.driveFileId);
        for (const [childId, childPath] of tree.folderPathById) folders.set(childId, childPath);
      }
      return {
        fileIds,
        paths: new Set(folders.values()),
        restorePaths() {
          for (const [id, folder] of folders) setDriveFolderPath(accountId, rootFolderId, id, folder);
        },
      };
    };

    while (pageToken) {
      const folderPathCache = new Map<string, string | null>([[rootFolderId, '/']]);
      const orphanDriveIds: string[] = [];
      const currentPageToken = pageToken;
      const res: { data: drive_v3.Schema$ChangeList } = await withDriveRetry(() =>
        drive.changes.list({
          pageToken: currentPageToken,
          pageSize: 1000,
          fields:
            'nextPageToken, newStartPageToken, changes(fileId, removed, file(id, name, size, mimeType, trashed, parents, appProperties, md5Checksum, sha256Checksum))',
          spaces: 'drive',
          supportsAllDrives: false,
          includeItemsFromAllDrives: false,
        })
      );

      const changes = res.data.changes || [];
      changesCount += changes.length;
      const batch = Array.from(new Map(changes.map((change) => [change.fileId, change])).values());

      refresh();
      const batchFolderPaths = new Set<string>();
      const subtreeOperations: Array<() => void> = [];
      const batchOperations: Array<() => void> = [];
      let pageHadSuppressedChange = false;

      const batchManagedFolderIds = new Set<string>();
      for (const change of batch) {
        if (
          change.fileId &&
          !change.removed &&
          change.file &&
          !change.file.trashed &&
          change.file.mimeType === 'application/vnd.google-apps.folder' &&
          change.file.appProperties?.tsubasa_managed === 'true'
        ) {
          batchManagedFolderIds.add(change.fileId);
        }
      }

      const enqueueFolderRemovalCleanup = async (
        driveFolderId: string,
        oldFolderPath: string,
        mode: 'trash' | 'delete'
      ): Promise<void> => {
        const normalizedOld = normalizeFolderPath(oldFolderPath);
        if (normalizedOld === '/') return;
        const siblings = await findSiblings(driveFolderId, normalizedOld);
        subtreeOperations.push(() => {
          if (isFolderPathSuppressed(normalizedOld, suppressedFolders)) {
            pageHadSuppressedChange = true;
            return;
          }
          const { lower, upper } = buildDirectoryPrefixBounds(normalizedOld);
          const descendantFiles = selectAccountFilesUnderPrefixStmt.all(
            poolId,
            accountId,
            lower,
            upper
          ) as Array<{ drive_file_id: string }>;

          if (descendantFiles.some((df) => pendingOutboxDriveIds.has(df.drive_file_id))) {
            pageHadSuppressedChange = true;
            return;
          }
          for (const df of descendantFiles) {
            if (siblings?.fileIds.has(df.drive_file_id)) continue;
            if (mode === 'trash') {
              const info = trashFileDetachFolderStmt.run(df.drive_file_id, accountId);
              if (info.changes > 0) {
                updatedCount++;
              }
            } else {
              const info = deleteFileStmt.run(df.drive_file_id, accountId);
              if (info.changes > 0) {
                removedCount++;
              }
            }
          }

          pruneStaleLocalFolderSubtree(normalizedOld, siblings?.paths);
          removeDriveFolderSubtree(accountId, rootFolderId, normalizedOld);
          siblings?.restorePaths();
        });
      };

      for (const change of batch) {
        if (!change.fileId) continue;
        if (pendingOutboxDriveIds.has(change.fileId)) {
          pageHadSuppressedChange = true;
          continue;
        }

        if (change.removed) {
          const cachedFolderPath = getDriveFolderPath(accountId, rootFolderId, change.fileId);
          folderPathCache.delete(change.fileId);
          if (cachedFolderPath) {
            evictFolderPathCacheSubtree(folderPathCache, cachedFolderPath);
          }
          evictRemoteFolderByDriveId(rootFolderId, change.fileId);
          if (cachedFolderPath && cachedFolderPath !== '/') {
            await enqueueFolderRemovalCleanup(change.fileId, cachedFolderPath, 'delete');
          } else {
            const driveFileId = change.fileId;
            batchOperations.push(() => {
              if (pendingOutboxDriveIds.has(driveFileId)) {
                pageHadSuppressedChange = true;
                return;
              }
              const info = deleteFileStmt.run(driveFileId, accountId);
              if (info.changes > 0) {
                removedCount++;
              }
            });
          }
          continue;
        }

        const file = change.file;
        if (!file) continue;

        if (file.mimeType === 'application/vnd.google-apps.folder') {
          if (change.fileId === rootFolderId) {
            if (!file.trashed) {
              const outcome = reconcilePoolMetaFromRemote(poolId, file.appProperties);
              if (outcome === 'stale_remote') {
                enqueuePoolMetaSyncForAccount(accountId, poolId);
              } else if (outcome === 'adopted') {
                enqueuePoolMetaSyncForPool(poolId, accountId);
              }
            }
            continue;
          }

          const isManagedFolder = file.appProperties?.tsubasa_managed === 'true';
          if (!isManagedFolder) {
            folderPathCache.delete(change.fileId);
            evictRemoteFolderByDriveId(rootFolderId, change.fileId);
            continue;
          }

          const cachedFolderPath = getDriveFolderPath(accountId, rootFolderId, change.fileId);
          let folderInsidePool = false;

          if (!file.trashed && file.name && file.parents && file.parents.length > 0) {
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
                  pageHadSuppressedChange = true;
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

                if (cachedFolderPath && cachedFolderPath !== folderPath) {
                  const oldFolderPath = normalizeFolderPath(cachedFolderPath);
                  const siblings = await findSiblings(change.fileId, oldFolderPath);
                  evictFolderPathCacheSubtree(folderPathCache, oldFolderPath);
                  const cacheFresh =
                    getRemoteFolderCacheGeneration(rootFolderId) === cacheGenerationBefore;
                  evictRemoteFolderByDriveId(rootFolderId, change.fileId);
                  if (cacheFresh) {
                    setCachedRemoteFolder(rootFolderId, folderPath, change.fileId);
                    cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);
                  }
                  folderPathCache.set(change.fileId, folderPath);

                  subtreeOperations.push(() => {
                    if (
                      isFolderPathSuppressed(oldFolderPath, suppressedFolders) ||
                      isFolderPathSuppressed(folderPath, suppressedFolders)
                    ) {
                      pageHadSuppressedChange = true;
                      return;
                    }
                    ensureFolderPathInTx(folderPath, suppressedFolders);

                    const { lower, upper } = buildDirectoryPrefixBounds(oldFolderPath);
                    const localSubfolders = selectFoldersUnderPrefixStmt.all(
                      poolId,
                      oldFolderPath,
                      lower,
                      upper
                    ) as Array<{ virtual_path: string }>;
                    const descendantFiles = selectAccountFilesUnderPrefixStmt.all(
                      poolId,
                      accountId,
                      lower,
                      upper
                    ) as Array<{
                      id: string;
                      virtual_path: string;
                      name: string;
                      size_bytes: number;
                      mime_type: string;
                      hash: string | null;
                      drive_file_id: string;
                      is_trashed: number;
                    }>;

                    if (descendantFiles.some((df) => pendingOutboxDriveIds.has(df.drive_file_id))) {
                      pageHadSuppressedChange = true;
                      return;
                    }
                    for (const sub of localSubfolders) {
                      if (sub.virtual_path === oldFolderPath || siblings?.paths.has(sub.virtual_path)) continue;
                      const subSuffix = sub.virtual_path.slice(oldFolderPath.length);
                      const subBounds = buildDirectoryPrefixBounds(sub.virtual_path);
                      const ownedByOtherAccount = Boolean(
                        hasOtherAccountActiveFileUnderPrefixStmt.get(
                          poolId,
                          accountId,
                          subBounds.lower,
                          subBounds.upper
                        )
                      );
                      if (!ownedByOtherAccount) {
                        const nextSubPath = normalizeFolderPath(`${folderPath}${subSuffix}`);
                        ensureFolderPathInTx(nextSubPath, suppressedFolders);
                      }
                    }

                    for (const df of descendantFiles) {
                      if (siblings?.fileIds.has(df.drive_file_id)) continue;
                      const suffix = df.virtual_path.slice(oldFolderPath.length);
                      const nextVirtualPath = normalizeVirtualPath(`${folderPath}${suffix}`);
                      const nextParent = path.posix.dirname(nextVirtualPath);
                      if (
                        nextParent !== '/' &&
                        nextParent !== '.' &&
                        !ensureFolderPathInTx(nextParent, suppressedFolders)
                      ) {
                        pageHadSuppressedChange = true;
                        continue;
                      }
                      const status = upsertFileRecord({
                        id: df.id,
                        virtualPath: nextVirtualPath,
                        name: df.name,
                        sizeBytes: df.size_bytes,
                        mimeType: df.mime_type,
                        hash: df.hash,
                        accountId,
                        driveFileId: df.drive_file_id,
                        isTrashed: Boolean(df.is_trashed),
                        poolId,
                      });
                      if (status === 'indexed') {
                        updatedCount++;
                      }
                    }

                    pruneStaleLocalFolderSubtree(oldFolderPath, siblings?.paths);
                    moveDriveFolderSubtree(accountId, rootFolderId, oldFolderPath, folderPath);
                    siblings?.restorePaths();
                  });
                } else if (!cachedFolderPath) {
                  const folderId = change.fileId;
                  const cacheFresh =
                    getRemoteFolderCacheGeneration(rootFolderId) === cacheGenerationBefore;
                  if (cacheFresh) {
                    setCachedRemoteFolder(
                      rootFolderId,
                      folderPath,
                      change.fileId,
                      cacheGenerationBefore
                    );
                  }
                  folderPathCache.set(change.fileId, folderPath);

                  const otherBatchManagedFolderIds = new Set(batchManagedFolderIds);
                  otherBatchManagedFolderIds.delete(change.fileId);
                  const subtree = await crawlRemoteFolderSubtree(
                    drive,
                    rootFolderId,
                    accountId,
                    poolId,
                    change.fileId,
                    folderPath,
                    cacheGenerationBefore,
                    otherBatchManagedFolderIds
                  );
                  for (const [id, folder] of subtree.folderPathById) {
                    folderPathCache.set(id, folder);
                  }
                  for (const managedSubPath of subtree.managedFolderPaths) {
                    if (!isFolderPathSuppressed(managedSubPath, suppressedFolders)) {
                      batchFolderPaths.add(managedSubPath);
                    } else {
                      folderPathCache.delete(folderId);
                      pageHadSuppressedChange = true;
                    }
                  }
                  if (subtree.files.length > 0) {
                    batchOperations.push(() => {
                      const staleOldPrefixes = new Set<string>();
                      for (const entry of subtree.files) {
                        const driveFileId = entry.file.driveFileId;
                        if (pendingOutboxDriveIds.has(driveFileId)) {
                          folderPathCache.delete(folderId);
                          pageHadSuppressedChange = true;
                          continue;
                        }
                        const existingRow = selectLocalFilePathByDriveIdStmt.get(
                          poolId,
                          accountId,
                          driveFileId
                        ) as { virtual_path: string; is_trashed: number } | undefined;

                        if (existingRow && existingRow.virtual_path !== entry.file.virtualPath) {
                          if (existingRow.virtual_path.endsWith(entry.relativePath)) {
                            const inferred = normalizeFolderPath(
                              existingRow.virtual_path.slice(
                                0,
                                existingRow.virtual_path.length - entry.relativePath.length
                              ) || '/'
                            );
                            if (inferred !== '/' && inferred !== folderPath) {
                              staleOldPrefixes.add(inferred);
                            }
                          } else {
                            const relSubfolderDepth = Math.max(
                              0,
                              entry.relativePath.split('/').filter(Boolean).length - 1
                            );
                            const oldParents = extractFolderPaths(existingRow.virtual_path);
                            const movedRoot = oldParents[relSubfolderDepth];
                            if (movedRoot && movedRoot !== '/' && movedRoot !== folderPath) {
                              staleOldPrefixes.add(movedRoot);
                            }
                          }
                        }

                        const parentDir = path.posix.dirname(entry.file.virtualPath);
                        if (
                          !entry.file.isTrashed &&
                          parentDir !== '/' &&
                          parentDir !== '.' &&
                          !ensureFolderPathInTx(parentDir, suppressedFolders)
                        ) {
                          folderPathCache.delete(folderId);
                          pageHadSuppressedChange = true;
                          continue;
                        }

                        if (
                          !existingRow ||
                          existingRow.virtual_path !== entry.file.virtualPath ||
                          Boolean(existingRow.is_trashed) !== entry.file.isTrashed
                        ) {
                          const status = upsertFileRecord(entry.file);
                          if (status === 'indexed') {
                            updatedCount++;
                          }
                        }
                      }

                      const orderedStalePrefixes = Array.from(staleOldPrefixes).sort(
                        (a, b) => b.length - a.length
                      );
                      for (const oldPrefix of orderedStalePrefixes) {
                        if (isFolderPathSuppressed(oldPrefix, suppressedFolders)) {
                          pageHadSuppressedChange = true;
                          continue;
                        }
                        pruneStaleLocalFolderSubtree(oldPrefix);
                      }
                    });
                  }
                } else {
                  folderPathCache.set(change.fileId, folderPath);
                }

                folderInsidePool = true;
                break;
              }
            }
          }
          if (!folderInsidePool) {
            folderPathCache.delete(change.fileId);
            if (cachedFolderPath) {
              evictFolderPathCacheSubtree(folderPathCache, cachedFolderPath);
            }
            evictRemoteFolderByDriveId(rootFolderId, change.fileId);
            if (cachedFolderPath && cachedFolderPath !== '/') {
              await enqueueFolderRemovalCleanup(change.fileId, cachedFolderPath, file.trashed ? 'trash' : 'delete');
            }
          }
          continue;
        }

        if (file.trashed) {
          const driveFileId = change.fileId;
          batchOperations.push(() => {
            if (pendingOutboxDriveIds.has(driveFileId)) {
              pageHadSuppressedChange = true;
              return;
            }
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
            const parentRes = await resolveRemoteParentPath(
              drive,
              rootFolderId,
              parentId,
              folderPathCache,
              { cacheGeneration: cacheGenerationBefore }
            );
            if (parentRes.isInsidePool) {
              if (isFolderPathSuppressed(parentRes.path, suppressedFolders)) {
                evictRemoteFolderByDriveId(rootFolderId, parentId);
                evictSuppressedCachedFolders(rootFolderId, folderPathCache, suppressedFolders);
              }
              isInsidePool = true;
              parentFolderPath = parentRes.path;
              break;
            }
          }
        }

        if (!isInsidePool) {
          const driveFileId = change.fileId;
          batchOperations.push(() => {
            if (pendingOutboxDriveIds.has(driveFileId)) {
              pageHadSuppressedChange = true;
              return;
            }
            const info = deleteFileStmt.run(driveFileId, accountId);
            if (info.changes > 0) {
              removedCount++;
            }
          });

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
            if (pendingOutboxDriveIds.has(driveFileId)) {
              pageHadSuppressedChange = true;
              return;
            }
            if (
              immediateParent &&
              isFolderPathSuppressed(immediateParent, suppressedFolders) &&
              !selectFolderExistsStmt.get(formatFolderId(poolId, immediateParent))
            ) {
              pageHadSuppressedChange = true;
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

      refresh();
      const pageOrphanDriveIds = orphanDriveIds.filter((id) => !pendingOutboxDriveIds.has(id));
      if (pageOrphanDriveIds.length > 0) {
        await clearOrphanAppProperties(drive, pageOrphanDriveIds);
        refresh();
      }
      evictSuppressedCachedFolders(rootFolderId, folderPathCache, suppressedFolders);

      const nextPageToken = res.data.nextPageToken || undefined;
      const isFinalPage = Boolean(res.data.newStartPageToken) || !nextPageToken;
      if (res.data.newStartPageToken) {
        newStartToken = res.data.newStartPageToken;
      }

      sqlite.transaction(() => {
        for (const op of subtreeOperations) {
          op();
        }
        for (const folder of batchFolderPaths) {
          if (isFolderPathSuppressed(folder, suppressedFolders)) {
            pageHadSuppressedChange = true;
            continue;
          }
          if (!selectFolderExistsStmt.get(formatFolderId(poolId, folder))) {
            foldersMutated = true;
          }
          insertFolderRecord(folder, poolId);
        }
        for (const op of batchOperations) {
          op();
        }

        for (const [id, folder] of folderPathCache) {
          if (
            folder && folder !== '/' &&
            !isFolderPathSuppressed(folder, suppressedFolders) &&
            !getDriveFolderPath(accountId, rootFolderId, id)
          ) {
            setDriveFolderPath(accountId, rootFolderId, id, folder);
          }
        }

        if (pageHadSuppressedChange && heldBackToken === null) {
          heldBackToken = currentPageToken;
        }

        if (isFinalPage) {
          finalToken = heldBackToken ?? newStartToken ?? initialSyncToken;
          updateAccountIdleAndTokenStmt.run(finalToken, accountId);
          committedIdleState = true;
        } else if (nextPageToken) {
          const progressToken = heldBackToken ?? nextPageToken;
          updateAccountTokenStmt.run(progressToken, accountId);
        }
      })();

      cacheGenerationBefore = getRemoteFolderCacheGeneration(rootFolderId);

      if (res.data.newStartPageToken) {
        break;
      }

      pageToken = nextPageToken;
    }

    if (!committedIdleState) {
      finalToken = heldBackToken ?? newStartToken ?? initialSyncToken;
      updateAccountIdleAndTokenStmt.run(finalToken, accountId);
    }

    clearAccountSyncError(accountId);

    if (updatedCount > 0 || removedCount > 0 || foldersMutated) {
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
  } finally {
    writes?.stop();
  }

  await refreshAccountLiveQuota(accountId).catch((err) => {
    console.warn(`[delta-sync] Failed to refresh live quota for ${accountId}:`, err);
  });

  return report;
}
