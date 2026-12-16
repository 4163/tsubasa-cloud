import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { db, sqlite, buildDirectoryPrefixBounds, bumpPoolRevision } from '../../db/index.js';
import { files, folders } from '../../db/schema.js';
import { eq, or, and } from 'drizzle-orm';
import { normalizeVirtualPath } from '../../virtualPath.js';
import {
  isCopiedFileIntegrityValid,
  normalizeMd5,
  runBoundedConcurrency,
} from '../core/errors.js';
import { getDriveClient, refreshAccountLiveQuota } from '../core/client.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { copyDriveFileCrossAccountWithMeta } from '../core/crossAccountCopy.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { deleteDriveFileWithOutboxFallback, enqueueDriveOutbox } from '../outbox/worker.js';
import { ensureLocalFolderPath, formatFolderId } from '../core/localIndex.js';
import {
  FileExceedsCeilingError,
  getEligibleAccounts,
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  MAX_SINGLE_FILE_BYTES,
  planBatchPlacement,
  selectAndReservePlacementForFile,
  validateAndReserveTargetPlacement,
} from '../../storage/index.js';
import {
  allocateUniqueVirtualPath,
  assertFolderPathNotOccupiedByFile,
  displaceTrashedFileAtPath,
  getStmts,
  type ActiveDescendantFileRow,
  type DescendantFolderRow,
  type MoveItemInput,
} from './db.js';

export interface CopyResult {
  id: string;
  kind: 'file' | 'folder';
  type?: 'file' | 'folder';
  sourcePath: string;
  destPath: string;
  success: boolean;
  error?: string;
}

function allocateAvailableCopyPath(
  targetDir: string,
  baseName: string,
  kind: 'file' | 'folder',
  occupiedPaths: Set<string>
): string {
  const candidatePath = allocateUniqueVirtualPath({
    targetDir,
    baseName,
    kind,
    style: 'copy',
    isTaken: (pathCandidate) => occupiedPaths.has(pathCandidate),
  });
  occupiedPaths.add(candidatePath);
  return candidatePath;
}

interface CopyFileTask {
  topLevelIndex: number;
  isTopLevelFile: boolean;
  sourceFileId: string;
  sourceVirtualPath: string;
  sourceAccountId: string;
  sourceDriveFileId: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  destVirtualPath: string;
  destFileName: string;
  destParentDir: string;
  targetAccountId?: string;
  newFileId?: string;
  newDriveFileId?: string;
  error?: string;
}

