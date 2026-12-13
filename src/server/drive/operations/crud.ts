import path from 'node:path';
import { db, sqlite, buildDirectoryPrefixBounds, bumpPoolRevision } from '../../db/index.js';
import { files, folders } from '../../db/schema.js';
import { eq, or, and } from 'drizzle-orm';
import { normalizeVirtualPath } from '../../virtualPath.js';
import {
  ItemConflictError,
  ItemNotFoundError,
  validateItemName,
} from '../core/errors.js';
import { ensureLocalFolderPath, formatFolderId } from '../core/localIndex.js';
import { enqueueDriveOutbox } from '../outbox/worker.js';
import type {
  FileRenameOutboxPayload,
  FolderRenameAccountOutboxPayload,
  FolderTrashAccountOutboxPayload,
} from '../outbox/queue.js';
import {
  displaceTrashedFileAtPath,
  enqueuePoolAccountOutbox,
  getStmts,
  type ActiveDescendantFileRow,
  type DescendantFileRow,
  type DescendantFolderRow,
} from './db.js';

export async function renameItem(
  kind: 'file' | 'folder',
  idOrPath: string,
  rawNewName: string,
  poolId = 1
): Promise<{ success: boolean; oldPath: string; newPath: string }> {
  const newName = validateItemName(rawNewName);

  const stmts = getStmts();

  if (kind === 'file') {
    let oldPath = '';
    let newVirtualPath = '';
    let changed = false;

    sqlite.transaction(() => {
      sqlite.pragma('defer_foreign_keys = ON');

      const file = db
        .select()
        .from(files)
        .where(
          and(
            eq(files.poolId, poolId),
            or(eq(files.id, idOrPath), eq(files.virtualPath, idOrPath))
          )
        )
        .get();

      if (!file) {
        throw new ItemNotFoundError(`File not found: ${idOrPath}`);
      }

      oldPath = file.virtualPath;
      const parentDir = path.posix.dirname(file.virtualPath);
      newVirtualPath = normalizeVirtualPath(path.posix.join(parentDir, newName));

      if (newVirtualPath === file.virtualPath) {
        return;
      }

      const existing = db
        .select({ id: files.id })
        .from(files)
        .where(
          and(
            eq(files.poolId, poolId),
            eq(files.virtualPath, newVirtualPath),
            eq(files.isTrashed, false)
          )
        )
        .get();

      if (existing && existing.id !== file.id) {
        throw new ItemConflictError(`A file named "${newName}" already exists in this folder`);
      }

      const collidingFolder = db
        .select({ id: folders.id })
        .from(folders)
        .where(and(eq(folders.poolId, poolId), eq(folders.virtualPath, newVirtualPath)))
        .get();
      if (collidingFolder) {
        throw new ItemConflictError(`A folder named "${newName}" already exists in this directory`);
      }

      const validParentId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);
      if (parentDir !== '/' && parentDir !== '.') {
        ensureLocalFolderPath(parentDir, poolId);
      }

      displaceTrashedFileAtPath(poolId, newVirtualPath, { excludeFileId: file.id });
      stmts.renameSingleFile.run(newName, newVirtualPath, validParentId, file.id);
      enqueueDriveOutbox([
        {
          accountId: file.accountId,
          poolId,
          opType: 'file_rename',
          driveFileId: file.driveFileId,
          payload: {
            fileId: file.id,
            driveFileId: file.driveFileId,
            newName,
            newVirtualPath,
          } satisfies FileRenameOutboxPayload,
        },
      ]);
      changed = true;
    }).immediate();

    if (changed) {
      bumpPoolRevision(poolId);
    }
    return { success: true, oldPath, newPath: newVirtualPath };
  }

  let oldFolderPath = '';
  let newFolderPath = '';
  let changed = false;

  sqlite.transaction(() => {
    sqlite.pragma('defer_foreign_keys = ON');

    const folder = db
      .select()
      .from(folders)
      .where(
        and(
          eq(folders.poolId, poolId),
          or(eq(folders.id, idOrPath), eq(folders.virtualPath, idOrPath))
        )
      )
      .get();

    if (!folder) {
      throw new ItemNotFoundError(`Folder not found: ${idOrPath}`);
    }

    oldFolderPath = folder.virtualPath;
    const parentDir = path.posix.dirname(oldFolderPath);
    newFolderPath = normalizeVirtualPath(path.posix.join(parentDir, newName));

    if (newFolderPath === oldFolderPath) {
      return;
    }

    const existing = db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.poolId, poolId), eq(folders.virtualPath, newFolderPath)))
      .get();

    if (existing && existing.id !== folder.id) {
      throw new ItemConflictError(`A folder named "${newName}" already exists in this directory`);
    }

    const collidingFile = db
      .select({ id: files.id })
      .from(files)
      .where(
        and(
          eq(files.poolId, poolId),
          eq(files.virtualPath, newFolderPath),
          eq(files.isTrashed, false)
        )
      )
      .get();
    if (collidingFile) {
      throw new ItemConflictError(`A file named "${newName}" already exists in this directory`);
    }

    const oldFolderBounds = buildDirectoryPrefixBounds(oldFolderPath);
    const allDescendantFiles = stmts.selectDescendantFiles.all(
      poolId,
      oldFolderBounds.lower,
      oldFolderBounds.upper,
      formatFolderId(poolId, oldFolderPath)
    ) as DescendantFileRow[];

    const allDescendantFolders = stmts.selectDescendantFolders.all(
      poolId,
      oldFolderBounds.lower,
      oldFolderBounds.upper
    ) as DescendantFolderRow[];

    const parentId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);
    const newFolderId = formatFolderId(poolId, newFolderPath);
    stmts.updateFolderRename.run(newFolderId, newFolderPath, newName, parentId, folder.id);

    for (const sub of allDescendantFolders) {
      const subNewPath = newFolderPath + sub.virtual_path.slice(oldFolderPath.length);
      const subParent = path.posix.dirname(subNewPath);
      const subParentId = subParent === '/' ? null : formatFolderId(poolId, subParent);
      const subNewId = formatFolderId(poolId, subNewPath);
      stmts.updateFolderMove.run(subNewId, subNewPath, subParentId, sub.id);
    }

    const filesByAccount = new Map<
      string,
      Array<{ id: string; driveFileId: string; newVirtualPath: string }>
    >();

    for (const f of allDescendantFiles) {
      const fileNewPath = f.virtual_path.startsWith(oldFolderPath + '/')
        ? newFolderPath + f.virtual_path.slice(oldFolderPath.length)
        : path.posix.join(newFolderPath, f.name);
      const fileParent = path.posix.dirname(fileNewPath);
      const fileParentId = fileParent === '/' ? null : formatFolderId(poolId, fileParent);
      displaceTrashedFileAtPath(poolId, fileNewPath, { excludeFileId: f.id });
      stmts.updateDescendantFilePath.run(fileNewPath, fileParentId, f.id);

      let list = filesByAccount.get(f.account_id);
      if (!list) {
        list = [];
        filesByAccount.set(f.account_id, list);
      }
      list.push({
        id: f.id,
        driveFileId: f.drive_file_id,
        newVirtualPath: fileNewPath,
      });
    }

    enqueuePoolAccountOutbox(
      poolId,
      'folder_rename_account',
      filesByAccount,
      (filesForAccount): FolderRenameAccountOutboxPayload => ({
        oldFolderPath,
        newFolderPath,
        newName,
        files: filesForAccount,
      })
    );
    changed = true;
  }).immediate();

  if (changed) {
    bumpPoolRevision(poolId);
  }
  return { success: true, oldPath: oldFolderPath, newPath: newFolderPath };
}

