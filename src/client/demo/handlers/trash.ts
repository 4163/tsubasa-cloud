import { getParentDir } from '../../utils/virtualPath.js';
import type { DemoAccountRecord, DemoFileRecord } from '../schema.js';
import {
  formatDemoFolderId,
  getDemoBaseName,
  getRecordByKey,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  DemoHttpError,
  assertDemoFolderPathNotOccupiedByFile,
  allocateUniquePath,
  ensureFolderChainRecords,
  projectClientFile,
  computeCleanupOrphanShareLinkIds,
} from './shared.js';

export async function handleListTrash(poolId: number) {
  const state = await loadDemoState();
  return {
    files: state.files.filter((f) => f.poolId === poolId && f.isTrashed).map(projectClientFile),
  };
}

export async function handleTrashFile(fileId: string) {
  return withDemoWriteLock(async () => {
    const file = await getRecordByKey<DemoFileRecord>('files', fileId);
    if (!file) {
      throw new DemoHttpError(404, `File ${fileId} not found`, 'NOT_FOUND');
    }
    if (file.isTrashed) {
      return projectClientFile(file);
    }

    const nowIso = new Date().toISOString();
    const updated: DemoFileRecord = {
      ...file,
      isTrashed: true,
      trashedAt: nowIso,
      updatedAt: nowIso,
    };

    await runStoreMutation(['files'], (tx) => {
      tx.objectStore('files').put(updated);
    });

    return projectClientFile(updated);
  });
}

export async function handleRestoreFile(fileId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const file = state.files.find((f) => f.id === fileId);
    if (!file) {
      throw new DemoHttpError(404, `File ${fileId} not found`, 'NOT_FOUND');
    }

    const strippedCandidate = file.virtualPath.replace(/(?:\.trashed-\d+(?:-[a-zA-Z0-9]+)?)+$/, '');
    const strippedPath =
      strippedCandidate && strippedCandidate !== '/' ? strippedCandidate : file.virtualPath;
    const activePaths = new Set(
      state.files
        .filter((f) => f.poolId === file.poolId && !f.isTrashed && f.id !== file.id)
        .map((f) => f.virtualPath)
    );
    const folderPaths = new Set(
      state.folders.filter((f) => f.poolId === file.poolId).map((f) => f.virtualPath)
    );

    const restoredPath = allocateUniquePath({
      targetDir: getParentDir(strippedPath),
      baseName: getDemoBaseName(strippedPath),
      kind: 'file',
      style: 'restored',
      startCounter: 1,
      isTaken: (p) => activePaths.has(p) || folderPaths.has(p),
    });

    const parentDir = getParentDir(restoredPath);
    if (parentDir !== '/') {
      assertDemoFolderPathNotOccupiedByFile(parentDir, file.poolId, state.files);
    }
    const nowIso = new Date().toISOString();
    const existingFolders = new Map(
      state.folders.filter((f) => f.poolId === file.poolId).map((f) => [f.virtualPath, f])
    );
    const createdFolders =
      parentDir !== '/'
        ? ensureFolderChainRecords(file.poolId, parentDir, existingFolders, nowIso)
        : [];

    const updatedFile: DemoFileRecord = {
      ...file,
      virtualPath: restoredPath,
      name: getDemoBaseName(restoredPath),
      folderId: parentDir === '/' ? null : formatDemoFolderId(file.poolId, parentDir),
      isTrashed: false,
      trashedAt: null,
      updatedAt: nowIso,
    };

    await runStoreMutation(['files', 'folders'], (tx) => {
      const foldersStore = tx.objectStore('folders');
      for (const folder of createdFolders) foldersStore.put(folder);
      tx.objectStore('files').put(updatedFile);
    });

    return projectClientFile(updatedFile);
  });
}

export async function handlePurgeFile(fileId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const file = state.files.find((f) => f.id === fileId);
    if (!file) {
      throw new DemoHttpError(404, `File ${fileId} not found`, 'NOT_FOUND');
    }

    const account = state.accounts.find((a) => a.id === file.accountId);
    const nowIso = new Date().toISOString();
    const updatedAccount: DemoAccountRecord | null = account
      ? {
          ...account,
          quotaUsedBytes: Math.max(0, account.quotaUsedBytes - file.sizeBytes),
          updatedAt: nowIso,
        }
      : null;

    const remainingFiles = state.files.filter((f) => f.id !== fileId);
    const orphanLinkIds = computeCleanupOrphanShareLinkIds(
      file.poolId,
      remainingFiles,
      state.folders,
      state.shareLinks
    );

    await runStoreMutation(['files', 'accounts', 'shareLinks'], (tx) => {
      tx.objectStore('files').delete(fileId);
      if (updatedAccount) {
        tx.objectStore('accounts').put(updatedAccount);
      }
      const linksStore = tx.objectStore('shareLinks');
      for (const id of orphanLinkIds) linksStore.delete(id);
    });

    return projectClientFile(file);
  });
}

export async function handleEmptyTrash(poolId: number) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const trashed = state.files.filter((f) => f.poolId === poolId && f.isTrashed);
    if (trashed.length === 0) {
      return { filesPurged: 0, bytesReclaimed: 0 };
    }

    const bytesByAccount = new Map<string, number>();
    let bytesReclaimed = 0;
    const trashedIds = new Set<string>();
    for (const f of trashed) {
      trashedIds.add(f.id);
      bytesReclaimed += f.sizeBytes;
      bytesByAccount.set(f.accountId, (bytesByAccount.get(f.accountId) ?? 0) + f.sizeBytes);
    }

    const nowIso = new Date().toISOString();
    const updatedAccounts: DemoAccountRecord[] = [];
    for (const [accId, bytes] of bytesByAccount) {
      const acc = state.accounts.find((a) => a.id === accId);
      if (acc) {
        updatedAccounts.push({
          ...acc,
          quotaUsedBytes: Math.max(0, acc.quotaUsedBytes - bytes),
          updatedAt: nowIso,
        });
      }
    }

    const remainingFiles = state.files.filter((f) => !trashedIds.has(f.id));
    const orphanLinkIds = computeCleanupOrphanShareLinkIds(
      poolId,
      remainingFiles,
      state.folders,
      state.shareLinks
    );

    await runStoreMutation(['files', 'accounts', 'shareLinks'], (tx) => {
      const filesStore = tx.objectStore('files');
      const accountsStore = tx.objectStore('accounts');
      const linksStore = tx.objectStore('shareLinks');
      for (const id of trashedIds) filesStore.delete(id);
      for (const acc of updatedAccounts) accountsStore.put(acc);
      for (const id of orphanLinkIds) linksStore.delete(id);
    });

    return {
      filesPurged: trashed.length,
      bytesReclaimed,
    };
  });
}