export async function copyItems(
  items: MoveItemInput[],
  targetFolderPath: string,
  poolId = 1
): Promise<CopyResult[]> {
  const destFolder = normalizeVirtualPath(targetFolderPath);
  if (destFolder !== '/') {
    assertFolderPathNotOccupiedByFile(destFolder, poolId);
    ensureLocalFolderPath(destFolder, poolId);
  }

  const stmts = getStmts();
  const selectCopiedFile = sqlite.prepare(
    'SELECT virtual_path, name FROM files WHERE id = ? AND pool_id = ? AND account_id = ? AND drive_file_id = ?'
  );
  const selectDriveReference = sqlite.prepare(
    'SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1'
  );
  const cleanupUnreferencedCopy = async (
    accountId: string,
    fileId: string,
    driveFileId: string,
    contextLabel: string
  ) => {
    if (selectDriveReference.get(accountId, driveFileId)) {
      return;
    }
    await deleteDriveFileWithOutboxFallback(getDriveClient(accountId), {
      accountId,
      poolId,
      fileId,
      driveFileId,
      contextLabel,
    });
  };

  const existingFilePaths = new Set<string>();
  const existingFolderPaths = new Set<string>();

  if (destFolder === '/') {
    const fileRows = stmts.selectAllActiveFilePathsInPool.all(poolId) as Array<{ virtual_path: string }>;
    for (const row of fileRows) {
      existingFilePaths.add(row.virtual_path);
    }
    const folderRows = stmts.selectAllFolderPathsInPool.all(poolId) as Array<{ virtual_path: string }>;
    for (const row of folderRows) {
      existingFolderPaths.add(row.virtual_path);
    }
  } else {
    const destBounds = buildDirectoryPrefixBounds(destFolder);
    const fileRows = stmts.selectActiveFilePathsUnderPrefix.all(
      poolId,
      destBounds.lower,
      destBounds.upper
    ) as Array<{ virtual_path: string }>;
    for (const row of fileRows) {
      existingFilePaths.add(row.virtual_path);
    }
    const folderRows = stmts.selectFolderPathsUnderPrefix.all(
      poolId,
      destBounds.lower,
      destBounds.upper
    ) as Array<{ virtual_path: string }>;
    for (const row of folderRows) {
      existingFolderPaths.add(row.virtual_path);
    }
  }

  const copyFolderPaths: string[] = [];
  const copySeenIds = new Set<string>();
  const resolvedCopyKinds: Array<'file' | 'folder'> = new Array(items.length);
  const resolvedCopyPaths: Array<string | null> = new Array(items.length).fill(null);
  const resolvedFolders: Array<typeof folders.$inferSelect | undefined> = new Array(items.length);
  const resolvedFiles: Array<typeof files.$inferSelect | undefined> = new Array(items.length);
  const duplicateInputIndices = new Set<number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let resolvedKind = item.kind || item.type;
    let prefetchedFolder: typeof folders.$inferSelect | undefined;
    if (!resolvedKind) {
      prefetchedFolder = await db.query.folders.findFirst({
        where: and(
          eq(folders.poolId, poolId),
          or(eq(folders.id, item.id), eq(folders.virtualPath, item.id))
        ),
      });
      resolvedKind = prefetchedFolder ? 'folder' : 'file';
    }
    resolvedCopyKinds[i] = resolvedKind;
    if (resolvedKind === 'folder') {
      const f =
        prefetchedFolder ??
        (await db.query.folders.findFirst({
          where: and(
            eq(folders.poolId, poolId),
            or(eq(folders.id, item.id), eq(folders.virtualPath, item.id))
          ),
        }));
      resolvedFolders[i] = f;
      if (f) {
        if (copySeenIds.has(f.id)) {
          duplicateInputIndices.add(i);
        } else {
          copySeenIds.add(f.id);
          copyFolderPaths.push(f.virtualPath);
          resolvedCopyPaths[i] = f.virtualPath;
        }
      }
    } else {
      const f = await db.query.files.findFirst({
        where: and(
          eq(files.poolId, poolId),
          or(eq(files.id, item.id), eq(files.virtualPath, item.id))
        ),
      });
      resolvedFiles[i] = f;
      if (f) {
        if (copySeenIds.has(f.id)) {
          duplicateInputIndices.add(i);
        } else {
          copySeenIds.add(f.id);
          resolvedCopyPaths[i] = f.virtualPath;
        }
      }
    }
  }

  const results: CopyResult[] = [];
  const fileCopyTasks: CopyFileTask[] = [];
  const foldersToEnsure: string[] = [];

  for (let i = 0; i < items.length; i++) {
    if (duplicateInputIndices.has(i)) continue;
    const itemPath = resolvedCopyPaths[i];
    if (
      itemPath &&
      copyFolderPaths.some((anc) => anc !== itemPath && itemPath.startsWith(`${anc}/`))
    ) {
      continue;
    }
    const item = items[i];
    const resolvedKind = resolvedCopyKinds[i];
    const resultIndex = results.length;
    results.push({
      id: item.id,
      kind: resolvedKind,
      type: resolvedKind,
      sourcePath: item.id,
      destPath: '',
      success: false,
    });

    if (resolvedKind === 'file') {
      const file = resolvedFiles[i];

      if (!file) {
        results[resultIndex] = {
          id: item.id,
          kind: 'file',
          sourcePath: item.id,
          destPath: '',
          success: false,
          error: 'File not found',
        };
        continue;
      }

      const destVirtualPath = allocateAvailableCopyPath(destFolder, file.name, 'file', existingFilePaths);
      const destFileName = path.posix.basename(destVirtualPath);

      fileCopyTasks.push({
        topLevelIndex: resultIndex,
        isTopLevelFile: true,
        sourceFileId: file.id,
        sourceVirtualPath: file.virtualPath,
        sourceAccountId: file.accountId,
        sourceDriveFileId: file.driveFileId,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        hash: file.hash,
        destVirtualPath,
        destFileName,
        destParentDir: destFolder,
      });

      results[resultIndex] = {
        id: file.id,
        kind: 'file',
        type: 'file',
        sourcePath: file.virtualPath,
        destPath: '',
        success: false,
      };
    } else if (resolvedKind === 'folder') {
      const folder = resolvedFolders[i];

      if (!folder) {
        results[resultIndex] = {
          id: item.id,
          kind: 'folder',
          type: 'folder',
          sourcePath: item.id,
          destPath: '',
          success: false,
          error: 'Folder not found',
        };
        continue;
      }

      const destVirtualPath = allocateAvailableCopyPath(
        destFolder,
        folder.name,
        'folder',
        existingFolderPaths
      );
      foldersToEnsure.push(destVirtualPath);

      const folderBounds = buildDirectoryPrefixBounds(folder.virtualPath);
      const subFolders = stmts.selectDescendantFolders.all(
        poolId,
        folderBounds.lower,
        folderBounds.upper
      ) as DescendantFolderRow[];

      for (const sub of subFolders) {
        const subRelative = sub.virtual_path.slice(folder.virtualPath.length);
        const destSubPath = normalizeVirtualPath(destVirtualPath + subRelative);
        existingFolderPaths.add(destSubPath);
        foldersToEnsure.push(destSubPath);
      }

      const subFiles = stmts.selectActiveDescendantFiles.all(
        poolId,
        folderBounds.lower,
        folderBounds.upper,
        formatFolderId(poolId, folder.virtualPath)
      ) as ActiveDescendantFileRow[];

      for (const subFile of subFiles) {
        const subRelative = subFile.virtual_path.startsWith(folder.virtualPath + '/')
          ? subFile.virtual_path.slice(folder.virtualPath.length)
          : `/${subFile.name}`;
        const destSubFilePath = normalizeVirtualPath(destVirtualPath + subRelative);
        const destSubFileDir = normalizeVirtualPath(path.posix.dirname(destSubFilePath));
        existingFilePaths.add(destSubFilePath);

        fileCopyTasks.push({
          topLevelIndex: resultIndex,
          isTopLevelFile: false,
          sourceFileId: subFile.id,
          sourceVirtualPath: subFile.virtual_path,
          sourceAccountId: subFile.account_id,
          sourceDriveFileId: subFile.drive_file_id,
          sizeBytes: subFile.size_bytes,
          mimeType: subFile.mime_type,
          hash: subFile.hash,
          destVirtualPath: destSubFilePath,
          destFileName: path.posix.basename(destSubFilePath),
          destParentDir: destSubFileDir,
        });
      }

      results[resultIndex] = {
        id: destVirtualPath,
        kind: 'folder',
        type: 'folder',
        sourcePath: folder.virtualPath,
        destPath: destVirtualPath,
        success: true,
      };
    } else {
      results[resultIndex] = {
        id: item.id,
        kind: 'file',
        type: 'file',
        sourcePath: item.id,
        destPath: '',
        success: false,
        error: `Item not found or invalid kind: ${item.id}`,
      };
    }
  }

  for (const folderPath of foldersToEnsure) {
    assertFolderPathNotOccupiedByFile(folderPath, poolId);
    ensureLocalFolderPath(folderPath, poolId);
  }

  if (fileCopyTasks.length > 0) {
    const nowMs = Date.now();
    try {
      const plan = await planBatchPlacement(
        fileCopyTasks.map((task) => ({
          virtualPath: task.destVirtualPath,
          sizeBytes: task.sizeBytes,
        })),
        nowMs,
        poolId
      );

      const decisionByPath = new Map<string, string>();
      for (const decision of plan.decisions) {
        decisionByPath.set(decision.virtualPath, decision.accountId);
      }

      for (const task of fileCopyTasks) {
        const accountId = decisionByPath.get(task.destVirtualPath);
        if (accountId) {
          task.targetAccountId = accountId;
        } else {
          task.error = new InsufficientStorageError().message;
        }
      }
    } catch {
      const candidates = await getEligibleAccounts(poolId, nowMs);
      const simulatedHeadrooms = new Map<string, number>();
      const simulatedBudgets = new Map<string, number>();
      for (const c of candidates) {
        simulatedHeadrooms.set(c.id, c.headroomBytes);
        simulatedBudgets.set(c.id, c.transferStats.remainingUploadBytes24h);
      }

      for (const task of fileCopyTasks) {
        if (task.sizeBytes > MAX_SINGLE_FILE_BYTES) {
          task.error = new FileExceedsCeilingError(task.sizeBytes).message;
          continue;
        }

        let bestCandidateId: string | null = null;
        let minDiff = Infinity;
        for (const c of candidates) {
          const headroom = simulatedHeadrooms.get(c.id) ?? 0;
          const budget = simulatedBudgets.get(c.id) ?? 0;
          if (headroom >= task.sizeBytes && budget >= task.sizeBytes) {
            const diff = headroom - task.sizeBytes;
            if (diff < minDiff) {
              minDiff = diff;
              bestCandidateId = c.id;
            }
          }
        }

        if (!bestCandidateId) {
          task.error = new InsufficientStorageError().message;
          continue;
        }

        simulatedHeadrooms.set(bestCandidateId, (simulatedHeadrooms.get(bestCandidateId) ?? 0) - task.sizeBytes);
        simulatedBudgets.set(bestCandidateId, (simulatedBudgets.get(bestCandidateId) ?? 0) - task.sizeBytes);
        task.targetAccountId = bestCandidateId;
      }
    }

    const accountRows = stmts.selectPoolAccountsForCopy.all(poolId) as Array<{
      id: string;
      email: string;
      root_folder_id: string | null;
    }>;
    const accountMap = new Map(accountRows.map((acc) => [acc.id, acc]));
    const remoteFolderCache = new Map<string, Promise<string>>();

    const getRemoteFolderId = (
      accountId: string,
      driveTarget: ReturnType<typeof getDriveClient>,
      rootFolderId: string,
      folderPath: string
    ): Promise<string> => {
      const key = `${accountId}:${folderPath}`;
      let pending = remoteFolderCache.get(key);
      if (!pending) {
        pending = ensureRemoteFolderHierarchy(driveTarget, rootFolderId, folderPath);
        remoteFolderCache.set(key, pending);
      }
      return pending;
    };

    const placedTasks: CopyFileTask[] = [];
    const capacityReleaseByTask = new Map<CopyFileTask, () => void>();
    const releaseTaskCapacity = (task: CopyFileTask) => {
      const releaseFn = capacityReleaseByTask.get(task);
      if (releaseFn) {
        capacityReleaseByTask.delete(task);
        releaseFn();
      }
    };
    const releaseAllRemainingCapacity = () => {
      for (const releaseFn of capacityReleaseByTask.values()) {
        releaseFn();
      }
      capacityReleaseByTask.clear();
    };

    try {
      const reserveNowMs = Date.now();
      for (const task of fileCopyTasks) {
        if (task.error || !task.targetAccountId) {
          continue;
        }
        try {
          const reserved = validateAndReserveTargetPlacement(
            task.targetAccountId,
            task.sizeBytes,
            reserveNowMs,
            poolId
          );
          capacityReleaseByTask.set(task, reserved.release);
          placedTasks.push(task);
        } catch {
          try {
            const fallback = selectAndReservePlacementForFile(
              { virtualPath: task.destVirtualPath, sizeBytes: task.sizeBytes },
              reserveNowMs,
              poolId
            );
            task.targetAccountId = fallback.decision.accountId;
            capacityReleaseByTask.set(task, fallback.release);
            placedTasks.push(task);
          } catch (fallbackErr) {
            task.error =
              fallbackErr instanceof Error ? fallbackErr.message : new InsufficientStorageError().message;
          }
        }
      }

      await runBoundedConcurrency(placedTasks, 6, async (task) => {
        try {
          const targetAccountId = task.targetAccountId!;
          const targetAccount = accountMap.get(targetAccountId);
          if (!targetAccount) {
            throw new Error(`Target account ${targetAccountId} not registered`);
          }

          const driveTarget = getDriveClient(targetAccountId);
          const targetRootId = targetAccount.root_folder_id || (await getAccountRootFolderId(targetAccountId));
          const targetRemoteFolderId = await getRemoteFolderId(
            targetAccountId,
            driveTarget,
            targetRootId,
            task.destParentDir
          );

          const newFileId = randomUUID();
          const copied = await copyDriveFileCrossAccountWithMeta({
            sourceAccountId: task.sourceAccountId,
            sourceDriveFileId: task.sourceDriveFileId,
            targetAccountId,
            targetAccountEmail: targetAccount.email,
            targetRemoteFolderId,
            destFileName: task.destFileName,
            appProperties: buildTsubasaAppProperties({
              virtualId: newFileId,
              checksum: task.hash,
              includeChecksum: true,
            }),
            fields: 'id, name, size, md5Checksum',
          });

          const expectedMd5 = normalizeMd5(task.hash);
          if (
            !isCopiedFileIntegrityValid({
              expectedSizeBytes: task.sizeBytes,
              expectedHash: task.hash,
              actualSize: copied.size,
              actualMd5: copied.md5Checksum,
            })
          ) {
            await cleanupUnreferencedCopy(
              targetAccountId,
              newFileId,
              copied.id,
              'copy verification cleanup'
            );
            throw new Error(
              `Copy verification failed for "${task.destVirtualPath}": expected md5=${expectedMd5} size=${task.sizeBytes}, got md5=${copied.md5Checksum} size=${copied.size}`
            );
          }

          task.newFileId = newFileId;
          task.newDriveFileId = copied.id;
          task.hash = copied.md5Checksum ?? task.hash;
        } catch (err) {
          task.error = err instanceof Error ? err.message : String(err);
          releaseTaskCapacity(task);
        }
      });

      const succeededTasks = placedTasks.filter(
        (task) => !task.error && task.newFileId && task.newDriveFileId && task.targetAccountId
      );

      if (succeededTasks.length > 0) {
        const commitMs = Date.now();
        const checkFolderAtPathStmt = sqlite.prepare(
          'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
        );
        const adoptedAccountIds = new Set<string>();

        try {
          sqlite.transaction(() => {
            const bytesByAccount = new Map<string, number>();

            for (const task of succeededTasks) {
              const indexedCopy = selectCopiedFile.get(
                task.newFileId!,
                poolId,
                task.targetAccountId!,
                task.newDriveFileId!
              ) as { virtual_path: string; name: string } | undefined;

              stmts.insertTransferLog.run(randomUUID(), task.targetAccountId!, task.sizeBytes, commitMs);
              if (indexedCopy) {
                task.destVirtualPath = indexedCopy.virtual_path;
                task.destFileName = indexedCopy.name;
                task.destParentDir = path.posix.dirname(indexedCopy.virtual_path);
                adoptedAccountIds.add(task.targetAccountId!);
                continue;
              }

              const hasActiveCollision = Boolean(stmts.selectActiveFileAtPath.get(poolId, task.destVirtualPath));
              const hasFolderCollision = Boolean(checkFolderAtPathStmt.get(poolId, task.destVirtualPath));

              if (hasActiveCollision || hasFolderCollision) {
                const resolvedPath = allocateUniqueVirtualPath({
                  targetDir: task.destParentDir,
                  baseName: path.posix.basename(task.sourceVirtualPath),
                  kind: 'file',
                  style: 'copy',
                  isTaken: (candidate) =>
                    Boolean(stmts.selectActiveFileAtPath.get(poolId, candidate)) ||
                    Boolean(checkFolderAtPathStmt.get(poolId, candidate)),
                });
                task.destVirtualPath = resolvedPath;
                task.destFileName = path.posix.basename(resolvedPath);
                task.destParentDir = path.posix.dirname(resolvedPath);

                enqueueDriveOutbox([
                  {
                    accountId: task.targetAccountId!,
                    poolId,
                    opType: 'file_rename',
                    driveFileId: task.newDriveFileId!,
                    payload: {
                      fileId: task.newFileId!,
                      driveFileId: task.newDriveFileId!,
                      newName: task.destFileName,
                      newVirtualPath: task.destVirtualPath,
                    },
                  },
                ]);
              }

              const parentDir = path.posix.dirname(task.destVirtualPath);
              const folderId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);

              displaceTrashedFileAtPath(poolId, task.destVirtualPath, {
                suffix: `.trashed-${commitMs}`,
              });

              stmts.insertCopiedFile.run(
                task.newFileId!,
                poolId,
                task.destVirtualPath,
                task.destFileName,
                task.sizeBytes,
                task.mimeType,
                task.hash,
                task.targetAccountId!,
                task.newDriveFileId!,
                folderId
              );

              bytesByAccount.set(
                task.targetAccountId!,
                (bytesByAccount.get(task.targetAccountId!) ?? 0) + task.sizeBytes
              );
            }

            for (const [accountId, addedBytes] of bytesByAccount) {
              if (addedBytes > 0) {
                stmts.incrementAccountQuotaUsed.run(addedBytes, accountId);
              }
            }
          }).immediate();
        } catch (commitErr) {
          for (const task of succeededTasks) {
            try {
              await cleanupUnreferencedCopy(
                task.targetAccountId!,
                task.newFileId!,
                task.newDriveFileId!,
                'copy commit failure cleanup'
              );
            } catch {
            }
          }
          throw commitErr;
        }

        invalidatePooledStorageOverview(poolId);
        bumpPoolRevision(poolId);
        await Promise.all(
          [...adoptedAccountIds].map((accountId) =>
            refreshAccountLiveQuota(accountId).catch(() => null)
          )
        );
      }
    } finally {
      releaseAllRemainingCapacity();
    }

    for (const task of fileCopyTasks) {
      const result = results[task.topLevelIndex];
      if (!result) continue;

      if (task.isTopLevelFile) {
        if (!task.error && task.newFileId) {
          result.id = task.newFileId;
          result.destPath = task.destVirtualPath;
          result.success = true;
        } else {
          result.success = false;
          result.error = task.error || 'Copy failed';
        }
      } else if (task.error && result.success) {
        result.success = false;
        result.error = task.error;
      }
    }
  } else if (foldersToEnsure.length > 0) {
    bumpPoolRevision(poolId);
  }

  return results;
}