export async function trashFolder(
  virtualPath: string,
  poolId = 1
): Promise<{ trashedFilesCount: number }> {
  const stmts = getStmts();
  const normPath = normalizeVirtualPath(virtualPath);
  const folderId = formatFolderId(poolId, normPath);
  const { lower, upper } = buildDirectoryPrefixBounds(normPath);

  let trashedFilesCount = 0;

  sqlite.transaction(() => {
    const descendantFiles = stmts.selectActiveDescendantFiles.all(
      poolId,
      lower,
      upper,
      folderId
    ) as ActiveDescendantFileRow[];
    trashedFilesCount = descendantFiles.length;

    stmts.trashFilesInFolder.run(poolId, lower, upper, folderId);
    stmts.deleteFoldersInTree.run(poolId, normPath, lower, upper);
    const remainingFiles =
      (stmts.countAllFilesInSubtree.get(poolId, lower, upper, folderId) as { cnt: number } | undefined)?.cnt ?? 0;
    if (remainingFiles === 0) {
      stmts.deleteShareLinksForFolder.run(poolId, normPath);
    }

    const filesByAccount = new Map<string, Array<{ id: string; driveFileId: string }>>();
    for (const f of descendantFiles) {
      let list = filesByAccount.get(f.account_id);
      if (!list) {
        list = [];
        filesByAccount.set(f.account_id, list);
      }
      list.push({
        id: f.id,
        driveFileId: f.drive_file_id,
      });
    }

    enqueuePoolAccountOutbox(
      poolId,
      'folder_trash_account',
      filesByAccount,
      (filesForAccount): FolderTrashAccountOutboxPayload => ({
        normPath,
        files: filesForAccount,
      })
    );
  }).immediate();

  bumpPoolRevision(poolId);
  return { trashedFilesCount };
}
