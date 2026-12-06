import { clearOrphanAppProperties } from './appProperties.js';
import {
  clearAccountSyncError,
  getDriveClient,
  markAccountSyncError,
  refreshAccountLiveQuota,
} from './client.js';
import { resolveRemoteFolderTree } from './remoteTree.js';
import { runBoundedConcurrency, withDriveRetry } from './errors.js';
import { db, sqlite, bumpPoolRevision } from '../db/index.js';
import {
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
  getPendingOutboxSuppressedFolderPaths,
  isFolderPathSuppressed,
} from './outboxQueue.js';
import { accounts, files } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';
import path from 'node:path';
import { MAX_SINGLE_FILE_BYTES } from '../storage/index.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { invalidateDiscrepancyCache } from './discrepancyCache.js';

export function formatFolderId(poolId: number, virtualPath: string): string {
  return `${poolId}:${virtualPath}`;
}

// Drive file IDs accepted locally whose Tsubasa appProperties are still being stamped in the background.
// Cold reconciliation must not prune or clobber these rows with pre-stamp Drive metadata mid-flight.
export const pendingAppPropertyDriveIds = new Set<string>();

const COLD_SCAN_FOLDER_CHUNK_SIZE = 20;
const COLD_SCAN_CHUNK_CONCURRENCY = 5;

export interface ColdSyncReport {
  accountId: string;
  filesIndexed: number;
  foldersIndexed: number;
  bytesTotal: number;
  conflictsDetected: number;
}

export interface DiscoveredFile {
  id: string;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  driveFileId: string;
  isTrashed: boolean;
  poolId?: number;
}

let _insertFolderStmt: ReturnType<typeof sqlite.prepare> | null = null;
export function getInsertFolderStmt() {
  if (!_insertFolderStmt) {
    _insertFolderStmt = sqlite.prepare(`
      INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id, updated_at)
      VALUES (?, ?, ?, ?, ?, unixepoch())
      ON CONFLICT(pool_id, virtual_path) DO UPDATE SET
        name = excluded.name,
        parent_folder_id = excluded.parent_folder_id,
        updated_at = CASE
          WHEN folders.name != excluded.name OR folders.parent_folder_id IS NOT excluded.parent_folder_id
            THEN unixepoch()
          ELSE folders.updated_at
        END
    `);
  }
  return _insertFolderStmt;
}

export const insertFolderStmt = {
  run(...args: any[]) {
    return (getInsertFolderStmt() as any).run(...args);
  },
};

let _upsertFileStmt: ReturnType<typeof sqlite.prepare> | null = null;
export function getUpsertFileStmt() {
  if (!_upsertFileStmt) {
    _upsertFileStmt = sqlite.prepare(`
      INSERT INTO files (
        id, pool_id, virtual_path, name, size_bytes, mime_type, hash,
        account_id, drive_file_id, folder_id, is_trashed, trashed_at, updated_at
      )
      SELECT
        column1, column2, column3, column4, column5, column6, column7,
        column8, column9, column10, column11,
        CASE WHEN column11 = 1 THEN unixepoch() ELSE NULL END,
        unixepoch()
      FROM (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?))
      WHERE true
      ON CONFLICT(pool_id, virtual_path) DO UPDATE SET
        name = excluded.name,
        size_bytes = excluded.size_bytes,
        mime_type = excluded.mime_type,
        hash = excluded.hash,
        account_id = excluded.account_id,
        drive_file_id = excluded.drive_file_id,
        folder_id = excluded.folder_id,
        is_trashed = excluded.is_trashed,
        trashed_at = CASE WHEN excluded.is_trashed = 0 THEN NULL ELSE COALESCE(files.trashed_at, unixepoch()) END,
        updated_at = unixepoch()
    `);
  }
  return _upsertFileStmt;
}

export const upsertFileStmt = {
  run(...args: any[]) {
    return (getUpsertFileStmt() as any).run(...args);
  },
};

let _deleteFileStmt: ReturnType<typeof sqlite.prepare> | null = null;
export function getDeleteFileStmt() {
  if (!_deleteFileStmt) {
    _deleteFileStmt = sqlite.prepare(`
      DELETE FROM files WHERE drive_file_id = ? AND account_id = ?
    `);
  }
  return _deleteFileStmt;
}

