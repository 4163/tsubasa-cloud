import path from 'node:path';
import type { drive_v3 } from 'googleapis';
import { sqlite } from '../../db/index.js';
import {
  deleteDriveFolderPath,
  moveDriveFolderSubtree,
  removeDriveFolderSubtree,
} from '../../db/driveFolderPaths.js';
import {
  getDriveClient,
  markAccountQuotaDecreased,
} from '../core/client.js';
import {
  buildPoolMetaAppProperties,
  buildTsubasaAppProperties,
  getClearedAppPropertiesRequest,
  getClearedPoolMetaAppPropertiesRequest,
} from '../core/appProperties.js';
import { getPoolMetaSnapshot } from '../core/poolRegistry.js';
import { getAccountRootFolderId, resolveRemoteFolderTree } from '../core/remoteTree.js';
import { isDriveNotFoundError, runBoundedConcurrency, withDriveRetry } from '../core/errors.js';
import { clearRemoteFolderCache, ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { normalizeFolderPath } from '../core/pathHelpers.js';
import {
  getStmts,
  insertOutboxEntries,
  claimInlineOutboxEntries,
  releaseInlineOutboxEntries,
  ITEM_BATCH_CONCURRENCY,
  type ClearShareAccountOutboxPayload,
  type FileDeleteOutboxPayload,
  type FileMoveOutboxPayload,
  type FileRenameOutboxPayload,
  type FileRestoreOutboxPayload,
  type FileTrashOutboxPayload,
  type FolderMergeAccountOutboxPayload,
  type FolderMoveAccountOutboxPayload,
  type FolderPruneAccountOutboxPayload,
  type FolderRenameAccountOutboxPayload,
  type FolderTrashAccountOutboxPayload,
  type OutboxRow,
  type PoolMetaSyncOutboxPayload,
} from './queue.js';

export async function deleteRemoteFileIgnoreNotFound(
  drive: ReturnType<typeof getDriveClient>,
  fileId: string
): Promise<void> {
  try {
    await withDriveRetry(() =>
      drive.files.delete({
        fileId,
        supportsAllDrives: false,
      })
    );
  } catch (err) {
    if (!isDriveNotFoundError(err)) {
      throw err;
    }
  }
}

async function trashDriveFileIgnoreNotFound(
  drive: ReturnType<typeof getDriveClient>,
  fileId: string,
  clearAppProperties = false
): Promise<void> {
  try {
    await withDriveRetry(() =>
      drive.files.update({
        fileId,
        requestBody: {
          trashed: true,
          ...(clearAppProperties
            ? { appProperties: getClearedAppPropertiesRequest() }
            : {}),
        },
        supportsAllDrives: false,
      })
    );
  } catch (err) {
    if (!isDriveNotFoundError(err)) {
      throw err;
    }
  }
}

function computeParentDiff(
  currentParents: string[],
  targetParentId: string
): { addParents?: string; removeParents?: string } {
  const hasTarget = currentParents.includes(targetParentId);
  const parentsToRemove = currentParents.filter((parentId) => parentId !== targetParentId);
  return {
    ...(hasTarget ? {} : { addParents: targetParentId }),
    ...(parentsToRemove.length > 0 ? { removeParents: parentsToRemove.join(',') } : {}),
  };
}

async function hasActiveRemoteChildren(
  drive: ReturnType<typeof getDriveClient>,
  folderId: string
): Promise<boolean> {
  try {
    const childRes = await withDriveRetry(() =>
      drive.files.list({
        q: `'${folderId}' in parents and trashed = false`,
        fields: 'files(id)',
        pageSize: 1,
        spaces: 'drive',
        supportsAllDrives: false,
      })
    );
    return (childRes.data.files || []).length > 0;
  } catch (err) {
    if (isDriveNotFoundError(err)) {
      return false;
    }
    throw err;
  }
}

async function partitionDuplicateRemoteFolders(
  drive: ReturnType<typeof getDriveClient>,
  folderIds: string[]
): Promise<{ keepIds: string[]; emptyDuplicateIds: string[] }> {
  if (folderIds.length <= 1) {
    return { keepIds: folderIds, emptyDuplicateIds: [] };
  }

  const nonEmptyIds: string[] = [];
  const emptyIds: string[] = [];
  for (const id of folderIds) {
    if (await hasActiveRemoteChildren(drive, id)) {
      nonEmptyIds.push(id);
    } else {
      emptyIds.push(id);
    }
  }

  if (nonEmptyIds.length > 0) {
    return { keepIds: nonEmptyIds, emptyDuplicateIds: emptyIds };
  }

  return { keepIds: [folderIds[0]], emptyDuplicateIds: folderIds.slice(1) };
}

async function pruneEmptyRemoteFolders(
  drive: ReturnType<typeof getDriveClient>,
  accountId: string,
  rootFolderId: string,
  sourceFolderPathsToPrune: string[],
  excludePaths?: Iterable<string>
): Promise<void> {
  const normalizedRoots = new Set<string>();
  for (const rawPath of sourceFolderPathsToPrune) {
    const normalized = normalizeFolderPath(rawPath);
    if (normalized !== '/') {
      normalizedRoots.add(normalized);
    }
  }
  if (normalizedRoots.size === 0) {
    return;
  }

  const excluded = new Set<string>();
  if (excludePaths) {
    for (const rawPath of excludePaths) {
      excluded.add(normalizeFolderPath(rawPath));
    }
  }

  const tree = await resolveRemoteFolderTree(drive, rootFolderId);
  const candidatePaths = new Set<string>();
  for (const rootPath of normalizedRoots) {
    if (!excluded.has(rootPath)) {
      candidatePaths.add(rootPath);
    }
  }
  for (const folder of tree.folders) {
    const folderPath = normalizeFolderPath(folder.virtualPath);
    if (excluded.has(folderPath)) {
      continue;
    }
    for (const rootPath of normalizedRoots) {
      if (folderPath === rootPath || folderPath.startsWith(`${rootPath}/`)) {
        candidatePaths.add(folderPath);
        break;
      }
    }
  }

  const sortedDesc = Array.from(candidatePaths).sort((a, b) => b.length - a.length);
  try {
    for (const sourcePath of sortedDesc) {
      const remoteFolderIds = tree.folderIdsByPath.get(sourcePath) ?? [];
      for (const remoteFolderId of remoteFolderIds) {
        if (await hasActiveRemoteChildren(drive, remoteFolderId)) {
          continue;
        }
        await trashDriveFileIgnoreNotFound(drive, remoteFolderId);
        deleteDriveFolderPath(accountId, rootFolderId, remoteFolderId);
      }
    }
  } finally {
    clearRemoteFolderCache(rootFolderId);
  }
}

export async function executeOutboxItem(row: OutboxRow): Promise<void> {
  const payload = JSON.parse(row.payload_json) as unknown;
  const drive = getDriveClient(row.account_id);

  switch (row.op_type) {
    case 'file_move': {
      const p = payload as FileMoveOutboxPayload;
      const rootFolderId = await getAccountRootFolderId(row.account_id);
      const targetRemoteFolderId = await ensureRemoteFolderHierarchy(drive, rootFolderId, p.destFolder);
      try {
        const fileRes = await withDriveRetry(() =>
          drive.files.get({
            fileId: p.driveFileId,
            fields: 'parents',
            supportsAllDrives: false,
          })
        );
        const { addParents, removeParents } = computeParentDiff(
          fileRes.data.parents || [],
          targetRemoteFolderId
        );
        await withDriveRetry(() =>
          drive.files.update({
            fileId: p.driveFileId,
            ...(addParents ? { addParents } : {}),
            ...(removeParents ? { removeParents } : {}),
            requestBody: {
              ...(p.wasTrashed ? { trashed: false } : {}),
              ...(p.newName ? { name: p.newName } : {}),
              appProperties: buildTsubasaAppProperties({
                virtualId: p.fileId,
              }),
            },
            supportsAllDrives: false,
          })
        );
      } catch (err) {
        if (isDriveNotFoundError(err)) return;
        throw err;
      }
      return;
    }

    case 'file_rename': {
      const p = payload as FileRenameOutboxPayload;
      try {
        await withDriveRetry(() =>
          drive.files.update({
            fileId: p.driveFileId,
            requestBody: {
              name: p.newName,
              appProperties: buildTsubasaAppProperties({
                virtualId: p.fileId,
                ...('checksum' in p ? { checksum: p.checksum } : {}),
              }),
            },
            supportsAllDrives: false,
          })
        );
      } catch (err) {
        if (!p.strict && isDriveNotFoundError(err)) return;
        throw err;
      }
      if (p.conditionalTrash && sqlite.open) {
        let trashId = '';
        sqlite.transaction(() => {
          const persisted = sqlite.prepare('SELECT payload_json FROM drive_outbox WHERE id = ?').pluck()
            .get(row.id) as string | undefined;
          if (!persisted) return;
          const { conditionalTrash: target, ...completedPayload } = JSON.parse(persisted) as FileRenameOutboxPayload;
          if (!target) return;
          [trashId] = insertOutboxEntries([{
            accountId: target.accountId,
            poolId: target.poolId,
            opType: 'file_trash',
            driveFileId: target.driveFileId,
            payload: {
              fileId: target.fileId,
              driveFileId: target.driveFileId,
              virtualPath: target.virtualPath,
              clearAppProperties: true,
              expectedName: target.expectedName,
              expectedParents: target.expectedParents,
              requireUnindexed: true,
            },
          }]);
          sqlite.prepare('UPDATE drive_outbox SET payload_json = ? WHERE id = ?')
            .run(JSON.stringify(completedPayload), row.id);
          getStmts().markProcessing.run(trashId);
        }).immediate();
        if (!trashId) return;
        claimInlineOutboxEntries([trashId]);
        try {
          const trashRow = sqlite.prepare('SELECT * FROM drive_outbox WHERE id = ?').get(trashId) as OutboxRow;
          await executeOutboxItem(trashRow);
          if (sqlite.open) getStmts().deleteById.run(trashId);
        } catch (err) {
          console.warn(`Failed to trash replaced Drive file ${p.conditionalTrash.driveFileId}:`, err);
          if (sqlite.open) {
            sqlite.prepare("UPDATE drive_outbox SET status = 'pending' WHERE id = ?").run(trashId);
          }
        } finally {
          releaseInlineOutboxEntries([trashId]);
        }
      }
      return;
    }

    case 'file_trash': {
      const p = payload as FileTrashOutboxPayload;
      if (p.expectedName !== undefined || p.expectedParents !== undefined || p.requireUnindexed) {
        try {
          await withDriveRetry(async () => {
            if (p.expectedName !== undefined || p.expectedParents !== undefined) {
              const current = await drive.files.get({
                fileId: p.driveFileId,
                fields: 'id, name, parents, trashed',
                supportsAllDrives: false,
              });
              if (current.data.trashed) return;
              if (
                current.data.id !== p.driveFileId ||
                current.data.name !== p.expectedName ||
                JSON.stringify([...(current.data.parents ?? [])].sort()) !== JSON.stringify([...(p.expectedParents ?? [])].sort())
              ) {
                throw new Error(`Replaced Drive file ${p.driveFileId} changed before trash`);
              }
            }
            if (p.requireUnindexed && sqlite.prepare(
              'SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? AND is_trashed = 0 LIMIT 1'
            ).get(row.account_id, p.driveFileId)) {
              throw new Error(`Replaced Drive file ${p.driveFileId} was indexed again before trash`);
            }
            await drive.files.update({
              fileId: p.driveFileId,
              requestBody: {
                trashed: true,
                ...(p.clearAppProperties ? { appProperties: getClearedAppPropertiesRequest() } : {}),
              },
              supportsAllDrives: false,
            }, { retry: false });
          });
        } catch (err) {
          if (!isDriveNotFoundError(err)) throw err;
        }
      } else {
        await trashDriveFileIgnoreNotFound(drive, p.driveFileId, Boolean(p.clearAppProperties));
      }
      return;
    }

    case 'file_restore': {
      const p = payload as FileRestoreOutboxPayload;
      let targetPath = p.restoredPath ?? p.newVirtualPath;
      if (!targetPath) {
        const fileRow = getStmts().selectFileVirtualPath.get(p.fileId) as
          | { virtual_path: string }
          | undefined;
        targetPath = fileRow?.virtual_path;
      }

      try {
        let addParents: string | undefined;
        let removeParents: string | undefined;

        if (targetPath) {
          const parentDir = path.posix.dirname(targetPath);
          const targetFolder = parentDir === '.' ? '/' : parentDir;
          const rootFolderId = await getAccountRootFolderId(row.account_id);
          const targetRemoteFolderId = await ensureRemoteFolderHierarchy(drive, rootFolderId, targetFolder);
          const fileRes = await withDriveRetry(() =>
            drive.files.get({
              fileId: p.driveFileId,
              fields: 'parents',
              supportsAllDrives: false,
            })
          );
          const parentDiff = computeParentDiff(fileRes.data.parents || [], targetRemoteFolderId);
          addParents = parentDiff.addParents;
          removeParents = parentDiff.removeParents;
        }

        await withDriveRetry(() =>
          drive.files.update({
            fileId: p.driveFileId,
            ...(addParents ? { addParents } : {}),
            ...(removeParents ? { removeParents } : {}),
            requestBody: {
              trashed: false,
              ...(p.newName ? { name: p.newName } : {}),
              appProperties: buildTsubasaAppProperties({
                virtualId: p.fileId,
              }),
            },
            supportsAllDrives: false,
          })
        );
      } catch (err) {
        if (isDriveNotFoundError(err)) return;
        throw err;
      }
      return;
    }

    case 'file_delete': {
      const p = payload as FileDeleteOutboxPayload;
      await deleteRemoteFileIgnoreNotFound(drive, p.driveFileId);
      markAccountQuotaDecreased(row.account_id);
      return;
    }

    case 'folder_rename_account': {
      const p = payload as FolderRenameAccountOutboxPayload;
      const rootFolderId = await getAccountRootFolderId(row.account_id);
      const oldFolderPath = normalizeFolderPath(p.oldFolderPath);
      const tree = await resolveRemoteFolderTree(drive, rootFolderId);

      try {
        const remoteFolderIds = tree.folderIdsByPath.get(oldFolderPath) ?? [];
        const { keepIds, emptyDuplicateIds } = await partitionDuplicateRemoteFolders(drive, remoteFolderIds);

        await runBoundedConcurrency(keepIds, ITEM_BATCH_CONCURRENCY, async (remoteFolderId) => {
          try {
            await withDriveRetry(() =>
              drive.files.update({
                fileId: remoteFolderId,
                requestBody: {
                  name: p.newName,
                  appProperties: {
                    tsubasa_managed: 'true',
                  },
                },
                supportsAllDrives: false,
              })
            );
          } catch (err) {
            if (isDriveNotFoundError(err)) return;
            throw err;
          }
        });

        await runBoundedConcurrency(emptyDuplicateIds, ITEM_BATCH_CONCURRENCY, async (duplicateId) => {
          await trashDriveFileIgnoreNotFound(drive, duplicateId);
          deleteDriveFolderPath(row.account_id, rootFolderId, duplicateId);
        });
        moveDriveFolderSubtree(row.account_id, rootFolderId, oldFolderPath, normalizeFolderPath(p.newFolderPath));
      } finally {
        clearRemoteFolderCache(rootFolderId);
      }
      return;
    }

    case 'folder_move_account': {
      const p = payload as FolderMoveAccountOutboxPayload;
      const rootFolderId = await getAccountRootFolderId(row.account_id);
      const oldFolderPath = normalizeFolderPath(p.oldFolderPath);
      const tree = await resolveRemoteFolderTree(drive, rootFolderId);

      try {
        const remoteFolderIds = tree.folderIdsByPath.get(oldFolderPath) ?? [];
        const { keepIds, emptyDuplicateIds } = await partitionDuplicateRemoteFolders(drive, remoteFolderIds);

        if (keepIds.length > 0) {
          const targetRemoteParentId = await ensureRemoteFolderHierarchy(drive, rootFolderId, p.destFolder);
          await runBoundedConcurrency(keepIds, ITEM_BATCH_CONCURRENCY, async (remoteFolderId) => {
            try {
              const folderRes = await withDriveRetry(() =>
                drive.files.get({
                  fileId: remoteFolderId,
                  fields: 'parents',
                  supportsAllDrives: false,
                })
              );
              const { addParents, removeParents } = computeParentDiff(
                folderRes.data.parents || [],
                targetRemoteParentId
              );
              await withDriveRetry(() =>
                drive.files.update({
                  fileId: remoteFolderId,
                  ...(addParents ? { addParents } : {}),
                  ...(removeParents ? { removeParents } : {}),
                  requestBody: {
                    appProperties: {
                      tsubasa_managed: 'true',
                    },
                  },
                  supportsAllDrives: false,
                })
              );
            } catch (err) {
              if (isDriveNotFoundError(err)) return;
              throw err;
            }
          });
        }

        await runBoundedConcurrency(emptyDuplicateIds, ITEM_BATCH_CONCURRENCY, async (duplicateId) => {
          await trashDriveFileIgnoreNotFound(drive, duplicateId);
          deleteDriveFolderPath(row.account_id, rootFolderId, duplicateId);
        });
        moveDriveFolderSubtree(row.account_id, rootFolderId, oldFolderPath, normalizeFolderPath(p.newFolderPath));
      } finally {
        clearRemoteFolderCache(rootFolderId);
      }
      return;
    }

    case 'folder_merge_account': {
      const p = payload as FolderMergeAccountOutboxPayload;
      const rootFolderId = await getAccountRootFolderId(row.account_id);

      await runBoundedConcurrency(p.files, ITEM_BATCH_CONCURRENCY, async (f) => {
        if (!f.driveFileId) return;
        const targetRemoteFolderId = await ensureRemoteFolderHierarchy(drive, rootFolderId, f.destFolder);
        try {
          const fileRes = await withDriveRetry(() =>
            drive.files.get({
              fileId: f.driveFileId,
              fields: 'parents',
              supportsAllDrives: false,
            })
          );
          const { addParents, removeParents } = computeParentDiff(
            fileRes.data.parents || [],
            targetRemoteFolderId
          );
          await withDriveRetry(() =>
            drive.files.update({
              fileId: f.driveFileId,
              ...(addParents ? { addParents } : {}),
              ...(removeParents ? { removeParents } : {}),
              requestBody: {
                ...(f.wasTrashed ? { trashed: false } : {}),
                ...(f.newName ? { name: f.newName } : {}),
                appProperties: buildTsubasaAppProperties({
                  virtualId: f.id,
                }),
              },
              supportsAllDrives: false,
            })
          );
        } catch (err) {
          if (isDriveNotFoundError(err)) return;
          throw err;
        }
      });

      for (const folderPath of p.ensuredFolderPaths) {
        await ensureRemoteFolderHierarchy(drive, rootFolderId, folderPath);
      }

      if (p.sourceFolderPathsToPrune.length > 0) {
        await pruneEmptyRemoteFolders(drive, row.account_id, rootFolderId, p.sourceFolderPathsToPrune, p.ensuredFolderPaths);
      }
      return;
    }

    case 'folder_trash_account': {
      const p = payload as FolderTrashAccountOutboxPayload;
      const rootFolderId = await getAccountRootFolderId(row.account_id);
      const normPath = normalizeFolderPath(p.normPath);

      await runBoundedConcurrency(p.files, ITEM_BATCH_CONCURRENCY, async (f) => {
        if (!f.driveFileId) return;
        await trashDriveFileIgnoreNotFound(drive, f.driveFileId);
      });

      const tree = await resolveRemoteFolderTree(drive, rootFolderId);
      const folderIdsToTrash = new Set<string>(tree.folderIdsByPath.get(normPath) ?? []);
      for (const sub of tree.folders) {
        if (normalizeFolderPath(sub.virtualPath).startsWith(`${normPath}/`)) {
          folderIdsToTrash.add(sub.id);
        }
      }

      try {
        await runBoundedConcurrency(Array.from(folderIdsToTrash), ITEM_BATCH_CONCURRENCY, async (folderId) => {
          await trashDriveFileIgnoreNotFound(drive, folderId);
        });
        removeDriveFolderSubtree(row.account_id, rootFolderId, normPath);
      } finally {
        clearRemoteFolderCache(rootFolderId);
      }
      return;
    }

    case 'folder_prune_account': {
      const p = payload as FolderPruneAccountOutboxPayload;
      if (p.sourceFolderPathsToPrune.length > 0) {
        const rootFolderId = await getAccountRootFolderId(row.account_id);
        await pruneEmptyRemoteFolders(drive, row.account_id, rootFolderId, p.sourceFolderPathsToPrune);
      }
      return;
    }

    case 'clear_share_account': {
      const p = payload as ClearShareAccountOutboxPayload;
      const rootFolderId = p.rootFolderId || (await getAccountRootFolderId(row.account_id).catch(() => null));
      const isScoped = p.batchFolderIds !== undefined || p.batchFolderNames !== undefined;
      const idSet = new Set(p.batchFolderIds ?? []);
      const nameSet = new Set(p.batchFolderNames ?? []);

      if (rootFolderId && (!isScoped || idSet.size > 0 || nameSet.size > 0)) {
        const itemIds: string[] = [];
        let pageToken: string | undefined = undefined;

        do {
          const listRes: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
            drive.files.list({
              q: `'${rootFolderId}' in parents`,
              fields: isScoped ? 'nextPageToken, files(id, name)' : 'nextPageToken, files(id)',
              pageSize: 100,
              pageToken,
              spaces: 'drive',
              supportsAllDrives: false,
            })
          );

          for (const item of listRes.data.files || []) {
            if (!item.id) continue;
            if (!isScoped || idSet.has(item.id) || (item.name && nameSet.has(item.name))) {
              itemIds.push(item.id);
            }
          }

          pageToken = listRes.data.nextPageToken || undefined;
        } while (pageToken);

        await runBoundedConcurrency(itemIds, ITEM_BATCH_CONCURRENCY, async (itemId) => {
          await deleteRemoteFileIgnoreNotFound(drive, itemId);
        });

        clearRemoteFolderCache(rootFolderId);
      }

      markAccountQuotaDecreased(row.account_id);
      return;
    }

    case 'pool_meta_sync': {
      const p = payload as PoolMetaSyncOutboxPayload;
      const accountRow = sqlite
        .prepare('SELECT pool_id as poolId, root_folder_id as rootFolderId FROM accounts WHERE id = ? LIMIT 1')
        .get(row.account_id) as { poolId: number; rootFolderId: string | null } | undefined;
      if (!accountRow || !accountRow.rootFolderId || accountRow.poolId !== p.poolId) {
        return;
      }
      const poolMeta = getPoolMetaSnapshot(accountRow.poolId);
      if (!poolMeta || poolMeta.isSharePool || poolMeta.metaUpdatedAt <= 0) {
        return;
      }
      const metaAppProperties = buildPoolMetaAppProperties(poolMeta);
      if (Object.keys(metaAppProperties).length === 0) {
        return;
      }
      try {
        await withDriveRetry(() =>
          drive.files.update({
            fileId: accountRow.rootFolderId!,
            requestBody: {
              appProperties: {
                ...getClearedPoolMetaAppPropertiesRequest(),
                ...metaAppProperties,
              },
            },
            supportsAllDrives: false,
          })
        );
      } catch (err) {
        if (isDriveNotFoundError(err)) return;
        throw err;
      }
      return;
    }
  }
}
