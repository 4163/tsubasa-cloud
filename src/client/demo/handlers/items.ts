import type { MoveConflictItem } from '../../types.js';
import { getParentDir, normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoFileRecord,
  DemoFolderRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  formatDemoFolderId,
  generateDemoId,
  getDemoBaseName,
  joinDemoPath,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  buildDemoFolderAffinityMap,
  getEligibleDemoCandidates,
  simulateDemoBatchPlacement,
} from '../placement.js';
import {
  DemoHttpError,
  assertDemoFolderPathNotOccupiedByFile,
  assertNotSharePool,
  validateNameOrThrow,
  allocateUniquePath,
  ensureFolderChainRecords,
  isDescendantPath,
  compareDemoContentMatch,
  toEpochSeconds,
  type DemoMoveResult,
  type DemoCopyResult,
} from './shared.js';

export async function handleRenameItem(input: {
  kind: 'file' | 'folder';
  id: string;
  name: string;
  poolId?: number;
}) {
  return withDemoWriteLock(async () => {
    const poolId = input.poolId ?? 1;
    const state = await loadDemoState();
    assertNotSharePool(state, poolId, 'Renaming items inside Share Pool is disabled');

    const newName = validateNameOrThrow(input.name);
    const nowIso = new Date().toISOString();

    if (input.kind === 'file') {
      const file = state.files.find(
        (f) => f.poolId === poolId && (f.id === input.id || f.virtualPath === input.id)
      );
      if (!file) {
        throw new DemoHttpError(404, `File not found: ${input.id}`, 'NOT_FOUND');
      }

      const parentDir = getParentDir(file.virtualPath);
      const newVirtualPath = joinDemoPath(parentDir, newName);
      if (newVirtualPath === file.virtualPath) {
        return { success: true, oldPath: file.virtualPath, newPath: newVirtualPath };
      }

      const collidingFile = state.files.find(
        (f) => f.poolId === poolId && !f.isTrashed && f.virtualPath === newVirtualPath && f.id !== file.id
      );
      if (collidingFile) {
        throw new DemoHttpError(409, `A file named "${newName}" already exists in this folder`, 'ITEM_EXISTS');
      }

      const collidingFolder = state.folders.find(
        (f) => f.poolId === poolId && f.virtualPath === newVirtualPath
      );
      if (collidingFolder) {
        throw new DemoHttpError(409, `A folder named "${newName}" already exists in this directory`, 'ITEM_EXISTS');
      }

      const displacedTrashed = state.files
        .filter((f) => f.poolId === poolId && f.isTrashed && f.virtualPath === newVirtualPath && f.id !== file.id)
        .map((f) => ({
          ...f,
          virtualPath: `${f.virtualPath}.trashed-${Date.now()}-${f.id.slice(0, 6)}`,
          updatedAt: nowIso,
        }));

      const updatedFile: DemoFileRecord = {
        ...file,
        name: newName,
        virtualPath: newVirtualPath,
        folderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
        updatedAt: nowIso,
      };

      await runStoreMutation(['files'], (tx) => {
        const store = tx.objectStore('files');
        for (const d of displacedTrashed) store.put(d);
        store.put(updatedFile);
      });

      return { success: true, oldPath: file.virtualPath, newPath: newVirtualPath };
    }

    const folder = state.folders.find(
      (f) => f.poolId === poolId && (f.id === input.id || f.virtualPath === input.id)
    );
    if (!folder) {
      throw new DemoHttpError(404, `Folder not found: ${input.id}`, 'NOT_FOUND');
    }

    const oldFolderPath = folder.virtualPath;
    const parentDir = getParentDir(oldFolderPath);
    const newFolderPath = joinDemoPath(parentDir, newName);
    if (newFolderPath === oldFolderPath) {
      return { success: true, oldPath: oldFolderPath, newPath: newFolderPath };
    }

    if (state.folders.some((f) => f.poolId === poolId && f.virtualPath === newFolderPath && f.id !== folder.id)) {
      throw new DemoHttpError(409, `A folder named "${newName}" already exists in this directory`, 'ITEM_EXISTS');
    }
    if (state.files.some((f) => f.poolId === poolId && !f.isTrashed && f.virtualPath === newFolderPath)) {
      throw new DemoHttpError(409, `A file named "${newName}" already exists in this directory`, 'ITEM_EXISTS');
    }

    const oldFolderId = folder.id;
    const descendantFolders = state.folders.filter(
      (f) => f.poolId === poolId && isDescendantPath(f.virtualPath, oldFolderPath)
    );
    const descendantFiles = state.files.filter(
      (f) => f.poolId === poolId && (isDescendantPath(f.virtualPath, oldFolderPath) || f.folderId === oldFolderId)
    );

    const foldersToDeleteIds = [folder.id, ...descendantFolders.map((f) => f.id)];
    const newFolderRecord: DemoFolderRecord = {
      id: formatDemoFolderId(poolId, newFolderPath),
      poolId,
      virtualPath: newFolderPath,
      name: newName,
      parentFolderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
      createdAt: folder.createdAt,
      updatedAt: nowIso,
    };

    const updatedSubFolders: DemoFolderRecord[] = descendantFolders.map((sub) => {
      const subNewPath = normalizeVirtualPath(newFolderPath + sub.virtualPath.slice(oldFolderPath.length));
      const subParent = getParentDir(subNewPath);
      return {
        ...sub,
        id: formatDemoFolderId(poolId, subNewPath),
        virtualPath: subNewPath,
        parentFolderId: subParent === '/' ? null : formatDemoFolderId(poolId, subParent),
        updatedAt: nowIso,
      };
    });

    const updatedFiles: DemoFileRecord[] = descendantFiles.map((f) => {
      const fileNewPath = f.virtualPath.startsWith(`${oldFolderPath}/`)
        ? normalizeVirtualPath(newFolderPath + f.virtualPath.slice(oldFolderPath.length))
        : joinDemoPath(newFolderPath, f.name);
      const fileParent = getParentDir(fileNewPath);
      return {
        ...f,
        virtualPath: fileNewPath,
        folderId: fileParent === '/' ? null : formatDemoFolderId(poolId, fileParent),
        updatedAt: nowIso,
      };
    });

    await runStoreMutation(['folders', 'files'], (tx) => {
      const foldersStore = tx.objectStore('folders');
      const filesStore = tx.objectStore('files');
      for (const id of foldersToDeleteIds) foldersStore.delete(id);
      foldersStore.put(newFolderRecord);
      for (const sf of updatedSubFolders) foldersStore.put(sf);
      for (const uf of updatedFiles) filesStore.put(uf);
    });

    return { success: true, oldPath: oldFolderPath, newPath: newFolderPath };
  });
}

