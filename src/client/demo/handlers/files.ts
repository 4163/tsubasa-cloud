import { normalizeVirtualPath } from '../../utils/virtualPath.js';
import type { DemoFileRecord } from '../schema.js';
import {
  formatDemoFolderId,
  getDemoBaseName,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  DemoHttpError,
  assertDemoFolderPathNotOccupiedByFile,
  assertNotSharePool,
  validateNameOrThrow,
  ensureFolderChainRecords,
  isDescendantPath,
  projectClientFile,
  projectClientFolder,
} from './shared.js';

export async function handleListFiles(poolId: number, folderPath = '/', mode: 'tree' | 'dir' = 'tree') {
  const state = await loadDemoState();
  const normPath = normalizeVirtualPath(folderPath);

  if (mode === 'dir') {
    const targetFolderId = normPath === '/' ? null : formatDemoFolderId(poolId, normPath);
    const matchingFiles = state.files
      .filter((f) => f.poolId === poolId && !f.isTrashed && f.folderId === targetFolderId)
      .map(projectClientFile);
    const matchingFolders = state.folders
      .filter((f) => f.poolId === poolId && f.parentFolderId === targetFolderId)
      .map(projectClientFolder);

    return {
      currentPath: normPath,
      folders: matchingFolders,
      files: matchingFiles,
    };
  }

  return {
    currentPath: normPath,
    folders: state.folders.filter((f) => f.poolId === poolId).map(projectClientFolder),
    files: state.files.filter((f) => f.poolId === poolId && !f.isTrashed).map(projectClientFile),
  };
}

export async function handleListFolders(poolId: number) {
  const state = await loadDemoState();
  return {
    folders: state.folders.filter((f) => f.poolId === poolId).map(projectClientFolder),
  };
}

export async function handleCreateFolder(input: {
  virtualPath: string;
  name: string;
  poolId?: number;
}) {
  return withDemoWriteLock(async () => {
    const poolId = input.poolId ?? 1;
    const state = await loadDemoState();
    assertNotSharePool(state, poolId, 'Creating folders directly in Share Pool is disabled');

    const trimmedName = validateNameOrThrow(input.name, 'Folder name');
    const normalizedPath = normalizeVirtualPath(input.virtualPath);
    if (normalizedPath === '/') {
      throw new DemoHttpError(400, 'Invalid folder path');
    }
    for (const seg of normalizedPath.split('/').filter(Boolean)) {
      validateNameOrThrow(seg, 'Folder name');
    }
    if (getDemoBaseName(normalizedPath) !== trimmedName) {
      throw new DemoHttpError(400, 'Folder name does not match the basename of virtualPath');
    }

    const poolFolders = state.folders.filter((f) => f.poolId === poolId);
    if (poolFolders.some((f) => f.virtualPath === normalizedPath)) {
      throw new DemoHttpError(
        409,
        `A folder named "${trimmedName}" already exists in this directory`,
        'FOLDER_EXISTS'
      );
    }
    if (
      state.files.some(
        (f) => f.poolId === poolId && !f.isTrashed && f.virtualPath === normalizedPath
      )
    ) {
      throw new DemoHttpError(
        409,
        `A file named "${trimmedName}" already exists in this directory`,
        'ITEM_EXISTS'
      );
    }
    assertDemoFolderPathNotOccupiedByFile(normalizedPath, poolId, state.files);

    const existingByPath = new Map(poolFolders.map((f) => [f.virtualPath, f]));
    const created = ensureFolderChainRecords(
      poolId,
      normalizedPath,
      existingByPath,
      new Date().toISOString()
    );

    await runStoreMutation(['folders'], (tx) => {
      const store = tx.objectStore('folders');
      for (const folder of created) {
        store.put(folder);
      }
    });

    return {
      id: formatDemoFolderId(poolId, normalizedPath),
      poolId,
      virtualPath: normalizedPath,
      name: trimmedName,
    };
  });
}

export async function handleDeleteFolder(query: {
  virtualPath?: string;
  path?: string;
  id?: string;
  poolId: number;
}) {
  return withDemoWriteLock(async () => {
    const { poolId } = query;
    const state = await loadDemoState();
    const rawPath = query.virtualPath || query.path;

    let normPath: string;
    if (rawPath) {
      normPath = normalizeVirtualPath(rawPath);
    } else if (query.id) {
      const found = state.folders.find((f) => f.id === query.id && f.poolId === poolId);
      if (!found) {
        throw new DemoHttpError(404, 'Folder not found', 'NOT_FOUND');
      }
      normPath = found.virtualPath;
    } else {
      throw new DemoHttpError(400, 'virtualPath query parameter required');
    }

    if (normPath === '/') {
      throw new DemoHttpError(400, 'Cannot delete root folder');
    }

    const folderId = formatDemoFolderId(poolId, normPath);
    const nowIso = new Date().toISOString();

    const filesToTrash: DemoFileRecord[] = [];
    for (const f of state.files) {
      if (
        f.poolId === poolId &&
        !f.isTrashed &&
        (isDescendantPath(f.virtualPath, normPath) || f.folderId === folderId)
      ) {
        filesToTrash.push({
          ...f,
          isTrashed: true,
          trashedAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }

    const foldersToDelete = state.folders.filter(
      (f) => f.poolId === poolId && (f.virtualPath === normPath || isDescendantPath(f.virtualPath, normPath))
    );

    const remainingFilesInSubtree = state.files.some(
      (f) =>
        f.poolId === poolId &&
        (isDescendantPath(f.virtualPath, normPath) || f.folderId === folderId)
    );
    const shareLinksToDelete = !remainingFilesInSubtree
      ? state.shareLinks
          .filter((l) => l.poolId === poolId && `/${l.batchFolderName}` === normPath)
          .map((l) => l.id)
      : [];

    await runStoreMutation(['files', 'folders', 'shareLinks'], (tx) => {
      const filesStore = tx.objectStore('files');
      const foldersStore = tx.objectStore('folders');
      const linksStore = tx.objectStore('shareLinks');
      for (const f of filesToTrash) {
        filesStore.put(f);
      }
      for (const folder of foldersToDelete) {
        foldersStore.delete(folder.id);
      }
      for (const linkId of shareLinksToDelete) {
        linksStore.delete(linkId);
      }
    });

    return {
      success: true,
      virtualPath: normPath,
      trashedCount: filesToTrash.length,
    };
  });
}
