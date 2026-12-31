import path from 'node:path';
import type Database from 'better-sqlite3';
import { sqlite } from '../../db/index.js';

export function formatFolderId(poolId: number, virtualPath: string): string {
  return `${poolId}:${virtualPath}`;
}

export const pendingAppPropertyDriveIds = new Set<string>();

const activeMutationLocks = new Set<string>();
const activeKeptRefCounts = new Map<string, number>();
const inFlightMetadataStamps = new Map<string, Set<Promise<void>>>();

type MutationLockReleaseListener = (accountId: string, driveFileId: string) => void;
const mutationLockReleaseListeners = new Set<MutationLockReleaseListener>();

export function registerMutationLockReleaseListener(
  listener: MutationLockReleaseListener
): () => void {
  mutationLockReleaseListeners.add(listener);
  return () => {
    mutationLockReleaseListeners.delete(listener);
  };
}

function formatDriveFileLockKey(accountId: string, driveFileId: string): string {
  return `${accountId}:${driveFileId}`;
}

export function isMutationLocked(accountId: string, driveFileId: string): boolean {
  return activeMutationLocks.has(formatDriveFileLockKey(accountId, driveFileId));
}

export function tryAcquireMutationLock(accountId: string, driveFileId: string): string | null {
  const key = formatDriveFileLockKey(accountId, driveFileId);
  if (activeMutationLocks.has(key) || (activeKeptRefCounts.get(key) ?? 0) > 0) {
    return null;
  }
  activeMutationLocks.add(key);
  return key;
}

export function releaseMutationLock(key: string | null): void {
  if (!key) return;
  if (!activeMutationLocks.delete(key)) return;
  const sepIndex = key.indexOf(':');
  if (sepIndex <= 0) return;
  const accountId = key.slice(0, sepIndex);
  const driveFileId = key.slice(sepIndex + 1);
  for (const listener of mutationLockReleaseListeners) {
    listener(accountId, driveFileId);
  }
}

export function tryAcquireKeptLock(accountId: string, driveFileId: string): string | null {
  const key = formatDriveFileLockKey(accountId, driveFileId);
  if (activeMutationLocks.has(key)) {
    return null;
  }
  activeKeptRefCounts.set(key, (activeKeptRefCounts.get(key) ?? 0) + 1);
  return key;
}

export function releaseKeptLock(key: string | null): void {
  if (!key) return;
  const next = (activeKeptRefCounts.get(key) ?? 0) - 1;
  if (next <= 0) {
    activeKeptRefCounts.delete(key);
  } else {
    activeKeptRefCounts.set(key, next);
  }
}

export function trackInFlightMetadataStamp<T>(
  accountId: string,
  driveFileId: string,
  task: () => Promise<T>
): Promise<T> {
  const key = formatDriveFileLockKey(accountId, driveFileId);
  let active = inFlightMetadataStamps.get(key);
  if (!active) {
    active = new Set();
    inFlightMetadataStamps.set(key, active);
  }
  const resultPromise = task();
  const settledPromise = resultPromise.then(
    () => undefined,
    () => undefined
  );
  active.add(settledPromise);
  void settledPromise.finally(() => {
    const current = inFlightMetadataStamps.get(key);
    if (!current) return;
    current.delete(settledPromise);
    if (current.size === 0) {
      inFlightMetadataStamps.delete(key);
    }
  });
  return resultPromise;
}

export async function waitForInFlightMetadataStamps(
  accountId: string,
  driveFileId: string
): Promise<void> {
  const key = formatDriveFileLockKey(accountId, driveFileId);
  while (true) {
    const active = inFlightMetadataStamps.get(key);
    if (!active || active.size === 0) {
      return;
    }
    await Promise.allSettled(Array.from(active));
  }
}

const inFlightUploadPaths = new Map<string, string>();

export function hasInFlightUploadPath(poolId: number, virtualPath: string): boolean {
  return inFlightUploadPaths.has(`${poolId}:${virtualPath}`);
}