export const deleteFileStmt = {
  run(...args: any[]) {
    return (getDeleteFileStmt() as any).run(...args);
  },
};

let _trashFileStmt: ReturnType<typeof sqlite.prepare> | null = null;
export function getTrashFileStmt() {
  if (!_trashFileStmt) {
    _trashFileStmt = sqlite.prepare(`
      UPDATE files SET is_trashed = 1, trashed_at = unixepoch(), updated_at = unixepoch()
      WHERE drive_file_id = ? AND account_id = ?
    `);
  }
  return _trashFileStmt;
}

export const trashFileStmt = {
  run(...args: any[]) {
    return (getTrashFileStmt() as any).run(...args);
  },
};

let _selectFileByPathStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getSelectFileByPathStmt(): any {
  if (!_selectFileByPathStmt) {
    _selectFileByPathStmt = sqlite.prepare(
      'SELECT id, account_id, drive_file_id, is_trashed FROM files WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
    );
  }
  return _selectFileByPathStmt;
}

let _selectFileByDriveIdStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getSelectFileByDriveIdStmt(): any {
  if (!_selectFileByDriveIdStmt) {
    _selectFileByDriveIdStmt = sqlite.prepare(
      'SELECT id, virtual_path, account_id, is_trashed FROM files WHERE pool_id = ? AND account_id = ? AND drive_file_id = ? LIMIT 1'
    );
  }
  return _selectFileByDriveIdStmt;
}

let _updateTrashedPathStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getUpdateTrashedPathStmt(): any {
  if (!_updateTrashedPathStmt) {
    _updateTrashedPathStmt = sqlite.prepare('UPDATE files SET virtual_path = ? WHERE id = ?');
  }
  return _updateTrashedPathStmt;
}

let _selectFileByIdStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getSelectFileByIdStmt(): any {
  if (!_selectFileByIdStmt) {
    _selectFileByIdStmt = sqlite.prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1');
  }
  return _selectFileByIdStmt;
}

let _updateMovedFileStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getUpdateMovedFileStmt(): any {
  if (!_updateMovedFileStmt) {
    _updateMovedFileStmt = sqlite.prepare('UPDATE files SET virtual_path = ?, folder_id = ? WHERE id = ?');
  }
  return _updateMovedFileStmt;
}

let _selectPendingDriveSyncStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getSelectPendingDriveSyncStmt(): any {
  if (!_selectPendingDriveSyncStmt) {
    _selectPendingDriveSyncStmt = sqlite.prepare(
      'SELECT drive_file_id FROM pending_drive_sync WHERE account_id = ?'
    );
  }
  return _selectPendingDriveSyncStmt;
}

let _deletePendingDriveSyncStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getDeletePendingDriveSyncStmt(): any {
  if (!_deletePendingDriveSyncStmt) {
    _deletePendingDriveSyncStmt = sqlite.prepare(
      'DELETE FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?'
    );
  }
  return _deletePendingDriveSyncStmt;
}

let _selectFolderExistsStmt: ReturnType<typeof sqlite.prepare> | null = null;
function getSelectFolderExistsStmt(): any {
  if (!_selectFolderExistsStmt) {
    _selectFolderExistsStmt = sqlite.prepare('SELECT 1 FROM folders WHERE id = ? LIMIT 1');
  }
  return _selectFolderExistsStmt;
}

export function extractFolderPaths(virtualPath: string): string[] {
  const result: string[] = [];
  let currentDir = path.posix.dirname(virtualPath);
  while (currentDir && currentDir !== '/' && currentDir !== '.') {
    result.push(currentDir);
    currentDir = path.posix.dirname(currentDir);
  }
  return result;
}

export function insertFolderRecord(folderPath: string, poolId = 1): void {
  const folderName = path.posix.basename(folderPath);
  const parentPath = path.posix.dirname(folderPath);
  const parentId = parentPath === '/' || parentPath === '.' ? null : formatFolderId(poolId, parentPath);
  const id = formatFolderId(poolId, folderPath);
  insertFolderStmt.run(id, poolId, folderPath, folderName, parentId);
}

export function ensureLocalParentFolders(fileVirtualPath: string, poolId = 1): void {
  const folders = extractFolderPaths(fileVirtualPath);
  for (let i = folders.length - 1; i >= 0; i--) {
    insertFolderRecord(folders[i], poolId);
  }
}

