import type {
  AccountItem,
  ClientFileRecord,
  ClientFolder,
  SortColumn,
  SortDirection,
} from '../types.js';
import type { SingleAccountFolderInfo } from './folderAccounts.js';

export function formatDate(dateValue: Date | number | string | null | undefined): string {
  if (!dateValue) return '—';
  const d = dateValue instanceof Date ? dateValue : new Date(dateValue);
  return isNaN(d.getTime())
    ? '—'
    : d.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export interface FolderSortContext {
  folderSizeMap?: ReadonlyMap<string, number>;
  folderModifiedMap?: ReadonlyMap<string, number>;
  singleAccountFolders?: ReadonlyMap<string, SingleAccountFolderInfo>;
  accountById?: ReadonlyMap<string, AccountItem>;
  canTransfer?: boolean;
  useVirtualPathName?: boolean;
}

export interface FileSortContext {
  accountById?: ReadonlyMap<string, AccountItem>;
  canTransfer?: boolean;
  useVirtualPathName?: boolean;
}

export function getDefaultSortDirection(column: SortColumn): SortDirection {
  return column === 'date' || column === 'size' ? 'desc' : 'asc';
}

export function getNextSortDirection(
  column: SortColumn,
  isActive: boolean,
  currentDirection: SortDirection
): SortDirection {
  if (isActive) {
    return currentDirection === 'asc' ? 'desc' : 'asc';
  }
  return getDefaultSortDirection(column);
}

function getRenderedAccountLabel(
  accountId: string,
  accountById: ReadonlyMap<string, AccountItem> | undefined,
  canTransfer: boolean
): string {
  const acc = accountById?.get(accountId);
  if (canTransfer) {
    return acc?.displayName?.trim() || acc?.email || accountId;
  }
  return acc?.email || acc?.displayName?.trim() || accountId;
}

function compareDisplayNameAndId(
  a: { id: string; name: string; virtualPath: string },
  b: { id: string; name: string; virtualPath: string },
  useVirtualPathName: boolean
): number {
  const labelA = useVirtualPathName ? a.virtualPath : a.name;
  const labelB = useVirtualPathName ? b.virtualPath : b.name;
  const cmp = nameCollator.compare(labelA, labelB);
  if (cmp !== 0) return cmp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortFolders(
  foldersList: ClientFolder[],
  column: SortColumn,
  direction: SortDirection,
  ctx?: FolderSortContext
): ClientFolder[] {
  const useVirtualPathName = Boolean(ctx?.useVirtualPathName);
  const canTransfer = Boolean(ctx?.canTransfer);

  return [...foldersList].sort((a, b) => {
    if (column === 'name') {
      const cmp = nameCollator.compare(
        useVirtualPathName ? a.virtualPath : a.name,
        useVirtualPathName ? b.virtualPath : b.name
      );
      if (cmp !== 0) return direction === 'asc' ? cmp : -cmp;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (column === 'account') {
      const infoA = ctx?.singleAccountFolders?.get(a.id);
      const infoB = ctx?.singleAccountFolders?.get(b.id);
      const rankA = infoA ? 1 : 0;
      const rankB = infoB ? 1 : 0;
      if (rankA !== rankB) {
        const rankDiff = rankA - rankB;
        return direction === 'asc' ? rankDiff : -rankDiff;
      }
      if (infoA && infoB) {
        const labelA = getRenderedAccountLabel(infoA.accountId, ctx?.accountById, canTransfer);
        const labelB = getRenderedAccountLabel(infoB.accountId, ctx?.accountById, canTransfer);
        const labelCmp = nameCollator.compare(labelA, labelB);
        if (labelCmp !== 0) return direction === 'asc' ? labelCmp : -labelCmp;
        const idCmp = nameCollator.compare(infoA.accountId, infoB.accountId);
        if (idCmp !== 0) return idCmp;
      }
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    if (column === 'size') {
      const sizeA = ctx?.folderSizeMap?.get(a.id) ?? 0;
      const sizeB = ctx?.folderSizeMap?.get(b.id) ?? 0;
      const diff = sizeA - sizeB;
      if (diff !== 0) return direction === 'asc' ? diff : -diff;
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    if (column === 'date') {
      const timeA = ctx?.folderModifiedMap?.get(a.id) ?? (new Date(a.updatedAt).getTime() || 0);
      const timeB = ctx?.folderModifiedMap?.get(b.id) ?? (new Date(b.updatedAt).getTime() || 0);
      const diff = timeA - timeB;
      if (diff !== 0) return direction === 'asc' ? diff : -diff;
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    return compareDisplayNameAndId(a, b, useVirtualPathName);
  });
}

export function sortFiles(
  filesList: ClientFileRecord[],
  column: SortColumn,
  direction: SortDirection,
  isTrash: boolean,
  ctx?: FileSortContext
): ClientFileRecord[] {
  const useVirtualPathName = Boolean(ctx?.useVirtualPathName);
  const canTransfer = Boolean(ctx?.canTransfer);

  return [...filesList].sort((a, b) => {
    if (column === 'name') {
      const cmp = nameCollator.compare(
        useVirtualPathName ? a.virtualPath : a.name,
        useVirtualPathName ? b.virtualPath : b.name
      );
      if (cmp !== 0) return direction === 'asc' ? cmp : -cmp;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }
    if (column === 'account') {
      const labelA = getRenderedAccountLabel(a.accountId, ctx?.accountById, canTransfer);
      const labelB = getRenderedAccountLabel(b.accountId, ctx?.accountById, canTransfer);
      const labelCmp = nameCollator.compare(labelA, labelB);
      if (labelCmp !== 0) return direction === 'asc' ? labelCmp : -labelCmp;
      const idCmp = nameCollator.compare(a.accountId, b.accountId);
      if (idCmp !== 0) return idCmp;
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    if (column === 'size') {
      const diff = a.sizeBytes - b.sizeBytes;
      if (diff !== 0) return direction === 'asc' ? diff : -diff;
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    if (column === 'date') {
      const dateA = isTrash ? (a.trashedAt || a.updatedAt) : a.updatedAt;
      const dateB = isTrash ? (b.trashedAt || b.updatedAt) : b.updatedAt;
      const timeA = new Date(dateA).getTime() || 0;
      const timeB = new Date(dateB).getTime() || 0;
      const diff = timeA - timeB;
      if (diff !== 0) return direction === 'asc' ? diff : -diff;
      return compareDisplayNameAndId(a, b, useVirtualPathName);
    }
    return 0;
  });
}

export const SESSION_SORT_COL_KEY = 'tsubasa-filetable-sort-column';
export const SESSION_SORT_DIR_KEY = 'tsubasa-filetable-sort-direction';
export const SESSION_TRASH_SORT_COL_KEY = 'tsubasa-trash-sort-column';
export const SESSION_TRASH_SORT_DIR_KEY = 'tsubasa-trash-sort-direction';

export function getSessionSortColumn(
  fallback: SortColumn = 'name',
  isTrash: boolean = false
): SortColumn {
  if (typeof window === 'undefined') return fallback;
  const key = isTrash ? SESSION_TRASH_SORT_COL_KEY : SESSION_SORT_COL_KEY;
  try {
    const val = window.sessionStorage.getItem(key);
    if (val === 'name' || val === 'account' || val === 'size' || val === 'date') {
      return val;
    }
  } catch {
    // sessionStorage not accessible
  }
  return fallback;
}

export function getSessionSortDirection(
  fallback: SortDirection = 'asc',
  isTrash: boolean = false
): SortDirection {
  if (typeof window === 'undefined') return fallback;
  const key = isTrash ? SESSION_TRASH_SORT_DIR_KEY : SESSION_SORT_DIR_KEY;
  try {
    const val = window.sessionStorage.getItem(key);
    if (val === 'asc' || val === 'desc') {
      return val;
    }
  } catch {
    // sessionStorage not accessible
  }
  return fallback;
}
