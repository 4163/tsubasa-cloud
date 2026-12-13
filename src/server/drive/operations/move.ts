import path from 'node:path';
import { sqlite, buildDirectoryPrefixBounds, bumpPoolRevision } from '../../db/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { ItemConflictError, MoveConflictError, type MoveConflictMode } from '../core/errors.js';
import { markAccountQuotaDecreased } from '../core/client.js';
import { ensureLocalFolderPath, formatFolderId } from '../core/localIndex.js';
import { enqueueDriveOutbox } from '../outbox/worker.js';
import type {
  EnqueueOutboxEntry,
  FileDeleteOutboxPayload,
  FileMoveOutboxPayload,
  FolderMergeAccountOutboxPayload,
  FolderMoveAccountOutboxPayload,
} from '../outbox/queue.js';
import { invalidatePooledStorageOverview } from '../../storage/index.js';
import {
  assertFolderPathNotOccupiedByFile,
  displaceTrashedFileAtPath,
  enqueuePoolAccountOutbox,
  getStmts,
  type DescendantFileRow,
  type DescendantFolderRow,
  type MoveItemInput,
} from './db.js';
import {
  allocateKeepBothMovePath,
  planMoveItems,
  type MoveResult,
  type PlannedFileMove,
} from './movePlan.js';

