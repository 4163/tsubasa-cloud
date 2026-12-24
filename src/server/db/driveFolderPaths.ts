import { buildDirectoryPrefixBounds, sqlite } from './index.js';

function prepareFolderPathStatements() {
  const byId = 'account_id = ? AND root_folder_id = ? AND drive_folder_id = ?';
  const subtree = `
    (account_id = @accountId AND root_folder_id = @rootFolderId AND virtual_path = @path)
    OR (account_id = @accountId AND root_folder_id = @rootFolderId
        AND virtual_path >= @lower AND virtual_path < @upper)`;
  return {
    byId: sqlite.prepare(`SELECT virtual_path FROM drive_folder_paths WHERE ${byId}`).pluck(),
    otherIds: sqlite.prepare(`
      SELECT drive_folder_id FROM drive_folder_paths
      WHERE account_id = ? AND root_folder_id = ? AND drive_folder_id != ? AND virtual_path = ?
    `).pluck(),
    remember: sqlite.prepare(`
      INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
      SELECT id, root_folder_id, ?, ? FROM accounts WHERE root_folder_id = ?
      ON CONFLICT(account_id, root_folder_id, drive_folder_id) DO NOTHING
    `),
    set: sqlite.prepare(`
      INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, root_folder_id, drive_folder_id)
      DO UPDATE SET virtual_path = excluded.virtual_path
      WHERE drive_folder_paths.virtual_path != excluded.virtual_path
    `),
    list: sqlite.prepare(`
      SELECT drive_folder_id, virtual_path FROM drive_folder_paths
      WHERE account_id = ? AND root_folder_id = ?
    `).raw(),
    remove: sqlite.prepare(`DELETE FROM drive_folder_paths WHERE ${byId}`),
    removeSubtree: sqlite.prepare(`DELETE FROM drive_folder_paths WHERE ${subtree}`),
    hasSubtree: sqlite.prepare(`SELECT 1 FROM drive_folder_paths WHERE ${subtree} LIMIT 1`),
    moveSubtree: sqlite.prepare(`
      UPDATE drive_folder_paths
      SET virtual_path = @destination || substr(virtual_path, length(@path) + 1)
      WHERE ${subtree}
    `),
  };
}

let statements: ReturnType<typeof prepareFolderPathStatements> | undefined;

function getStatements() {
  return statements ??= prepareFolderPathStatements();
}

export function getDriveFolderPath(
  accountId: string, rootFolderId: string, driveFolderId: string
): string | undefined {
  return getStatements().byId.get(accountId, rootFolderId, driveFolderId) as string | undefined;
}

export function listOtherDriveFolderIds(
  accountId: string, rootFolderId: string, driveFolderId: string, virtualPath: string
): string[] {
  return getStatements().otherIds.all(accountId, rootFolderId, driveFolderId, virtualPath) as string[];
}

export function setDriveFolderPath(
  accountId: string, rootFolderId: string, driveFolderId: string, virtualPath: string
): void {
  getStatements().set.run(accountId, rootFolderId, driveFolderId, virtualPath);
}

export function rememberEnsuredFolder(rootFolderId: string, driveFolderId: string, virtualPath: string): void {
  if (sqlite.open) getStatements().remember.run(driveFolderId, virtualPath, rootFolderId);
}

export function getDriveFolderPaths(accountId: string, rootFolderId: string): Map<string, string> {
  return new Map(getStatements().list.all(accountId, rootFolderId) as Array<[string, string]>);
}

export function deleteDriveFolderPath(accountId: string, rootFolderId: string, driveFolderId: string): void {
  getStatements().remove.run(accountId, rootFolderId, driveFolderId);
}

export function removeDriveFolderSubtree(accountId: string, rootFolderId: string, path: string): void {
  if (path === '/') return;
  getStatements().removeSubtree.run({ accountId, rootFolderId, path, ...buildDirectoryPrefixBounds(path) });
}

export function moveDriveFolderSubtree(
  accountId: string, rootFolderId: string, path: string, destination: string
): void {
  if (path === '/' || path === destination) return;
  getStatements().moveSubtree.run({
    accountId, rootFolderId, path, destination, ...buildDirectoryPrefixBounds(path),
  });
}

export function hasDriveFolderPathInSubtrees(
  accountId: string, rootFolderId: string, virtualPaths: readonly string[]
): boolean {
  const stmt = getStatements().hasSubtree;
  for (const folderPath of virtualPaths) {
    if (folderPath === '/') continue;
    if (stmt.get({ accountId, rootFolderId, path: folderPath, ...buildDirectoryPrefixBounds(folderPath) })) {
      return true;
    }
  }
  return false;
}
