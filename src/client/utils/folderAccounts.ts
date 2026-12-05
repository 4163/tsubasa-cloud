import type { ClientFileRecord, ClientFolder } from '../types.js';
import { normalizeVirtualPath } from './virtualPath.js';

export interface SingleAccountFolderInfo {
  accountId: string;
  totalBytes: number;
}

export function forEachFolderFileHit(
  targetFolders: ClientFolder[],
  files: ClientFileRecord[],
  onHit: (folderId: string, file: ClientFileRecord) => void
): void {
  const folderIdsByPath = new Map<string, string[]>();
  const targetIds = new Set<string>();

  for (const folder of targetFolders) {
    const canonical = normalizeVirtualPath(folder.virtualPath);
    if (canonical === '/') continue;
    targetIds.add(folder.id);
    const existing = folderIdsByPath.get(canonical);
    if (existing) {
      existing.push(folder.id);
    } else {
      folderIdsByPath.set(canonical, [folder.id]);
    }
  }

  if (targetIds.size === 0) return;

  for (const file of files) {
    if (file.isTrashed) continue;
    const vPath = normalizeVirtualPath(file.virtualPath);
    const touchedFolderIds = new Set<string>();

    let slashIdx = vPath.indexOf('/', 1);
    while (slashIdx !== -1) {
      const subPath = vPath.slice(0, slashIdx);
      const ids = folderIdsByPath.get(subPath);
      if (ids) {
        for (const id of ids) {
          if (touchedFolderIds.has(id)) continue;
          touchedFolderIds.add(id);
          onHit(id, file);
        }
      }
      slashIdx = vPath.indexOf('/', slashIdx + 1);
    }

    if (file.folderId && !touchedFolderIds.has(file.folderId) && targetIds.has(file.folderId)) {
      onHit(file.folderId, file);
    }
  }
}

export function buildSingleAccountFolderMap(
  folders: ClientFolder[],
  files: ClientFileRecord[]
): Map<string, SingleAccountFolderInfo> {
  const working = new Map<
    string,
    { accountId: string | null; fileCount: number; totalBytes: number }
  >();

  forEachFolderFileHit(folders, files, (folderId, file) => {
    const size = file.sizeBytes || 0;
    const entry = working.get(folderId);
    if (!entry) {
      working.set(folderId, {
        accountId: file.accountId,
        fileCount: 1,
        totalBytes: size,
      });
      return;
    }
    if (entry.accountId !== file.accountId) {
      entry.accountId = null;
    }
    entry.fileCount += 1;
    entry.totalBytes += size;
  });

  const result = new Map<string, SingleAccountFolderInfo>();
  for (const [id, entry] of working.entries()) {
    if (entry.accountId !== null && entry.fileCount > 0) {
      result.set(id, {
        accountId: entry.accountId,
        totalBytes: entry.totalBytes,
      });
    }
  }
  return result;
}

export function collectFileIdsUnderFolders(
  targetFolders: ClientFolder[],
  files: ClientFileRecord[]
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (targetFolders.length === 0) return result;

  for (const folder of targetFolders) {
    result.set(folder.id, []);
  }

  forEachFolderFileHit(targetFolders, files, (folderId, file) => {
    result.get(folderId)?.push(file.id);
  });

  return result;
}