export async function handleMoveItems(input: {
  items: Array<{ kind: 'file' | 'folder'; id: string }>;
  targetFolderPath: string;
  poolId?: number;
  conflictMode?: 'reject' | 'skip' | 'keep_both' | 'overwrite';
}): Promise<DemoMoveResult[]> {
  return withDemoWriteLock(async () => {
    const poolId = input.poolId ?? 1;
    const conflictMode = input.conflictMode ?? 'reject';
    const state = await loadDemoState();
    assertNotSharePool(state, poolId, 'Moving items inside Share Pool is disabled');

    const destFolder = normalizeVirtualPath(input.targetFolderPath);
    assertDemoFolderPathNotOccupiedByFile(destFolder, poolId, state.files);

    const poolFiles = state.files.filter((f) => f.poolId === poolId);
    const poolFolders = state.folders.filter((f) => f.poolId === poolId);

    const activeFileByPath = new Map<string, DemoFileRecord>();
    for (const f of poolFiles) {
      if (!f.isTrashed) activeFileByPath.set(f.virtualPath, f);
    }
    const folderByPath = new Map<string, DemoFolderRecord>(poolFolders.map((f) => [f.virtualPath, f]));

    type Resolved =
      | { kind: 'file'; file: DemoFileRecord }
      | { kind: 'folder'; folder: DemoFolderRecord }
      | { kind: 'missing'; id: string; resolvedKind: 'file' | 'folder' };

    const resolved: Resolved[] = [];
    const seenIds = new Set<string>();
    const selectedFolderPaths: string[] = [];
    const selectedFileIds = new Set<string>();

    for (const item of input.items) {
      if (item.kind === 'file') {
        const file = poolFiles.find((f) => f.id === item.id || f.virtualPath === item.id);
        if (!file) {
          resolved.push({ kind: 'missing', id: item.id, resolvedKind: 'file' });
          continue;
        }
        if (seenIds.has(file.id)) continue;
        seenIds.add(file.id);
        selectedFileIds.add(file.id);
        resolved.push({ kind: 'file', file });
      } else {
        const folder = poolFolders.find((f) => f.id === item.id || f.virtualPath === item.id);
        if (!folder) {
          resolved.push({ kind: 'missing', id: item.id, resolvedKind: 'folder' });
          continue;
        }
        if (seenIds.has(folder.id)) continue;
        seenIds.add(folder.id);
        selectedFolderPaths.push(folder.virtualPath);
        resolved.push({ kind: 'folder', folder });
      }
    }

    const pruned = resolved.filter((entry) => {
      if (entry.kind === 'missing') return true;
      const itemPath = entry.kind === 'file' ? entry.file.virtualPath : entry.folder.virtualPath;
      return !selectedFolderPaths.some((anc) => anc !== itemPath && isDescendantPath(itemPath, anc));
    });

    interface MoveStagingState {
      claimedFilePaths: Set<string>;
      claimedSourceByPath: Map<string, DemoFileRecord>;
      claimedFolderPaths: Set<string>;
      overwriteTargets: Map<string, DemoFileRecord>;
      fileMutations: Map<string, DemoFileRecord>;
      foldersToEnsure: Set<string>;
      cleanCount: number;
    }

    const results: DemoMoveResult[] = [];
    const conflicts: MoveConflictItem[] = [];

    const batchState: MoveStagingState = {
      claimedFilePaths: new Set<string>(),
      claimedSourceByPath: new Map<string, DemoFileRecord>(),
      claimedFolderPaths: new Set<string>(),
      overwriteTargets: new Map<string, DemoFileRecord>(),
      fileMutations: new Map<string, DemoFileRecord>(),
      foldersToEnsure: new Set<string>(),
      cleanCount: 0,
    };
    const folderDeletes = new Set<string>();
    const folderUpserts = new Map<string, DemoFolderRecord>();

    const nowIso = new Date().toISOString();

    const hasClaimedFile = (candidate: string, stage: MoveStagingState): boolean =>
      batchState.claimedFilePaths.has(candidate) || stage.claimedFilePaths.has(candidate);

    const getClaimedSource = (candidate: string, stage: MoveStagingState): DemoFileRecord | undefined =>
      stage.claimedSourceByPath.get(candidate) ?? batchState.claimedSourceByPath.get(candidate);

    const hasClaimedFolder = (candidate: string, stage: MoveStagingState): boolean =>
      batchState.claimedFolderPaths.has(candidate) || stage.claimedFolderPaths.has(candidate);

    const planSingleFile = (
      source: DemoFileRecord,
      targetDir: string,
      stage: MoveStagingState
    ): { status: 'noop' | 'move' | 'skip' | 'conflict' | 'error'; destPath?: string; error?: string } => {
      const desiredPath = joinDemoPath(targetDir, source.name);
      if (desiredPath === source.virtualPath && !source.isTrashed) {
        stage.claimedFilePaths.add(desiredPath);
        stage.claimedSourceByPath.set(desiredPath, source);
        return { status: 'noop', destPath: desiredPath };
      }

      if (hasClaimedFolder(desiredPath, stage) || folderByPath.has(desiredPath)) {
        return {
          status: 'error',
          destPath: desiredPath,
          error: `A folder named "${source.name}" already exists in the destination folder`,
        };
      }

      const existingActive = activeFileByPath.get(desiredPath);
      const isExistingCollision = Boolean(existingActive && existingActive.id !== source.id);
      const isBatchCollision = hasClaimedFile(desiredPath, stage);

      if (!isExistingCollision && !isBatchCollision) {
        stage.claimedFilePaths.add(desiredPath);
        stage.claimedSourceByPath.set(desiredPath, source);
        stage.cleanCount += 1;
        const parentDir = getParentDir(desiredPath);
        stage.fileMutations.set(source.id, {
          ...source,
          name: getDemoBaseName(desiredPath),
          virtualPath: desiredPath,
          folderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
          isTrashed: false,
          trashedAt: null,
          updatedAt: nowIso,
        });
        return { status: 'move', destPath: desiredPath };
      }

      if (conflictMode === 'reject') {
        const preExisting =
          !isBatchCollision && existingActive && existingActive.id !== source.id
            ? existingActive
            : undefined;
        const compareTarget = preExisting ?? getClaimedSource(desiredPath, stage);
        conflicts.push({
          sourceFileId: source.id,
          sourcePath: source.virtualPath,
          sourceName: source.name,
          sourceSizeBytes: source.sizeBytes,
          sourceUpdatedAt: toEpochSeconds(source.updatedAt),
          destPath: desiredPath,
          ...(preExisting ? { existingFileId: preExisting.id } : {}),
          ...(compareTarget
            ? {
                existingSizeBytes: compareTarget.sizeBytes,
                existingUpdatedAt: toEpochSeconds(compareTarget.updatedAt),
              }
            : {}),
          contentMatch: compareTarget
            ? compareDemoContentMatch(
                source.sizeBytes,
                source.hash,
                compareTarget.sizeBytes,
                compareTarget.hash
              )
            : 'unverified',
          canOverwrite: Boolean(preExisting && !selectedFileIds.has(preExisting.id)),
        });
        return { status: 'conflict', destPath: desiredPath };
      }

      if (conflictMode === 'skip') {
        return { status: 'skip', destPath: source.virtualPath };
      }

      if (
        conflictMode === 'overwrite' &&
        existingActive &&
        existingActive.id !== source.id &&
        !selectedFileIds.has(existingActive.id) &&
        !hasClaimedFile(desiredPath, stage)
      ) {
        stage.overwriteTargets.set(existingActive.id, existingActive);
        stage.claimedFilePaths.add(desiredPath);
        const parentDir = getParentDir(desiredPath);
        stage.fileMutations.set(source.id, {
          ...source,
          name: getDemoBaseName(desiredPath),
          virtualPath: desiredPath,
          folderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
          isTrashed: false,
          trashedAt: null,
          updatedAt: nowIso,
        });
        return { status: 'move', destPath: desiredPath };
      }

      const keepBothPath = allocateUniquePath({
        targetDir,
        baseName: source.name,
        kind: 'file',
        style: 'numbered',
        startCounter: 2,
        skipBase: true,
        isTaken: (candidate) =>
          hasClaimedFile(candidate, stage) ||
          hasClaimedFolder(candidate, stage) ||
          activeFileByPath.has(candidate) ||
          folderByPath.has(candidate),
      });
      stage.claimedFilePaths.add(keepBothPath);
      const parentDir = getParentDir(keepBothPath);
      stage.fileMutations.set(source.id, {
        ...source,
        name: getDemoBaseName(keepBothPath),
        virtualPath: keepBothPath,
        folderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
        isTrashed: false,
        trashedAt: null,
        updatedAt: nowIso,
      });
      return { status: 'move', destPath: keepBothPath };
    };

    if (destFolder !== '/') batchState.foldersToEnsure.add(destFolder);

    for (const entry of pruned) {
      if (entry.kind === 'missing') {
        results.push({
          id: entry.id,
          kind: entry.resolvedKind,
          type: entry.resolvedKind,
          oldPath: entry.id,
          newPath: '',
          success: false,
          error: entry.resolvedKind === 'folder' ? 'Folder not found' : 'File not found',
        });
        continue;
      }

      if (entry.kind === 'file') {
        const res = planSingleFile(entry.file, destFolder, batchState);
        if (res.status === 'noop' || res.status === 'move') {
          results.push({
            id: entry.file.id,
            kind: 'file',
            type: 'file',
            oldPath: entry.file.virtualPath,
            newPath: res.destPath ?? entry.file.virtualPath,
            success: true,
          });
        } else if (res.status === 'skip') {
          results.push({
            id: entry.file.id,
            kind: 'file',
            type: 'file',
            oldPath: entry.file.virtualPath,
            newPath: entry.file.virtualPath,
            success: true,
            skipped: true,
          });
        } else if (res.status === 'error') {
          results.push({
            id: entry.file.id,
            kind: 'file',
            type: 'file',
            oldPath: entry.file.virtualPath,
            newPath: res.destPath ?? '',
            success: false,
            error: res.error,
          });
        }
        continue;
      }

      const folder = entry.folder;
      const oldFolderPath = folder.virtualPath;
      if (destFolder === oldFolderPath || isDescendantPath(destFolder, oldFolderPath)) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: '',
          success: false,
          error: 'Cannot move a folder into itself or a subfolder',
        });
        continue;
      }

      const newFolderPath = joinDemoPath(destFolder, folder.name);
      if (newFolderPath === oldFolderPath) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          success: true,
        });
        continue;
      }

      if (activeFileByPath.has(newFolderPath) || batchState.claimedFilePaths.has(newFolderPath)) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          success: false,
          error: `A file named "${folder.name}" already exists in the destination folder`,
        });
        continue;
      }

      const descendantFolders = poolFolders.filter((f) => isDescendantPath(f.virtualPath, oldFolderPath));
      const descendantFiles = poolFiles.filter(
        (f) => isDescendantPath(f.virtualPath, oldFolderPath) || f.folderId === folder.id
      );

      let subTypeError: string | null = null;
      for (const sub of descendantFolders) {
        const subDest = normalizeVirtualPath(newFolderPath + sub.virtualPath.slice(oldFolderPath.length));
        if (activeFileByPath.has(subDest) || batchState.claimedFilePaths.has(subDest)) {
          subTypeError = `A file named "${sub.name}" already exists at "${subDest}"`;
          break;
        }
      }
      if (subTypeError) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          success: false,
          error: subTypeError,
        });
        continue;
      }

      const folderStage: MoveStagingState = {
        claimedFilePaths: new Set<string>(),
        claimedSourceByPath: new Map<string, DemoFileRecord>(),
        claimedFolderPaths: new Set<string>(),
        overwriteTargets: new Map<string, DemoFileRecord>(),
        fileMutations: new Map<string, DemoFileRecord>(),
        foldersToEnsure: new Set<string>(),
        cleanCount: 0,
      };
      folderStage.claimedFolderPaths.add(newFolderPath);
      folderStage.foldersToEnsure.add(newFolderPath);
      for (const sub of descendantFolders) {
        const subDest = normalizeVirtualPath(newFolderPath + sub.virtualPath.slice(oldFolderPath.length));
        folderStage.claimedFolderPaths.add(subDest);
        folderStage.foldersToEnsure.add(subDest);
      }

      let folderConflictHit = false;
      let folderFileError: string | null = null;
      let skippedInFolder = 0;

      for (const df of descendantFiles) {
        const rel = df.virtualPath.startsWith(`${oldFolderPath}/`)
          ? df.virtualPath.slice(oldFolderPath.length)
          : `/${df.name}`;
        const targetPath = normalizeVirtualPath(newFolderPath + rel);
        const targetDir = getParentDir(targetPath);

        if (df.isTrashed) {
          folderStage.fileMutations.set(df.id, {
            ...df,
            virtualPath: targetPath,
            folderId: targetDir === '/' ? null : formatDemoFolderId(poolId, targetDir),
            updatedAt: nowIso,
          });
          continue;
        }

        const fileRes = planSingleFile(df, targetDir, folderStage);
        if (fileRes.status === 'conflict') {
          folderConflictHit = true;
        } else if (fileRes.status === 'error') {
          folderFileError = folderFileError ?? (fileRes.error || 'Move conflict');
        } else if (fileRes.status === 'skip') {
          skippedInFolder += 1;
        }
      }

      if (folderFileError) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          success: false,
          error: folderFileError,
        });
        continue;
      }

      if (folderConflictHit) {
        results.push({
          id: folder.id,
          kind: 'folder',
          type: 'folder',
          oldPath: oldFolderPath,
          newPath: newFolderPath,
          success: false,
          error: 'Destination has conflicting files',
        });
        continue;
      }

      for (const p of folderStage.claimedFilePaths) batchState.claimedFilePaths.add(p);
      for (const [p, src] of folderStage.claimedSourceByPath) batchState.claimedSourceByPath.set(p, src);
      for (const p of folderStage.claimedFolderPaths) batchState.claimedFolderPaths.add(p);
      for (const [id, rec] of folderStage.overwriteTargets) batchState.overwriteTargets.set(id, rec);
      for (const [id, rec] of folderStage.fileMutations) batchState.fileMutations.set(id, rec);
      for (const p of folderStage.foldersToEnsure) batchState.foldersToEnsure.add(p);
      batchState.cleanCount += folderStage.cleanCount + 1;

      if (skippedInFolder === 0) {
        folderDeletes.add(folder.id);
        for (const sub of descendantFolders) {
          folderDeletes.add(sub.id);
        }
      }

      results.push({
        id: folder.id,
        kind: 'folder',
        type: 'folder',
        oldPath: oldFolderPath,
        newPath: newFolderPath,
        success: true,
      });
    }

    if (conflictMode === 'reject' && conflicts.length > 0) {
      throw new DemoHttpError(
        409,
        conflicts.length === 1
          ? `"${conflicts[0].sourceName}" already exists in the destination folder`
          : `${conflicts.length} files already exist in the destination folder`,
        'MOVE_CONFLICT',
        { conflicts, cleanCount: batchState.cleanCount }
      );
    }

    if (
      batchState.fileMutations.size > 0 ||
      folderDeletes.size > 0 ||
      batchState.overwriteTargets.size > 0
    ) {
      const existingFolderMap = new Map(poolFolders.map((f) => [f.virtualPath, f]));
      for (const pathToEnsure of batchState.foldersToEnsure) {
        for (const created of ensureFolderChainRecords(poolId, pathToEnsure, existingFolderMap, nowIso)) {
          folderUpserts.set(created.id, created);
        }
      }

      const quotaReclaimByAccount = new Map<string, number>();
      for (const target of batchState.overwriteTargets.values()) {
        quotaReclaimByAccount.set(
          target.accountId,
          (quotaReclaimByAccount.get(target.accountId) ?? 0) + target.sizeBytes
        );
      }

      const updatedAccounts: DemoAccountRecord[] = [];
      for (const [accId, reclaimed] of quotaReclaimByAccount) {
        const acc = state.accounts.find((a) => a.id === accId);
        if (acc) {
          updatedAccounts.push({
            ...acc,
            quotaUsedBytes: Math.max(0, acc.quotaUsedBytes - reclaimed),
            updatedAt: nowIso,
          });
        }
      }

      await runStoreMutation(['files', 'folders', 'accounts'], (tx) => {
        const filesStore = tx.objectStore('files');
        const foldersStore = tx.objectStore('folders');
        const accountsStore = tx.objectStore('accounts');

        for (const target of batchState.overwriteTargets.values()) {
          filesStore.delete(target.id);
        }
        for (const id of folderDeletes) {
          if (!folderUpserts.has(id)) {
            foldersStore.delete(id);
          }
        }
        for (const f of folderUpserts.values()) {
          foldersStore.put(f);
        }
        for (const f of batchState.fileMutations.values()) {
          filesStore.put(f);
        }
        for (const acc of updatedAccounts) {
          accountsStore.put(acc);
        }
      });
    }

    return results;
  });
}

