import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AccountPoolMovePlan,
  AccountPoolMovePlanItem,
  BatchAccountPoolMovePlan,
} from '../../../shared/domainTypes.js';
import { buildDirectoryPrefixBounds, bumpPoolRevision, sqlite } from '../../db/index.js';
import { hasDriveFolderPathInSubtrees, setDriveFolderPath } from '../../db/driveFolderPaths.js';
import {
  getInFlightAccountReservation,
  invalidatePooledStorageOverview,
  MAX_SINGLE_FILE_BYTES,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { runWithAccountSyncLock } from '../core/accountSync.js';
import { authPool } from '../core/auth.js';
import { getDriveClient } from '../core/client.js';
import { AccountPoolLockedError, evaluateFileContentMatch, ItemNotFoundError } from '../core/errors.js';
import {
  extractFolderPaths,
  formatFolderId,
  getInFlightUploadPathsSnapshot,
  insertFolderStmt,
  pendingAppPropertyDriveIds,
} from '../core/localIndex.js';
import { getPoolMetaSnapshot, isSharePoolId } from '../core/poolRegistry.js';
import {
  listPoolRootFolders,
  renamePoolRootFolder,
  resolveRemoteFolderTree,
  scanMirroredFiles,
} from '../core/remoteTree.js';
import { invalidateDiscrepancyCache } from '../discrepancies/cache.js';
import { drainOutboxForAccount, type FolderPruneAccountOutboxPayload } from '../outbox/queue.js';
import { enqueueDriveOutbox } from '../outbox/worker.js';

interface IndexedFile {
  id: string;
  poolId: number;
  driveFileId: string;
  virtualPath: string;
  sizeBytes: number;
  hash: string | null;
  isTrashed: number;
}

function readFiles(accountId: string) {
  return sqlite.prepare(`
    SELECT id, pool_id AS poolId, drive_file_id AS driveFileId, virtual_path AS virtualPath,
           size_bytes AS sizeBytes, hash, is_trashed AS isTrashed
    FROM files WHERE account_id = ? ORDER BY id
  `).all(accountId) as IndexedFile[];
}

function checkAccount(accountId: string, targetPoolId: number, files: IndexedFile[]) {
  const account = sqlite.prepare(`
    SELECT pool_id AS poolId, root_folder_id AS rootFolderId, sync_state AS syncState
    FROM accounts WHERE id = ?
  `).get(accountId) as { poolId: number; rootFolderId: string | null; syncState: string } | undefined;
  let authRecord = authPool.getRecord(accountId);
  if (!account && !authRecord) {
    authPool.ensureScanned();
    authRecord = authPool.getRecord(accountId);
  }
  if (!account) {
    if (!authRecord) throw new ItemNotFoundError('Account not found.');
    const preferredPoolId = authPool.getPreferredPool(accountId) ?? 1;
    if (isSharePoolId(preferredPoolId) || isSharePoolId(targetPoolId)) {
      throw new AccountPoolLockedError('Moving an account with files requires two standard pools. The Share Pool is excluded.');
    }
    if (!getPoolMetaSnapshot(targetPoolId)) throw new ItemNotFoundError('Destination pool not found.');
    throw new AccountPoolLockedError('Authorize and sync this account before moving it with files.');
  }
  if (isSharePoolId(account.poolId) || isSharePoolId(targetPoolId)) {
    throw new AccountPoolLockedError('Moving an account with files requires two standard pools. The Share Pool is excluded.');
  }
  const target = getPoolMetaSnapshot(targetPoolId);
  if (!target) throw new ItemNotFoundError('Destination pool not found.');
  if (!authRecord?.authorized || !account.rootFolderId) {
    throw new AccountPoolLockedError('Authorize and sync this account before moving it with files.');
  }
  if (account.syncState !== 'idle' || files.some((file) => file.poolId !== account.poolId)) {
    throw new AccountPoolLockedError('Finish syncing this account before moving it.');
  }
  const pending = sqlite.prepare(`
    SELECT 1 FROM drive_outbox WHERE account_id = ?
    UNION ALL SELECT 1 FROM pending_drive_sync WHERE account_id = ? LIMIT 1
  `).get(accountId, accountId);
  if (pending || files.some((file) => pendingAppPropertyDriveIds.has(file.driveFileId))) {
    throw new AccountPoolLockedError('Resolve pending or failed Drive outbox operations before moving this account.');
  }
  const transfer = sqlite.prepare(`
    SELECT 1 FROM transfer_jobs j WHERE j.status IN ('pending', 'running', 'paused')
      AND (j.account_id = ? OR EXISTS (
        SELECT 1 FROM transfer_job_items i WHERE i.job_id = j.id
          AND (i.source_account_id = ? OR i.target_account_id = ?)
      )) LIMIT 1
  `).get(accountId, accountId, accountId);
  if (transfer) {
    throw new AccountPoolLockedError('Finish or cancel active transfers and paused jobs before moving this account.');
  }
  const uploading = getInFlightUploadPathsSnapshot().some(
    (key) => key.startsWith(`${account.poolId}:`) || key.startsWith(`${targetPoolId}:`)
  );
  if (uploading || getInFlightAccountReservation(accountId)) {
    throw new AccountPoolLockedError('Wait for in-flight uploads and storage reservations to finish before moving this account.');
  }
  return { poolId: account.poolId, rootFolderId: account.rootFolderId, target };
}

function checkPaths(targetPoolId: number, files: IndexedFile[], folders: Set<string>) {
  const conflict = sqlite.prepare(`
    SELECT 1 FROM files WHERE pool_id = @targetPoolId AND virtual_path = @virtualPath
    UNION ALL SELECT 1 FROM folders WHERE pool_id = @targetPoolId AND virtual_path = @virtualPath
    UNION ALL SELECT 1 FROM files WHERE pool_id = @targetPoolId AND virtual_path >= @lower AND virtual_path < @upper
    LIMIT 1
  `);
  for (const { virtualPath } of files) {
    if (folders.has(virtualPath) || conflict.get({ targetPoolId, virtualPath, ...buildDirectoryPrefixBounds(virtualPath) })) {
      throw new AccountPoolLockedError(`Path conflict at ${virtualPath}. Check files, folders and trash in the destination pool.`);
    }
  }
  const occupied = sqlite.prepare('SELECT 1 FROM files WHERE pool_id = ? AND virtual_path = ?');
  for (const folder of folders) {
    if (occupied.get(targetPoolId, folder)) {
      throw new AccountPoolLockedError(`A file in the destination pool blocks the folder ${folder}. Rename it before moving.`);
    }
  }
}

async function inspectDrive(
  accountId: string,
  poolId: number,
  rootFolderId: string,
  targetPoolId: number,
  files: IndexedFile[]
) {
  const drive = getDriveClient(accountId);
  const roots = await listPoolRootFolders(drive);
  const root = roots.find((folder) => folder.id === rootFolderId);
  if (!root || (root.poolId !== poolId && root.poolId !== targetPoolId)) {
    throw new AccountPoolLockedError('The Drive root has changed. Sync this account and check its pool folder.');
  }
  if (roots.some((folder) => folder.poolId === targetPoolId && folder.id !== rootFolderId)) {
    throw new AccountPoolLockedError('A different Drive root already exists for the destination pool on this account.');
  }
  const tree = await resolveRemoteFolderTree(drive, rootFolderId);
  const remaining = new Map(files.map((file) => [file.driveFileId, file]));
  await scanMirroredFiles(drive, tree.folderIds, (item) => {
    const file = item.id && remaining.get(item.id);
    const parent = item.parents?.map((id) => tree.folderPathById.get(id)).find(Boolean);
    const remotePath = parent && item.name ? normalizeVirtualPath(`${parent}/${item.name}`) : null;
    if (file && file.isTrashed && item.trashed && remotePath && file.virtualPath !== remotePath) {
      throw new AccountPoolLockedError(
        `Trashed file ${file.virtualPath} has a different path on Drive. Use "tsubasa trash restore ${file.id}" to give it a unique path before retrying.`
      );
    }
    const size = Number(item.size ?? 0);
    if (
      !file || file.virtualPath !== remotePath ||
      item.appProperties?.tsubasa_managed !== 'true' ||
      (item.appProperties.tsubasa_virtual_id || item.id) !== file.id ||
      Boolean(item.trashed) !== Boolean(file.isTrashed) ||
      size > MAX_SINGLE_FILE_BYTES ||
      evaluateFileContentMatch(size, [item.md5Checksum, item.sha256Checksum], file.sizeBytes, file.hash) === 'different'
    ) {
      throw new AccountPoolLockedError('Resolve unindexed or changed files on Drive before moving this account.');
    }
    remaining.delete(file.driveFileId);
  });
  if (remaining.size) {
    throw new AccountPoolLockedError('Some indexed files are missing from the Drive root. Sync this account before moving it.');
  }
  return tree;
}

function rebindFiles(targetPoolId: number, files: IndexedFile[], folders: Set<string>) {
  const existing = sqlite.prepare('SELECT id FROM folders WHERE pool_id = ? AND virtual_path = ?').pluck();
  const ids = new Map<string, string>();
  for (const folder of Array.from(folders).sort()) {
    const id = existing.get(targetPoolId, folder) as string | undefined;
    const folderId = id ?? formatFolderId(targetPoolId, folder);
    if (!id) {
      const parentId = ids.get(path.posix.dirname(folder)) ?? null;
      insertFolderStmt.run(folderId, targetPoolId, folder, path.posix.basename(folder), parentId);
    }
    ids.set(folder, folderId);
  }
  const update = sqlite.prepare('UPDATE files SET pool_id = ?, folder_id = ? WHERE id = ?');
  for (const file of files) {
    update.run(targetPoolId, ids.get(path.posix.dirname(file.virtualPath)) ?? null, file.id);
  }
}

function pruneSourcePoolFolders(sourcePoolId: number, movedFolders: Set<string>) {
  const candidates = Array.from(movedFolders)
    .filter((folderPath) => folderPath !== '/')
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  if (candidates.length === 0) return;

  const hasRemainingFile = sqlite.prepare(`
    SELECT 1 FROM files
    WHERE pool_id = ? AND ((virtual_path >= ? AND virtual_path < ?) OR folder_id = ?)
    LIMIT 1
  `);
  const hasRemainingSubfolder = sqlite.prepare(`
    SELECT 1 FROM folders
    WHERE pool_id = ? AND virtual_path >= ? AND virtual_path < ?
    LIMIT 1
  `);
  const deleteFolder = sqlite.prepare('DELETE FROM folders WHERE pool_id = ? AND virtual_path = ?');

  const pruned: string[] = [];
  for (const folderPath of candidates) {
    const { lower, upper } = buildDirectoryPrefixBounds(folderPath);
    const folderId = formatFolderId(sourcePoolId, folderPath);
    if (hasRemainingFile.get(sourcePoolId, lower, upper, folderId)) continue;
    if (hasRemainingSubfolder.get(sourcePoolId, lower, upper)) continue;
    const result = deleteFolder.run(sourcePoolId, folderPath);
    if (result.changes > 0) {
      pruned.push(folderPath);
    }
  }

  if (pruned.length === 0) return;

  const remainingAccounts = sqlite.prepare(`
    SELECT id, root_folder_id AS rootFolderId
    FROM accounts
    WHERE pool_id = ? AND root_folder_id IS NOT NULL
    ORDER BY id ASC
  `).all(sourcePoolId) as Array<{ id: string; rootFolderId: string }>;

  const outboxEntries = remainingAccounts
    .filter((acc) => hasDriveFolderPathInSubtrees(acc.id, acc.rootFolderId, pruned))
    .map((acc) => ({
      accountId: acc.id,
      poolId: sourcePoolId,
      opType: 'folder_prune_account' as const,
      payload: {
        sourceFolderPathsToPrune: pruned,
      } satisfies FolderPruneAccountOutboxPayload,
    }));

  if (outboxEntries.length > 0) {
    enqueueDriveOutbox(outboxEntries);
  }
}

async function drainPendingFolderPrunesForAccount(accountId: string) {
  const rows = sqlite.prepare(`
    SELECT op_type AS opType, status
    FROM drive_outbox
    WHERE account_id = ?
  `).all(accountId) as Array<{ opType: string; status: string }>;
  if (rows.length === 0) return;
  const onlyActiveFolderPrunes = rows.every(
    (row) => row.opType === 'folder_prune_account' && (row.status === 'pending' || row.status === 'processing')
  );
  if (!onlyActiveFolderPrunes) return;
  try {
    await drainOutboxForAccount(accountId);
  } catch {}
}

async function prepareMove(accountId: string, targetPoolId: number, files: IndexedFile[]) {
  const snapshot = checkAccount(accountId, targetPoolId, files);
  const { poolId, rootFolderId } = snapshot;
  if (poolId === targetPoolId) {
    return { poolId, rootFolderId, folders: new Set<string>(), commit: async () => {} };
  }
  const folders = new Set(files.flatMap((file) => extractFolderPaths(file.virtualPath)));
  checkPaths(targetPoolId, files, folders);
  const tree = await inspectDrive(accountId, poolId, rootFolderId, targetPoolId, files);
  for (const folder of tree.folders) {
    if (!folder.isManaged || folder.virtualPath === '/' || folders.has(folder.virtualPath)) continue;
    folders.add(folder.virtualPath);
    for (const ancestor of extractFolderPaths(folder.virtualPath)) folders.add(ancestor);
  }

  function recheck() {
    if (!isDeepStrictEqual(snapshot, checkAccount(accountId, targetPoolId, files)) ||
        !isDeepStrictEqual(files, readFiles(accountId))) {
      throw new AccountPoolLockedError('The account or destination changed during the move. Retry the command.');
    }
    checkPaths(targetPoolId, files, folders);
  }
  recheck();

  async function commit() {
    const drive = getDriveClient(accountId);
    await renamePoolRootFolder(drive, rootFolderId, targetPoolId);
    try {
      sqlite.transaction(() => {
        recheck();
        sqlite.prepare('UPDATE accounts SET pool_id = ?, updated_at = unixepoch() WHERE id = ?').run(targetPoolId, accountId);
        rebindFiles(targetPoolId, files, folders);
        pruneSourcePoolFolders(poolId, folders);
        for (const [id, folder] of tree.folderPathById) {
          setDriveFolderPath(accountId, rootFolderId, id, folder);
        }
      }).immediate();
    } catch (err) {
      try {
        await renamePoolRootFolder(drive, rootFolderId, poolId);
      } catch {
        throw new AccountPoolLockedError('The catalog stayed in the source pool and Drive could not restore the root name. Retry the move with --with-files.');
      }
      throw err;
    }
    authPool.setPreferredPool(accountId, targetPoolId);
    for (const id of [poolId, targetPoolId]) {
      bumpPoolRevision(id);
      invalidatePooledStorageOverview(id);
    }
    invalidateDiscrepancyCache();
  }
  return { poolId, rootFolderId, folders, commit };
}

function readAccountPoolId(accountId: string): number | null {
  const row = sqlite.prepare('SELECT pool_id AS poolId FROM accounts WHERE id = ?').get(accountId) as
    | { poolId: number }
    | undefined;
  if (row) return row.poolId;
  authPool.ensureScanned();
  return authPool.getRecord(accountId) ? (authPool.getPreferredPool(accountId) ?? 1) : null;
}

function findBatchPathConflict(
  files: IndexedFile[],
  folders: Set<string>,
  claimedFiles: Set<string>,
  claimedFolders: Set<string>
): string | null {
  for (const { virtualPath } of files) {
    if (claimedFiles.has(virtualPath) || claimedFolders.has(virtualPath)) {
      return `Path conflict at ${virtualPath} with another account in this move.`;
    }
  }
  for (const folder of folders) {
    if (claimedFiles.has(folder)) {
      return `A file on another account in this move blocks the folder ${folder}.`;
    }
  }
  return null;
}

function summarize(files: IndexedFile[], blockedReason: string | null): AccountPoolMovePlan {
  return {
    canMove: blockedReason === null,
    blockedReason,
    fileCount: files.length,
    trashedFileCount: files.reduce((count, file) => count + file.isTrashed, 0),
    totalBytes: files.reduce((total, file) => total + file.sizeBytes, 0),
  };
}

export async function planAccountPoolMove(accountId: string, poolId: number): Promise<AccountPoolMovePlan> {
  const files = readFiles(accountId);
  try {
    await prepareMove(accountId, poolId, files);
    return summarize(files, null);
  } catch (err) {
    if (err instanceof AccountPoolLockedError) return summarize(files, err.message);
    throw err;
  }
}

export async function planAccountsPoolMove(
  accountIds: readonly string[],
  poolId: number
): Promise<BatchAccountPoolMovePlan> {
  if (!getPoolMetaSnapshot(poolId)) {
    throw new ItemNotFoundError('Destination pool not found.');
  }

  const claimedFiles = new Set<string>();
  const claimedFolders = new Set<string>();
  const items: AccountPoolMovePlanItem[] = [];

  for (const accountId of accountIds) {
    const files = readFiles(accountId);
    const fromPoolId = readAccountPoolId(accountId);
    try {
      const prepared = await prepareMove(accountId, poolId, files);
      if (prepared.poolId !== poolId) {
        const batchConflict = findBatchPathConflict(files, prepared.folders, claimedFiles, claimedFolders);
        if (batchConflict) {
          items.push({ accountId, fromPoolId, ...summarize(files, batchConflict) });
          continue;
        }
        for (const file of files) claimedFiles.add(file.virtualPath);
        for (const folder of prepared.folders) claimedFolders.add(folder);
      }
      items.push({ accountId, fromPoolId, ...summarize(files, null) });
    } catch (err) {
      if (err instanceof AccountPoolLockedError) {
        items.push({ accountId, fromPoolId, ...summarize(files, err.message) });
        continue;
      }
      throw err;
    }
  }

  const firstBlocked = items.find((item) => !item.canMove);
  return {
    canMove: !firstBlocked,
    blockedReason: firstBlocked?.blockedReason ?? null,
    fileCount: items.reduce((sum, item) => sum + item.fileCount, 0),
    trashedFileCount: items.reduce((sum, item) => sum + item.trashedFileCount, 0),
    totalBytes: items.reduce((sum, item) => sum + item.totalBytes, 0),
    accounts: items,
  };
}

export function moveAccountWithFiles(accountId: string, poolId: number) {
  return runWithAccountSyncLock(accountId, async () => {
    await drainPendingFolderPrunesForAccount(accountId);
    const files = readFiles(accountId);
    const move = await prepareMove(accountId, poolId, files);
    await move.commit();
    return { accountId, poolId, rootFolderId: move.rootFolderId, ...summarize(files, null) };
  });
}