export function tryClaimInFlightUploadPath(poolId: number, virtualPath: string, token: string): boolean {
  const key = `${poolId}:${virtualPath}`;
  if (inFlightUploadPaths.has(key)) {
    return false;
  }
  inFlightUploadPaths.set(key, token);
  return true;
}

export function claimInFlightUploadPathForOwner(poolId: number, virtualPath: string, token: string): boolean {
  const key = `${poolId}:${virtualPath}`;
  const current = inFlightUploadPaths.get(key);
  if (current !== undefined && current !== token) {
    return false;
  }
  inFlightUploadPaths.set(key, token);
  return true;
}

export function releaseInFlightUploadPath(poolId: number, virtualPath: string, token: string): void {
  const key = `${poolId}:${virtualPath}`;
  if (inFlightUploadPaths.get(key) === token) {
    inFlightUploadPaths.delete(key);
  }
}

export function getInFlightUploadPathsSnapshot(): string[] {
  return Array.from(inFlightUploadPaths.keys()).sort();
}

export function resetInFlightUploadPathsForTests(): void {
  inFlightUploadPaths.clear();
}

export function getPendingAppPropertyDriveIdsSnapshot(): string[] {
  return Array.from(pendingAppPropertyDriveIds);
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

type SqliteStatement = Database.Statement<unknown[], unknown>;

let _insertFolderStmt: SqliteStatement | null = null;
export function getInsertFolderStmt(): SqliteStatement {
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
  run(...args: unknown[]): Database.RunResult {
    return getInsertFolderStmt().run(...args);
  },
};

let _upsertFileStmt: SqliteStatement | null = null;
export function getUpsertFileStmt(): SqliteStatement {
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
  run(...args: unknown[]): Database.RunResult {
    return getUpsertFileStmt().run(...args);
  },
};

let _deleteFileStmt: SqliteStatement | null = null;
export function getDeleteFileStmt(): SqliteStatement {
  if (!_deleteFileStmt) {
    _deleteFileStmt = sqlite.prepare(`
      DELETE FROM files WHERE drive_file_id = ? AND account_id = ?
    `);
  }
  return _deleteFileStmt;
}

export const deleteFileStmt = {
  run(...args: unknown[]): Database.RunResult {
    return getDeleteFileStmt().run(...args);
  },
};

let _trashFileStmt: SqliteStatement | null = null;
export function getTrashFileStmt(): SqliteStatement {
  if (!_trashFileStmt) {
    _trashFileStmt = sqlite.prepare(`
      UPDATE files SET is_trashed = 1, trashed_at = unixepoch(), updated_at = unixepoch()
      WHERE drive_file_id = ? AND account_id = ?
    `);
  }
  return _trashFileStmt;
}

export const trashFileStmt = {
  run(...args: unknown[]): Database.RunResult {
    return getTrashFileStmt().run(...args);
  },
};

let _selectFileByPathStmt: SqliteStatement | null = null;
function getSelectFileByPathStmt(): SqliteStatement {
  if (!_selectFileByPathStmt) {
    _selectFileByPathStmt = sqlite.prepare(
      'SELECT id, account_id, drive_file_id, is_trashed FROM files WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
    );
  }
  return _selectFileByPathStmt;
}

type FileByDriveIdStatement = Database.Statement<
  [poolId: number, accountId: string, driveFileId: string],
  { id: string; virtual_path: string; account_id: string; is_trashed: number }
>;

let _selectFileByDriveIdStmt: FileByDriveIdStatement | null = null;
export function getSelectFileByDriveIdStmt(): FileByDriveIdStatement {
  if (!_selectFileByDriveIdStmt) {
    _selectFileByDriveIdStmt = sqlite.prepare(
      'SELECT id, virtual_path, account_id, is_trashed FROM files WHERE +pool_id = ? AND account_id = ? AND drive_file_id = ? LIMIT 1'
    );
  }
  return _selectFileByDriveIdStmt;
}

type ActiveFileInFolderSubtreeStatement = Database.Statement<
  [{ poolId: number; folderId: string; lower: string; upper: string }],
  { present: number }
>;

let _hasActiveFileInFolderSubtreeStmt: ActiveFileInFolderSubtreeStatement | null = null;
export function getHasActiveFileInFolderSubtreeStmt(): ActiveFileInFolderSubtreeStatement {
  if (!_hasActiveFileInFolderSubtreeStmt) {
    _hasActiveFileInFolderSubtreeStmt = sqlite.prepare(`
      SELECT 1 AS present FROM files
      WHERE folder_id = @folderId AND +pool_id = @poolId AND is_trashed = 0
      UNION ALL
      SELECT 1 AS present FROM files
      WHERE pool_id = @poolId AND is_trashed = 0
        AND virtual_path >= @lower AND virtual_path < @upper
      LIMIT 1
    `);
  }
  return _hasActiveFileInFolderSubtreeStmt;
}

let _updateTrashedPathStmt: SqliteStatement | null = null;
function getUpdateTrashedPathStmt(): SqliteStatement {
  if (!_updateTrashedPathStmt) {
    _updateTrashedPathStmt = sqlite.prepare('UPDATE files SET virtual_path = ? WHERE id = ?');
  }
  return _updateTrashedPathStmt;
}

let _selectFileByIdStmt: SqliteStatement | null = null;
function getSelectFileByIdStmt(): SqliteStatement {
  if (!_selectFileByIdStmt) {
    _selectFileByIdStmt = sqlite.prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1');
  }
  return _selectFileByIdStmt;
}

let _updateMovedFileStmt: SqliteStatement | null = null;
function getUpdateMovedFileStmt(): SqliteStatement {
  if (!_updateMovedFileStmt) {
    _updateMovedFileStmt = sqlite.prepare('UPDATE files SET virtual_path = ?, folder_id = ? WHERE id = ?');
  }
  return _updateMovedFileStmt;
}

let _deletePendingDriveSyncStmt: SqliteStatement | null = null;
export function getDeletePendingDriveSyncStmt(): SqliteStatement {
  if (!_deletePendingDriveSyncStmt) {
    _deletePendingDriveSyncStmt = sqlite.prepare(
      'DELETE FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?'
    );
  }
  return _deletePendingDriveSyncStmt;
}

export function deletePendingDriveSyncRow(accountId: string, driveFileId: string): void {
  if (sqlite.open) {
    getDeletePendingDriveSyncStmt().run(accountId, driveFileId);
  }
}

let _selectFolderExistsStmt: SqliteStatement | null = null;
export function getSelectFolderExistsStmt(): SqliteStatement {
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
  const folderId =
    candidateFolderId && (!f.isTrashed || Boolean(getSelectFolderExistsStmt().get(candidateFolderId)))
      ? candidateFolderId
      : null;

  const existingAtPath = getSelectFileByPathStmt().get(poolId, f.virtualPath) as
    | { id: string; account_id: string; drive_file_id: string; is_trashed: number }
    | undefined;

  const existingByDriveId = getSelectFileByDriveIdStmt().get(poolId, f.accountId, f.driveFileId);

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

export function resetLocalIndexStateForTests(): void {
  pendingAppPropertyDriveIds.clear();
  activeMutationLocks.clear();
  activeKeptRefCounts.clear();
  inFlightMetadataStamps.clear();
  inFlightUploadPaths.clear();
  _insertFolderStmt = null;
  _upsertFileStmt = null;
  _deleteFileStmt = null;
  _trashFileStmt = null;
  _selectFileByPathStmt = null;
  _selectFileByDriveIdStmt = null;
  _hasActiveFileInFolderSubtreeStmt = null;
  _updateTrashedPathStmt = null;
  _selectFileByIdStmt = null;
  _updateMovedFileStmt = null;
  _deletePendingDriveSyncStmt = null;
  _selectFolderExistsStmt = null;
}