export async function handleCopyItems(input: {
  items: Array<{ kind: 'file' | 'folder'; id: string }>;
  targetFolderPath: string;
  poolId?: number;
}): Promise<DemoCopyResult[]> {
  return withDemoWriteLock(async () => {
    const poolId = input.poolId ?? 1;
    const state = await loadDemoState();
    assertNotSharePool(state, poolId, 'Copying items inside Share Pool is disabled');

    const destFolder = normalizeVirtualPath(input.targetFolderPath);
    assertDemoFolderPathNotOccupiedByFile(destFolder, poolId, state.files);

    const poolFiles = state.files.filter((f) => f.poolId === poolId);
    const poolFolders = state.folders.filter((f) => f.poolId === poolId);

    const occupiedFilePaths = new Set(poolFiles.filter((f) => !f.isTrashed).map((f) => f.virtualPath));
    const occupiedFolderPaths = new Set(poolFolders.map((f) => f.virtualPath));
    const occupiedAny = (p: string) => occupiedFilePaths.has(p) || occupiedFolderPaths.has(p);

    const results: DemoCopyResult[] = [];
    const foldersToEnsure: string[] = destFolder !== '/' ? [destFolder] : [];

    interface CopyTask {
      resultIndex: number;
      isTopLevelFile: boolean;
      source: DemoFileRecord;
      destVirtualPath: string;
    }

    const tasks: CopyTask[] = [];
    const seenIds = new Set<string>();
    const selectedFolderPaths: string[] = [];

    for (const item of input.items) {
      if (item.kind === 'folder') {
        const f = poolFolders.find((x) => x.id === item.id || x.virtualPath === item.id);
        if (f) selectedFolderPaths.push(f.virtualPath);
      }
    }

    for (const item of input.items) {
      if (item.kind === 'file') {
        const file = poolFiles.find((f) => f.id === item.id || f.virtualPath === item.id);
        if (!file) {
          results.push({
            id: item.id,
            kind: 'file',
            type: 'file',
            sourcePath: item.id,
            destPath: '',
            success: false,
            error: 'File not found',
          });
          continue;
        }
        if (
          seenIds.has(file.id) ||
          selectedFolderPaths.some((anc) => isDescendantPath(file.virtualPath, anc))
        ) {
          continue;
        }
        seenIds.add(file.id);

        const destPath = allocateUniquePath({
          targetDir: destFolder,
          baseName: file.name,
          kind: 'file',
          style: 'copy',
          isTaken: occupiedAny,
        });
        occupiedFilePaths.add(destPath);

        const resultIndex = results.length;
        results.push({
          id: file.id,
          kind: 'file',
          type: 'file',
          sourcePath: file.virtualPath,
          destPath,
          success: false,
        });
        tasks.push({ resultIndex, isTopLevelFile: true, source: file, destVirtualPath: destPath });
      } else {
        const folder = poolFolders.find((f) => f.id === item.id || f.virtualPath === item.id);
        if (!folder) {
          results.push({
            id: item.id,
            kind: 'folder',
            type: 'folder',
            sourcePath: item.id,
            destPath: '',
            success: false,
            error: 'Folder not found',
          });
          continue;
        }
        if (
          seenIds.has(folder.id) ||
          selectedFolderPaths.some(
            (anc) => anc !== folder.virtualPath && isDescendantPath(folder.virtualPath, anc)
          )
        ) {
          continue;
        }
        seenIds.add(folder.id);

        const destFolderPath = allocateUniquePath({
          targetDir: destFolder,
          baseName: folder.name,
          kind: 'folder',
          style: 'copy',
          isTaken: occupiedAny,
        });
        occupiedFolderPaths.add(destFolderPath);
        foldersToEnsure.push(destFolderPath);

        const subFolders = poolFolders.filter((sf) => isDescendantPath(sf.virtualPath, folder.virtualPath));
        for (const sf of subFolders) {
          const destSub = normalizeVirtualPath(destFolderPath + sf.virtualPath.slice(folder.virtualPath.length));
          occupiedFolderPaths.add(destSub);
          foldersToEnsure.push(destSub);
        }

        const resultIndex = results.length;
        results.push({
          id: destFolderPath,
          kind: 'folder',
          type: 'folder',
          sourcePath: folder.virtualPath,
          destPath: destFolderPath,
          success: true,
        });

        const subFiles = poolFiles.filter(
          (f) =>
            !f.isTrashed &&
            (isDescendantPath(f.virtualPath, folder.virtualPath) || f.folderId === folder.id)
        );
        for (const sf of subFiles) {
          const rel = sf.virtualPath.startsWith(`${folder.virtualPath}/`)
            ? sf.virtualPath.slice(folder.virtualPath.length)
            : `/${sf.name}`;
          const destFilePath = normalizeVirtualPath(destFolderPath + rel);
          occupiedFilePaths.add(destFilePath);
          tasks.push({
            resultIndex,
            isTopLevelFile: false,
            source: sf,
            destVirtualPath: destFilePath,
          });
        }
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existingFolderMap = new Map(poolFolders.map((f) => [f.virtualPath, f]));
    const newFolders: DemoFolderRecord[] = [];
    for (const fp of foldersToEnsure) {
      newFolders.push(...ensureFolderChainRecords(poolId, fp, existingFolderMap, nowIso));
    }

    const newFiles: DemoFileRecord[] = [];
    const newLogs: DemoTransferLogRecord[] = [];
    const addedBytesByAccount = new Map<string, number>();

    if (tasks.length > 0) {
      const candidates = getEligibleDemoCandidates(poolId, state.accounts, state.transferLogs, nowMs);
      const affinityMap =
        candidates.length > 1 ? buildDemoFolderAffinityMap(poolId, state.files) : undefined;

      const plan = simulateDemoBatchPlacement(
        tasks.map((t) => ({ virtualPath: t.destVirtualPath, sizeBytes: t.source.sizeBytes })),
        candidates,
        affinityMap
      );

      const decisionByPath = new Map(plan.decisions.map((d) => [d.virtualPath, d.accountId]));

      for (const task of tasks) {
        const targetAccId = decisionByPath.get(task.destVirtualPath);
        if (!targetAccId) {
          results[task.resultIndex].success = false;
          results[task.resultIndex].error = 'Insufficient storage headroom';
          continue;
        }

        const newFileId = generateDemoId('file');
        const parentDir = getParentDir(task.destVirtualPath);
        newFiles.push({
          id: newFileId,
          poolId,
          virtualPath: task.destVirtualPath,
          name: getDemoBaseName(task.destVirtualPath),
          sizeBytes: task.source.sizeBytes,
          mimeType: task.source.mimeType,
          hash: task.source.hash,
          accountId: targetAccId,
          driveFileId: generateDemoId('demo-drv'),
          folderId: parentDir === '/' ? null : formatDemoFolderId(poolId, parentDir),
          isTrashed: false,
          trashedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          contentText: task.source.contentText,
        });

        addedBytesByAccount.set(
          targetAccId,
          (addedBytesByAccount.get(targetAccId) ?? 0) + task.source.sizeBytes
        );
        if (task.source.sizeBytes > 0) {
          newLogs.push({
            id: generateDemoId('tx'),
            accountId: targetAccId,
            transferType: 'upload',
            byteCount: task.source.sizeBytes,
            timestamp: nowMs,
          });
        }

        if (task.isTopLevelFile) {
          results[task.resultIndex].id = newFileId;
          results[task.resultIndex].success = true;
        }
      }
    }

    const updatedAccounts: DemoAccountRecord[] = [];
    for (const [accId, addedBytes] of addedBytesByAccount) {
      const acc = state.accounts.find((a) => a.id === accId);
      if (acc) {
        updatedAccounts.push({
          ...acc,
          quotaUsedBytes: acc.quotaUsedBytes + addedBytes,
          updatedAt: nowIso,
        });
      }
    }

    if (newFolders.length > 0 || newFiles.length > 0) {
      await runStoreMutation(['folders', 'files', 'accounts', 'transferLogs'], (tx) => {
        const foldersStore = tx.objectStore('folders');
        const filesStore = tx.objectStore('files');
        const accountsStore = tx.objectStore('accounts');
        const logsStore = tx.objectStore('transferLogs');
        for (const f of newFolders) foldersStore.put(f);
        for (const f of newFiles) filesStore.put(f);
        for (const a of updatedAccounts) accountsStore.put(a);
        for (const l of newLogs) logsStore.put(l);
      });
    }

    return results;
  });
}