export function ensureLocalFolderPath(folderVirtualPath: string, poolId = 1): void {
  const withLeadingSlash = folderVirtualPath.startsWith('/') ? folderVirtualPath : `/${folderVirtualPath}`;
  const normalized = withLeadingSlash.replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    return;
  }
  const folders = extractFolderPaths(normalized);
  if (!folders.includes(normalized)) {
    folders.unshift(normalized);
  }
  for (let i = folders.length - 1; i >= 0; i--) {
    insertFolderRecord(folders[i], poolId);
  }
}

export function upsertFileRecord(f: DiscoveredFile): 'indexed' | 'conflict' {
  const poolId = f.poolId ?? 1;
  const parentPath = path.posix.dirname(f.virtualPath);
  const candidateFolderId =
    parentPath === '/' || parentPath === '.' ? null : formatFolderId(poolId, parentPath);
  // Trashed files from deleted folders must not violate the files.folder_id foreign key.
  const folderId =
    candidateFolderId && (!f.isTrashed || Boolean(getSelectFolderExistsStmt().get(candidateFolderId)))
      ? candidateFolderId
      : null;

  const existingAtPath = getSelectFileByPathStmt().get(poolId, f.virtualPath) as
    | { id: string; account_id: string; drive_file_id: string; is_trashed: number }
    | undefined;

  const existingByDriveId = getSelectFileByDriveIdStmt().get(poolId, f.accountId, f.driveFileId) as
    | { id: string; virtual_path: string; account_id: string; is_trashed: number }
    | undefined;

  if (existingAtPath && existingAtPath.drive_file_id !== f.driveFileId) {
    if (existingAtPath.is_trashed === 0) {
      return 'conflict';
    }
    if (f.isTrashed) {
      return 'conflict';
    }
    getUpdateTrashedPathStmt().run(
      `${f.virtualPath}.trashed-${Date.now()}-${existingAtPath.id.slice(0, 6)}`,
      existingAtPath.id
    );
  }

  const existingById = getSelectFileByIdStmt().get(f.id) as
    | { id: string; drive_file_id: string; account_id: string }
    | undefined;

  const effectiveId = existingByDriveId
    ? existingByDriveId.id
    : existingById && (existingById.drive_file_id !== f.driveFileId || existingById.account_id !== f.accountId)
      ? f.driveFileId
      : f.id;

  if (existingByDriveId && existingByDriveId.virtual_path !== f.virtualPath) {
    getUpdateMovedFileStmt().run(f.virtualPath, folderId, existingByDriveId.id);
  }

  upsertFileStmt.run(
    effectiveId,
    poolId,
    f.virtualPath,
    f.name,
    f.sizeBytes,
    f.mimeType,
    f.hash,
    f.accountId,
    f.driveFileId,
    folderId,
    f.isTrashed ? 1 : 0
  );

  return 'indexed';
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
    pendingAppPropertyDriveIds: Array.from(pendingAppPropertyDriveIds),
  };
}