export async function moveItems(
  items: MoveItemInput[],
  targetFolderPath: string,
  poolId = 1,
  conflictMode: MoveConflictMode = 'reject',
  mergeIntoTarget = false
): Promise<MoveResult[]> {
  const destFolder = normalizeVirtualPath(targetFolderPath);
  assertFolderPathNotOccupiedByFile(destFolder, poolId);
  const stmts = getStmts();

  const plan = await planMoveItems(items, destFolder, poolId, conflictMode, mergeIntoTarget);

  if (conflictMode === 'reject' && plan.conflicts.length > 0) {
    throw new MoveConflictError(plan.conflicts, plan.cleanCount);
  }

  const hasDestFolderChanges =
    plan.plannedOps.length > 0 || plan.overwriteTargets.size > 0;

  if (hasDestFolderChanges) {
    const accountsWithOverwrites = new Set<string>();
    const selectLiveFileById = sqlite.prepare(
      'SELECT id, virtual_path, name, size_bytes, account_id, drive_file_id, updated_at FROM files WHERE id = ? AND pool_id = ? LIMIT 1'
    );
    const selectLiveActiveFileAtPath = sqlite.prepare(
      'SELECT id, account_id, drive_file_id, size_bytes, updated_at FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
    );
    const selectLiveFolderAtPath = sqlite.prepare(
      'SELECT id FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
    );
    const selectLiveFolderById = sqlite.prepare(
      'SELECT id, virtual_path FROM folders WHERE id = ? AND pool_id = ? LIMIT 1'
    );

    sqlite.transaction(() => {
      sqlite.pragma('defer_foreign_keys = ON');
      assertFolderPathNotOccupiedByFile(destFolder, poolId);
      if (destFolder !== '/') {
        ensureLocalFolderPath(destFolder, poolId);
      }

      const outboxEntries: EnqueueOutboxEntry[] = [];

      // Permanently delete overwritten destination files first so Drive deletes precede incoming moves.
      for (const target of plan.overwriteTargets.values()) {
        const liveTarget = selectLiveFileById.get(target.id, poolId) as
          | { id: string; account_id: string; drive_file_id: string; size_bytes: number }
          | undefined;
        if (!liveTarget) {
          continue;
        }
        stmts.deleteFileById.run(liveTarget.id);
        stmts.decrementAccountQuotaUsed.run(liveTarget.size_bytes, liveTarget.account_id);
        accountsWithOverwrites.add(liveTarget.account_id);
        outboxEntries.push({
          accountId: liveTarget.account_id,
          poolId,
          opType: 'file_delete',
          driveFileId: liveTarget.drive_file_id,
          payload: {
            fileId: liveTarget.id,
            driveFileId: liveTarget.drive_file_id,
          } satisfies FileDeleteOutboxPayload,
        });
      }

      const updateResultPath = (fileId: string, newPath: string, skipped?: boolean) => {
        const res = plan.results.find((r) => r.kind === 'file' && r.id === fileId);
        if (!res) return;
        res.newPath = newPath;
        if (skipped !== undefined) {
          res.skipped = skipped;
        }
      };

      const commitFileMove = (op: PlannedFileMove): 'committed' | 'skipped' => {
        const liveSource = selectLiveFileById.get(op.fileId, poolId) as
          | {
              id: string;
              virtual_path: string;
              name: string;
              size_bytes: number;
              account_id: string;
              drive_file_id: string;
              updated_at: number;
            }
          | undefined;
        if (!liveSource || liveSource.virtual_path !== op.oldVirtualPath) {
          throw new ItemConflictError(
            `Source file "${op.oldVirtualPath}" was concurrently modified or moved`
          );
        }

        if (selectLiveFolderAtPath.get(poolId, op.newVirtualPath)) {
          throw new ItemConflictError(
            `A folder already exists at destination path "${op.newVirtualPath}"`
          );
        }

        const liveDest = selectLiveActiveFileAtPath.get(poolId, op.newVirtualPath) as
          | {
              id: string;
              account_id: string;
              drive_file_id: string;
              size_bytes: number;
              updated_at: number;
            }
          | undefined;

        if (liveDest && liveDest.id !== op.fileId) {
          if (conflictMode === 'reject') {
            throw new MoveConflictError(
              [
                {
                  sourceFileId: op.fileId,
                  sourcePath: op.oldVirtualPath,
                  sourceName: op.newName,
                  sourceSizeBytes: liveSource.size_bytes,
                  sourceUpdatedAt: liveSource.updated_at,
                  destPath: op.newVirtualPath,
                  existingFileId: liveDest.id,
                  existingSizeBytes: liveDest.size_bytes,
                  existingUpdatedAt: liveDest.updated_at,
                  canOverwrite: true,
                },
              ],
              0
            );
          }
          if (conflictMode === 'skip') {
            updateResultPath(op.fileId, op.oldVirtualPath, true);
            return 'skipped';
          }
          if (conflictMode === 'keep_both') {
            const keepBothPath = allocateKeepBothMovePath(
              poolId,
              op.destFolder,
              op.newName,
              new Set(),
              new Set()
            );
            const keepBothName = path.posix.basename(keepBothPath);
            const parentDir = path.posix.dirname(keepBothPath);
            op.newVirtualPath = keepBothPath;
            op.newName = keepBothName;
            op.renameOnDrive = true;
            op.destFolder = parentDir === '.' ? '/' : parentDir;
            op.folderId =
              parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);
            updateResultPath(op.fileId, keepBothPath);
          } else {
            // overwrite concurrently created file
            stmts.deleteFileById.run(liveDest.id);
            stmts.decrementAccountQuotaUsed.run(liveDest.size_bytes, liveDest.account_id);
            accountsWithOverwrites.add(liveDest.account_id);
            outboxEntries.push({
              accountId: liveDest.account_id,
              poolId,
              opType: 'file_delete',
              driveFileId: liveDest.drive_file_id,
              payload: {
                fileId: liveDest.id,
                driveFileId: liveDest.drive_file_id,
              } satisfies FileDeleteOutboxPayload,
            });
          }
        }

        if (op.destFolder !== '/' && op.destFolder !== '.') {
          assertFolderPathNotOccupiedByFile(op.destFolder, poolId);
          ensureLocalFolderPath(op.destFolder, poolId);
        }
        displaceTrashedFileAtPath(poolId, op.newVirtualPath, { excludeFileId: op.fileId });
        stmts.updateMovedOrRenamedFile.run(op.newName, op.newVirtualPath, op.folderId, op.fileId);
        return 'committed';
      };

      for (const op of plan.plannedOps) {
        if (op.kind === 'file') {
          const outcome = commitFileMove(op);
          if (outcome === 'skipped') {
            continue;
          }
          outboxEntries.push({
            accountId: op.accountId,
            poolId,
            opType: 'file_move',
            driveFileId: op.driveFileId,
            payload: {
              fileId: op.fileId,
              driveFileId: op.driveFileId,
              oldVirtualPath: op.oldVirtualPath,
              sourceFolder: op.sourceFolder,
              newVirtualPath: op.newVirtualPath,
              destFolder: op.destFolder,
              wasTrashed: op.wasTrashed,
              ...(op.renameOnDrive ? { newName: op.newName } : {}),
            } satisfies FileMoveOutboxPayload,
          });
        } else if (op.kind === 'folder') {
          const liveFolder = selectLiveFolderById.get(op.folderId, poolId) as
            | { id: string; virtual_path: string }
            | undefined;
          if (!liveFolder || liveFolder.virtual_path !== op.oldFolderPath) {
            throw new ItemConflictError(
              `Source folder "${op.oldFolderPath}" was concurrently modified or moved`
            );
          }
          if (
            selectLiveFolderAtPath.get(poolId, op.newFolderPath) ||
            selectLiveActiveFileAtPath.get(poolId, op.newFolderPath)
          ) {
            throw new ItemConflictError(
              `Destination path "${op.newFolderPath}" is now occupied`
            );
          }

          // Re-read descendants inside the immediate transaction so concurrently added items move atomically.
          const oldBounds = buildDirectoryPrefixBounds(op.oldFolderPath);
          const liveDescendantFolders = stmts.selectDescendantFolders.all(
            poolId,
            oldBounds.lower,
            oldBounds.upper
          ) as DescendantFolderRow[];
          const liveDescendantFiles = stmts.selectDescendantFiles.all(
            poolId,
            oldBounds.lower,
            oldBounds.upper,
            formatFolderId(poolId, op.oldFolderPath)
          ) as DescendantFileRow[];

          stmts.updateFolderMove.run(op.newFolderId, op.newFolderPath, op.parentId, op.folderId);

          for (const sub of liveDescendantFolders) {
            const subNewPath = op.newFolderPath + sub.virtual_path.slice(op.oldFolderPath.length);
            if (selectLiveActiveFileAtPath.get(poolId, subNewPath)) {
              throw new ItemConflictError(`Destination path "${subNewPath}" is occupied by a file`);
            }
            const subParent = path.posix.dirname(subNewPath);
            const subParentId = subParent === '/' ? null : formatFolderId(poolId, subParent);
            const subNewId = formatFolderId(poolId, subNewPath);
            stmts.updateFolderMove.run(subNewId, subNewPath, subParentId, sub.id);
          }

          const filesByAccount = new Map<
            string,
            Array<{ id: string; driveFileId: string; newVirtualPath: string }>
          >();

          for (const f of liveDescendantFiles) {
            const fileNewPath = f.virtual_path.startsWith(op.oldFolderPath + '/')
              ? op.newFolderPath + f.virtual_path.slice(op.oldFolderPath.length)
              : path.posix.join(op.newFolderPath, f.name);
            if (!f.is_trashed) {
              const blockingFile = selectLiveActiveFileAtPath.get(poolId, fileNewPath) as
                | { id: string }
                | undefined;
              if ((blockingFile && blockingFile.id !== f.id) || selectLiveFolderAtPath.get(poolId, fileNewPath)) {
                throw new ItemConflictError(`Destination path "${fileNewPath}" is now occupied`);
              }
            }
            const fileParent = path.posix.dirname(fileNewPath);
            const fileParentId = fileParent === '/' ? null : formatFolderId(poolId, fileParent);
            displaceTrashedFileAtPath(poolId, fileNewPath, { excludeFileId: f.id });
            stmts.updateDescendantFilePath.run(fileNewPath, fileParentId, f.id);

            if (!f.is_trashed) {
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
          }

          enqueuePoolAccountOutbox(
            poolId,
            'folder_move_account',
            filesByAccount,
            (filesForAccount): FolderMoveAccountOutboxPayload => ({
              oldFolderPath: op.oldFolderPath,
              newFolderPath: op.newFolderPath,
              destFolder,
              files: filesForAccount,
            }),
            outboxEntries
          );
        } else {
          for (const destPath of op.destFolderPathsToEnsure) {
            assertFolderPathNotOccupiedByFile(destPath, poolId);
            ensureLocalFolderPath(destPath, poolId);
          }

          const filesByAccount = new Map<
            string,
            Array<{
              id: string;
              driveFileId: string;
              newVirtualPath: string;
              destFolder: string;
              wasTrashed: boolean;
              newName?: string;
            }>
          >();

          for (const fm of op.fileMoves) {
            const outcome = commitFileMove(fm);
            if (outcome === 'skipped') {
              continue;
            }
            let list = filesByAccount.get(fm.accountId);
            if (!list) {
              list = [];
              filesByAccount.set(fm.accountId, list);
            }
            list.push({
              id: fm.fileId,
              driveFileId: fm.driveFileId,
              newVirtualPath: fm.newVirtualPath,
              destFolder: fm.destFolder,
              wasTrashed: fm.wasTrashed,
              ...(fm.renameOnDrive ? { newName: fm.newName } : {}),
            });
          }

          for (const tf of op.trashedFileMoves) {
            if (tf.destFolder !== '/' && tf.destFolder !== '.') {
              assertFolderPathNotOccupiedByFile(tf.destFolder, poolId);
              ensureLocalFolderPath(tf.destFolder, poolId);
            }
            let finalPath = tf.newVirtualPath;
            const existing = stmts.selectFileIdByPath.get(poolId, finalPath) as
              | { id: string }
              | undefined;
            if (existing && existing.id !== tf.fileId) {
              finalPath = `${tf.newVirtualPath}.trashed-${Date.now()}-${tf.fileId.slice(0, 8)}`;
            }
            stmts.updateDescendantFilePath.run(finalPath, tf.folderId, tf.fileId);

            let list = filesByAccount.get(tf.accountId);
            if (!list) {
              list = [];
              filesByAccount.set(tf.accountId, list);
            }
            list.push({
              id: tf.fileId,
              driveFileId: tf.driveFileId,
              newVirtualPath: finalPath,
              destFolder: tf.destFolder,
              wasTrashed: false,
            });
          }

          // Delete source folders bottom-up only if zero active or trashed files remain under them.
          const sortedSourceFolders = [...op.sourceFolderIdsAndPaths].sort(
            (a, b) => b.oldPath.length - a.oldPath.length
          );
          const prunedSourcePaths: string[] = [];
          for (const sf of sortedSourceFolders) {
            const bounds = buildDirectoryPrefixBounds(sf.oldPath);
            const row = stmts.countAllFilesInSubtree.get(
              poolId,
              bounds.lower,
              bounds.upper,
              sf.id
            ) as { cnt: number } | undefined;
            if ((row?.cnt ?? 0) === 0) {
              stmts.deleteFolderById.run(sf.id);
              prunedSourcePaths.push(sf.oldPath);
            }
          }

          enqueuePoolAccountOutbox(
            poolId,
            'folder_merge_account',
            filesByAccount,
            (filesForAccount): FolderMergeAccountOutboxPayload => ({
              oldFolderPath: op.oldFolderPath,
              sourceFolderPathsToPrune: prunedSourcePaths,
              ensuredFolderPaths: op.destFolderPathsToEnsure,
              files: filesForAccount,
            }),
            outboxEntries
          );
        }
      }

      enqueueDriveOutbox(outboxEntries);
    }).immediate();

    for (const accountId of accountsWithOverwrites) {
      markAccountQuotaDecreased(accountId);
    }
    if (accountsWithOverwrites.size > 0) {
      invalidatePooledStorageOverview(poolId);
    }
    bumpPoolRevision(poolId);
  }

  return plan.results;
}