export function resetSyncStateForTests(): void {
  pendingAppPropertyDriveIds.clear();
  accountSyncChains.clear();
  inFlightColdSyncs.clear();
  _insertFolderStmt = null;
  _upsertFileStmt = null;
  _deleteFileStmt = null;
  _trashFileStmt = null;
  _selectFileByPathStmt = null;
  _selectFileByDriveIdStmt = null;
  _updateTrashedPathStmt = null;
  _selectFileByIdStmt = null;
  _updateMovedFileStmt = null;
  _selectPendingDriveSyncStmt = null;
  _deletePendingDriveSyncStmt = null;
  _selectFolderExistsStmt = null;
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
    // Capture outbox state before Drive calls so ops that finish mid-crawl still suppress stale remote state.
    const suppressedFoldersBefore = getPendingOutboxSuppressedFolderPaths(poolId, accountId);
    const pendingOutboxDeleteIdsBefore = getPendingOutboxDeleteDriveIds(accountId);
    const pendingOutboxDriveIdsBefore = getPendingOutboxDriveIds(accountId);

    const folderTree = await resolveRemoteFolderTree(drive, accountRecord.rootFolderId);
    const validFolderIds = folderTree.folderIds;
    const orphanDriveIds: string[] = [];

    const folderIdList = Array.from(validFolderIds);
    const folderChunks: Array<{ chunk: string[]; index: number }> = [];
    for (let i = 0; i < folderIdList.length; i += COLD_SCAN_FOLDER_CHUNK_SIZE) {
      folderChunks.push({
        chunk: folderIdList.slice(i, i + COLD_SCAN_FOLDER_CHUNK_SIZE),
        index: folderChunks.length,
      });
    }

    const chunkResults: Array<Array<{ file: DiscoveredFile; isStamped: boolean }>> = Array.from(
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
          const res: any = await withDriveRetry(() =>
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

            const sizeBytes = Number(item.size || 0);
            if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
              continue;
            }

            const parentFolderPath =
              item.parents?.map((p: string) => folderTree.folderPathById.get(p)).find(Boolean) || '/';
            const computedPath = parentFolderPath === '/' ? `/${item.name}` : `${parentFolderPath}/${item.name}`;
            const virtualPath = normalizeVirtualPath(computedPath);
            const fileId = item.appProperties?.tsubasa_virtual_id || item.id;
            const hash = item.appProperties?.tsubasa_checksum || item.md5Checksum || item.sha256Checksum || null;

            chunkResults[index].push({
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
              isStamped: item.appProperties?.tsubasa_managed === 'true',
            });
          }

          pageToken = res.data.nextPageToken || undefined;
        } while (pageToken);
      }
    );

    const scanOrphanStampedFiles = (async () => {
      let pageToken: string | undefined = undefined;

      do {
        const res: any = await withDriveRetry(() =>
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
          const isInside = Boolean(item.parents?.some((p: string) => validFolderIds.has(p)));
          if (!isInside) {
            orphanDriveIds.push(item.id);
          }
        }

        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);
    })();

    await Promise.all([scanMirroredFolders, scanOrphanStampedFiles]);

    const discoveredDriveIds = new Set<string>();
    const stampedDiscoveredDriveIds = new Set<string>();
    const stampedEntries: DiscoveredFile[] = [];
    const unstampedEntries: DiscoveredFile[] = [];

    for (const entries of chunkResults) {
      for (const entry of entries) {
        if (discoveredDriveIds.has(entry.file.driveFileId)) {
          continue;
        }
        discoveredDriveIds.add(entry.file.driveFileId);
        if (entry.isStamped) {
          stampedDiscoveredDriveIds.add(entry.file.driveFileId);
          stampedEntries.push(entry.file);
        } else {
          unstampedEntries.push(entry.file);
        }
      }
    }

    const discoveredFiles: DiscoveredFile[] = [...stampedEntries, ...unstampedEntries];

    await clearOrphanAppProperties(drive, orphanDriveIds);

    const localAccountFiles = await db.query.files.findMany({
      where: and(eq(files.accountId, accountId), eq(files.poolId, poolId)),
    });

    const pendingRows = getSelectPendingDriveSyncStmt().all(accountId) as Array<{ drive_file_id: string }>;
    const pendingDbDriveIds = new Set(pendingRows.map((r) => r.drive_file_id));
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

    let indexedCount = 0;
    let conflictsDetected = 0;
    let indexedActiveBytes = 0;
    const indexedFolderPaths = new Set<string>();

    const applySync = sqlite.transaction(() => {
      indexedCount = 0;
      conflictsDetected = 0;
      indexedActiveBytes = 0;
      indexedFolderPaths.clear();

      for (const lf of localAccountFiles) {
        if (
          !discoveredDriveIds.has(lf.driveFileId) &&
          !pendingAppPropertyDriveIds.has(lf.driveFileId) &&
          !pendingDbDriveIds.has(lf.driveFileId) &&
          !pendingOutboxDriveIds.has(lf.driveFileId)
        ) {
          deleteFileStmt.run(lf.driveFileId, accountId);
        }
      }

      for (const driveFileId of stampedDiscoveredDriveIds) {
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
        if (
          !stampedDiscoveredDriveIds.has(f.driveFileId) &&
          (pendingAppPropertyDriveIds.has(f.driveFileId) || pendingDbDriveIds.has(f.driveFileId))
        ) {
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
    });

    applySync();
    bumpPoolRevision(poolId);
    invalidateDiscrepancyCache(accountId);

    await db
      .update(accounts)
      .set({
        syncState: 'idle',
        lastSyncToken: startToken,
        updatedAt: new Date(),
      })
      .where(eq(accounts.id, accountId));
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
