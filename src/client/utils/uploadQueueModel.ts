import { DAILY_UPLOAD_LIMIT_BYTES, evaluateAccountTransferCandidate } from './accountTransfer.js';
import { MAX_SINGLE_FILE_BYTES } from '../../shared/storageLimits.js';
import type {
  AccountItem,
  ExistingPoolFile,
  FileProgressState,
  PlacementItemPreview,
  StagedItem,
  UploadConflictAction,
  UploadContentMatchStatus,
} from '../types.js';

export interface NormalizedUploadItem {
  file: File;
  virtualPath: string;
  key: string;
}

export interface UploadFolderGroup {
  key: string;
  name: string;
  folderPath: string;
  items: NormalizedUploadItem[];
  subfolderCount: number;
  totalBytes: number;
}

export interface UploadFolderSummary {
  rejectedCount: number;
  skippedCount: number;
  queuedCount: number;
  completedCount: number;
  uploadingCount: number;
  pausedCount: number;
  errorCount: number;
  cancelledCount: number;
  identicalSkippedCount: number;
  actionableCount: number;
  actionableBytes: number;
  replacedBytes: number;
  loadedBytes: number;
  editableConflictCount: number;
  uniformFolderConflictAction: UploadConflictAction | null;
  targetAccountCount: number;
  singleTargetAccId: string | null;
  folderCanFitReplace: boolean;
  folderCanFitKeepBoth: boolean;
}

export type UploadDisplayRow =
  | { kind: 'section_header'; key: string; title: string; count: number }
  | { kind: 'loose_file'; key: string; item: NormalizedUploadItem }
  | { kind: 'folder_group'; key: string; group: UploadFolderGroup }
  | { kind: 'folder_child_file'; key: string; item: NormalizedUploadItem; parentFolderPath: string }
  | { kind: 'empty_folder'; key: string; name: string; folderPath: string };

export interface PoolTransferBudgets {
  totalPoolHeadroom: number;
  totalPoolUploadBudget: number;
  canHoldFile: (
    sizeBytes: number,
    existingFile?: Pick<ExistingPoolFile, 'accountId' | 'sizeBytes'>
  ) => boolean;
}

export function normalizeStagedFiles(
  stagedFiles: Array<File | StagedItem>,
  currentPath: string
): NormalizedUploadItem[] {
  return stagedFiles.map((item, index) => {
    if ('virtualPath' in item && 'file' in item) {
      const vPath = item.virtualPath.startsWith('/') ? item.virtualPath : '/' + item.virtualPath;
      return {
        file: item.file,
        virtualPath: vPath,
        key: `${vPath}::${index}`,
      };
    }
    const rel = (item as File & { webkitRelativePath?: string }).webkitRelativePath || item.name;
    const cleanBase = currentPath === '/' ? '' : currentPath;
    const vPath = `${cleanBase}/${rel}`.replace(/\/+/g, '/');
    return {
      file: item,
      virtualPath: vPath,
      key: `${vPath}::${index}`,
    };
  });
}

function normalizeUploadPath(path: string): string {
  return `/${path}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

function getUploadAncestorPaths(path: string): string[] {
  const ancestors: string[] = [];
  let end = path.lastIndexOf('/');
  while (end > 0) {
    ancestors.push(path.slice(0, end));
    end = path.lastIndexOf('/', end - 1);
  }
  return ancestors;
}

export function mergeDroppedUpload(
  stagedFiles: Array<File | StagedItem>,
  stagedEmptyFolders: string[],
  dropped: { files: StagedItem[]; emptyFolders: string[] },
  targetPath: string
) {
  const files = [...stagedFiles];
  const existing = new Map(
    normalizeStagedFiles(stagedFiles, targetPath).map((item) => [normalizeUploadPath(item.virtualPath), item.file])
  );
  const oldEmptyFolders = new Set(stagedEmptyFolders.map(normalizeUploadPath).filter((path) => path !== '/'));
  const occupiedFolders = new Set<string>(['/', ...oldEmptyFolders]);
  for (const path of [...existing.keys(), ...oldEmptyFolders]) {
    for (const ancestor of getUploadAncestorPaths(path)) occupiedFolders.add(ancestor);
  }
  const populatedFolders = new Set<string>();
  let duplicateFileCount = 0;
  let firstAcceptedPath: string | null = null;
  const conflictingPaths: string[] = [];
  for (const item of dropped.files) {
    const virtualPath = normalizeUploadPath(item.virtualPath);
    const previous = existing.get(virtualPath);
    if (previous) {
      if (previous.size === item.file.size && previous.lastModified === item.file.lastModified) {
        duplicateFileCount += 1;
      } else {
        conflictingPaths.push(virtualPath);
      }
      continue;
    }
    const ancestors = getUploadAncestorPaths(virtualPath);
    if (occupiedFolders.has(virtualPath) || ancestors.some((path) => existing.has(path))) {
      conflictingPaths.push(virtualPath);
      continue;
    }
    files.push({ file: item.file, virtualPath });
    existing.set(virtualPath, item.file);
    firstAcceptedPath ??= virtualPath;
    for (const ancestor of ancestors) {
      occupiedFolders.add(ancestor);
      populatedFolders.add(ancestor);
    }
  }
  const acceptedEmptyFolders = new Set(oldEmptyFolders);
  for (const rawPath of dropped.emptyFolders) {
    const path = normalizeUploadPath(rawPath);
    if (path === '/') continue;
    const ancestors = getUploadAncestorPaths(path);
    if (existing.has(path) || ancestors.some((ancestor) => existing.has(ancestor))) {
      conflictingPaths.push(path);
      continue;
    }
    if (occupiedFolders.has(path)) continue;
    acceptedEmptyFolders.add(path);
    occupiedFolders.add(path);
    for (const ancestor of ancestors) {
      occupiedFolders.add(ancestor);
      populatedFolders.add(ancestor);
    }
  }
  const emptyFolders = [...acceptedEmptyFolders].filter((path) => !populatedFolders.has(path));
  const addedEmptyFolders = emptyFolders.filter((path) => !oldEmptyFolders.has(path));
  firstAcceptedPath ??= addedEmptyFolders[0] ?? null;
  return {
    files,
    emptyFolders,
    addedFileCount: files.length - stagedFiles.length,
    addedEmptyFolderCount: addedEmptyFolders.length,
    duplicateFileCount,
    conflictingPaths,
    firstAcceptedPath,
  };
}

export function subtractPendingAccountBytes(
  accounts: AccountItem[],
  pendingBytesByAccount: ReadonlyMap<string, number>
): AccountItem[] {
  if (pendingBytesByAccount.size === 0) return accounts;
  return accounts.map((acc) => {
    const pending = Math.max(0, pendingBytesByAccount.get(acc.id) ?? 0);
    if (pending === 0) return acc;
    const nextHeadroom = Math.max(0, acc.headroomBytes - pending);
    if (!acc.transferStats) {
      return {
        ...acc,
        headroomBytes: nextHeadroom,
      };
    }
    const nextRemaining = Math.max(0, acc.transferStats.remainingUploadBytes24h - pending);
    return {
      ...acc,
      headroomBytes: nextHeadroom,
      transferStats: {
        ...acc.transferStats,
        uploadedBytes24h: acc.transferStats.uploadedBytes24h + pending,
        remainingUploadBytes24h: nextRemaining,
        isUploadRateLimited: nextRemaining <= 0,
      },
    };
  });
}

export function computePoolTransferBudgets(accounts: AccountItem[]): PoolTransferBudgets {
  if (accounts.length === 0) {
    return {
      totalPoolHeadroom: Infinity,
      totalPoolUploadBudget: Infinity,
      canHoldFile: () => true,
    };
  }

  const activeEligible = accounts.filter((acc) => !acc.isDisabled && acc.authorized);
  const headroomSum = activeEligible.reduce((sum, acc) => sum + Math.max(0, acc.headroomBytes), 0);
  const budgetSum = activeEligible.reduce(
    (sum, acc) => sum + Math.max(0, acc.transferStats?.remainingUploadBytes24h ?? DAILY_UPLOAD_LIMIT_BYTES),
    0
  );

  return {
    totalPoolHeadroom: headroomSum,
    totalPoolUploadBudget: budgetSum,
    canHoldFile: (
      sizeBytes: number,
      existingFile?: Pick<ExistingPoolFile, 'accountId' | 'sizeBytes'>
    ) =>
      activeEligible.some((acc) =>
        evaluateAccountTransferCandidate(acc, sizeBytes, {
          freedBytes:
            existingFile && acc.id === existingFile.accountId ? existingFile.sizeBytes : 0,
        }).canHold
      ),
  };
}

export function computeUploadByteStats(
  normalizedItems: NormalizedUploadItem[],
  actionableItems: NormalizedUploadItem[],
  conflictsByPath: Record<string, ExistingPoolFile>,
  conflictActions: Record<string, UploadConflictAction>
) {
  let totalBytes = 0;
  for (const it of normalizedItems) {
    totalBytes += it.file.size;
  }
  let actionableBytes = 0;
  let replacedBytes = 0;
  for (const it of actionableItems) {
    actionableBytes += it.file.size;
    const existing = conflictsByPath[it.virtualPath];
    if (existing && conflictActions[it.key] === 'replace') {
      replacedBytes += existing.sizeBytes;
    }
  }
  const allRejected =
    normalizedItems.length > 0 && normalizedItems.every((it) => it.file.size > MAX_SINGLE_FILE_BYTES);

  return {
    totalBytes,
    actionableBytes,
    replacedBytes,
    netDeltaBytes: actionableBytes - replacedBytes,
    allRejected,
  };
}

export function buildUploadDisplayModel(
  normalizedItems: NormalizedUploadItem[],
  stagedEmptyFolders: string[],
  currentPath: string,
  expandedFolders: Record<string, boolean>
): { folderGroupByKey: Map<string, UploadFolderGroup>; displayRows: UploadDisplayRow[] } {
  const normalizedBase = currentPath === '/' ? '' : currentPath.replace(/\/+$/, '');
  const getRelAndBase = (vPath: string) => {
    if (normalizedBase && vPath.startsWith(`${normalizedBase}/`)) {
      return { rel: vPath.slice(normalizedBase.length + 1), base: normalizedBase };
    }
    return { rel: vPath.replace(/^\/+/, ''), base: '' };
  };

  type MutableGroup = UploadFolderGroup & { subfolders: Set<string> };
  const topEntries: Array<
    | { kind: 'loose_file'; item: NormalizedUploadItem }
    | { kind: 'folder'; group: MutableGroup }
  > = [];
  const groupByPath = new Map<string, MutableGroup>();

  const recordNestedDirs = (group: MutableGroup, relWithinFolder: string) => {
    const parts = relWithinFolder.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      group.subfolders.add(acc);
    }
  };

  for (const item of normalizedItems) {
    const { rel, base } = getRelAndBase(item.virtualPath);
    const slashIdx = rel.indexOf('/');
    if (slashIdx === -1) {
      topEntries.push({ kind: 'loose_file', item });
      continue;
    }

    const topFolderName = rel.slice(0, slashIdx);
    const folderPath = base ? `${base}/${topFolderName}` : `/${topFolderName}`;
    let group = groupByPath.get(folderPath);
    if (!group) {
      group = {
        key: `folder::${folderPath}`,
        name: topFolderName,
        folderPath,
        items: [],
        subfolderCount: 0,
        totalBytes: 0,
        subfolders: new Set<string>(),
      };
      groupByPath.set(folderPath, group);
      topEntries.push({ kind: 'folder', group });
    }
    group.items.push(item);
    group.totalBytes += item.file.size;

    const remainder = rel.slice(slashIdx + 1);
    const lastSlash = remainder.lastIndexOf('/');
    if (lastSlash > 0) {
      recordNestedDirs(group, remainder.slice(0, lastSlash));
    }
  }

  const seenEmptyPaths = new Set<string>();
  const standaloneEmptyFolders: Array<{ key: string; name: string; folderPath: string }> = [];
  for (const rawEmptyPath of stagedEmptyFolders) {
    const emptyPath = rawEmptyPath.startsWith('/') ? rawEmptyPath : `/${rawEmptyPath}`;
    const normalizedEmptyPath = emptyPath.replace(/\/+$/, '') || '/';
    if (seenEmptyPaths.has(normalizedEmptyPath)) continue;
    seenEmptyPaths.add(normalizedEmptyPath);
    const { rel, base } = getRelAndBase(normalizedEmptyPath);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    const topFolderName = parts[0];
    const topFolderPath = base ? `${base}/${topFolderName}` : `/${topFolderName}`;
    const existingGroup = groupByPath.get(topFolderPath);
    if (existingGroup) {
      if (parts.length > 1) {
        recordNestedDirs(existingGroup, parts.slice(1).join('/'));
      }
    } else {
      standaloneEmptyFolders.push({
        key: `empty::${normalizedEmptyPath}`,
        name: parts.join('/'),
        folderPath: normalizedEmptyPath,
      });
    }
  }

  const folderGroupByKey = new Map<string, UploadFolderGroup>();
  const looseEntries: NormalizedUploadItem[] = [];
  const folderEntries: UploadFolderGroup[] = [];

  for (const entry of topEntries) {
    if (entry.kind === 'loose_file') {
      looseEntries.push(entry.item);
      continue;
    }

    const finalizedGroup: UploadFolderGroup = {
      key: entry.group.key,
      name: entry.group.name,
      folderPath: entry.group.folderPath,
      items: entry.group.items,
      subfolderCount: entry.group.subfolders.size,
      totalBytes: entry.group.totalBytes,
    };
    folderGroupByKey.set(finalizedGroup.key, finalizedGroup);
    folderEntries.push(finalizedGroup);
  }

  const displayRows: UploadDisplayRow[] = [];
  const totalFolderItems = folderEntries.length + standaloneEmptyFolders.length;

  if (totalFolderItems > 0) {
    displayRows.push({
      kind: 'section_header',
      key: 'section::folders',
      title: 'Folders',
      count: totalFolderItems,
    });

    for (const finalizedGroup of folderEntries) {
      displayRows.push({
        kind: 'folder_group',
        key: finalizedGroup.key,
        group: finalizedGroup,
      });

      if (expandedFolders[finalizedGroup.key]) {
        for (const child of finalizedGroup.items) {
          displayRows.push({
            kind: 'folder_child_file',
            key: child.key,
            item: child,
            parentFolderPath: finalizedGroup.folderPath,
          });
        }
      }
    }

    for (const emptyEntry of standaloneEmptyFolders) {
      displayRows.push({
        kind: 'empty_folder',
        key: emptyEntry.key,
        name: emptyEntry.name,
        folderPath: emptyEntry.folderPath,
      });
    }
  }

  if (looseEntries.length > 0) {
    displayRows.push({
      kind: 'section_header',
      key: 'section::files',
      title: 'Files',
      count: looseEntries.length,
    });

    for (const item of looseEntries) {
      displayRows.push({
        kind: 'loose_file',
        key: item.key,
        item,
      });
    }
  }

  return { folderGroupByKey, displayRows };
}

export function computeFolderSummaries(params: {
  folderGroupByKey: Map<string, UploadFolderGroup>;
  accountsCount: number;
  accountById: Map<string, AccountItem>;
  previewByPath: Map<string, PlacementItemPreview>;
  conflictsByPath: Record<string, ExistingPoolFile>;
  conflictActions: Record<string, UploadConflictAction>;
  fileProgress: Record<string, FileProgressState>;
  contentMatchByKey: Record<string, UploadContentMatchStatus>;
  selectedAccounts: Record<string, string>;
  budgets: PoolTransferBudgets;
}): Map<string, UploadFolderSummary> {
  const {
    folderGroupByKey,
    accountsCount,
    accountById,
    previewByPath,
    conflictsByPath,
    conflictActions,
    fileProgress,
    contentMatchByKey,
    selectedAccounts,
    budgets,
  } = params;
  const { totalPoolHeadroom, totalPoolUploadBudget, canHoldFile } = budgets;
  const map = new Map<string, UploadFolderSummary>();

  const isEligibleAccount = (accId: string) => {
    if (accountsCount === 0) return true;
    const acc = accountById.get(accId);
    return Boolean(acc && !acc.isDisabled && acc.authorized);
  };

  for (const [groupKey, group] of folderGroupByKey.entries()) {
    let rejectedCount = 0;
    let skippedCount = 0;
    let queuedCount = 0;
    let completedCount = 0;
    let uploadingCount = 0;
    let pausedCount = 0;
    let errorCount = 0;
    let cancelledCount = 0;
    let identicalSkippedCount = 0;
    let actionableCount = 0;
    let actionableBytes = 0;
    let replacedBytes = 0;
    let loadedBytes = 0;
    let basePendingBytes = 0;
    let editableConflictBytes = 0;
    let editableConflictCount = 0;
    let uniformAction: UploadConflictAction | null = null;
    let uniformMismatch = false;
    let canHoldAllReplace = true;
    let canHoldAllKeepBoth = true;
    let freedReplaceHeadroom = 0;
    let firstTargetAccId: string | null = null;
    let hasMultipleTargets = false;
    const seenTargets = new Set<string>();

    for (const item of group.items) {
      const preview = previewByPath.get(item.virtualPath);
      const isRejected = item.file.size > MAX_SINGLE_FILE_BYTES || Boolean(preview?.rejected);
      if (isRejected) {
        rejectedCount += 1;
        continue;
      }

      const existingFile = conflictsByPath[item.virtualPath];
      const effectiveAction: UploadConflictAction | undefined = existingFile
        ? conflictActions[item.key] ?? 'skip'
        : undefined;
      const progress = fileProgress[item.key];
      const isComplete = progress?.status === 'complete';

      if (existingFile && !isComplete) {
        editableConflictCount += 1;
        editableConflictBytes += item.file.size;
        const actionChoice = conflictActions[item.key] ?? 'skip';
        if (uniformAction === null) {
          uniformAction = actionChoice;
        } else if (uniformAction !== actionChoice) {
          uniformMismatch = true;
        }
        if (canHoldAllReplace && !canHoldFile(item.file.size, existingFile)) {
          canHoldAllReplace = false;
        }
        if (canHoldAllKeepBoth && !canHoldFile(item.file.size)) {
          canHoldAllKeepBoth = false;
        }
        if (isEligibleAccount(existingFile.accountId)) {
          freedReplaceHeadroom += existingFile.sizeBytes;
        }
      } else if (!isComplete) {
        basePendingBytes += item.file.size;
      }

      if (effectiveAction === 'skip') {
        skippedCount += 1;
        if (contentMatchByKey[item.key] === 'identical') {
          identicalSkippedCount += 1;
        }
        continue;
      }

      actionableCount += 1;
      actionableBytes += item.file.size;
      if (existingFile && effectiveAction === 'replace') {
        replacedBytes += existingFile.sizeBytes;
      }

      const chosenAccountId = selectedAccounts[item.key] || preview?.targetAccountId;
      if (chosenAccountId) {
        if (firstTargetAccId === null) {
          firstTargetAccId = chosenAccountId;
        } else if (chosenAccountId !== firstTargetAccId) {
          hasMultipleTargets = true;
        }
        seenTargets.add(chosenAccountId);
      }

      if (progress?.status === 'complete') {
        completedCount += 1;
        loadedBytes += item.file.size;
      } else if (progress?.status === 'uploading' || progress?.status === 'pausing') {
        uploadingCount += 1;
        loadedBytes += progress.loaded;
      } else if (progress?.status === 'queued') {
        queuedCount += 1;
      } else if (progress?.status === 'paused') {
        pausedCount += 1;
        loadedBytes += progress.loaded;
      } else if (progress?.status === 'error') {
        errorCount += 1;
      } else if (progress?.status === 'cancelled') {
        cancelledCount += 1;
      }
    }

    const neededTransferBytes = basePendingBytes + editableConflictBytes;
    const neededReplaceHeadroom = neededTransferBytes - freedReplaceHeadroom;

    map.set(groupKey, {
      rejectedCount,
      skippedCount,
      queuedCount,
      completedCount,
      uploadingCount,
      pausedCount,
      errorCount,
      cancelledCount,
      identicalSkippedCount,
      actionableCount,
      actionableBytes,
      replacedBytes,
      loadedBytes,
      editableConflictCount,
      uniformFolderConflictAction: uniformMismatch ? null : uniformAction,
      targetAccountCount: seenTargets.size,
      singleTargetAccId: !hasMultipleTargets ? firstTargetAccId : null,
      folderCanFitReplace:
        canHoldAllReplace &&
        neededReplaceHeadroom <= totalPoolHeadroom &&
        neededTransferBytes <= totalPoolUploadBudget,
      folderCanFitKeepBoth:
        canHoldAllKeepBoth &&
        neededTransferBytes <= totalPoolHeadroom &&
        neededTransferBytes <= totalPoolUploadBudget,
    });
  }

  return map;
}

export function computeBatchFit(params: {
  normalizedItems: NormalizedUploadItem[];
  fileProgress: Record<string, FileProgressState>;
  conflictsByPath: Record<string, ExistingPoolFile>;
  accountsCount: number;
  accountById: Map<string, AccountItem>;
  budgets: PoolTransferBudgets;
}): { batchCanFitReplace: boolean; batchCanFitKeepBoth: boolean } {
  const {
    normalizedItems,
    fileProgress,
    conflictsByPath,
    accountsCount,
    accountById,
    budgets,
  } = params;
  const { totalPoolHeadroom, totalPoolUploadBudget, canHoldFile } = budgets;
  let neededTransferBytes = 0;
  let freedReplaceHeadroom = 0;
  let canHoldAllReplace = true;
  let canHoldAllKeepBoth = true;

  for (const it of normalizedItems) {
    if (it.file.size > MAX_SINGLE_FILE_BYTES) continue;
    if (fileProgress[it.key]?.status === 'complete') continue;
    const existing = conflictsByPath[it.virtualPath];
    if (existing) {
      if (canHoldAllReplace && !canHoldFile(it.file.size, existing)) {
        canHoldAllReplace = false;
      }
      if (canHoldAllKeepBoth && !canHoldFile(it.file.size)) {
        canHoldAllKeepBoth = false;
      }
      const existingAccount = accountsCount === 0 ? null : accountById.get(existing.accountId);
      if (
        accountsCount === 0 ||
        (existingAccount && !existingAccount.isDisabled && existingAccount.authorized)
      ) {
        freedReplaceHeadroom += existing.sizeBytes;
      }
    }
    neededTransferBytes += it.file.size;
  }

  const neededReplaceHeadroom = neededTransferBytes - freedReplaceHeadroom;
  return {
    batchCanFitReplace:
      canHoldAllReplace &&
      neededReplaceHeadroom <= totalPoolHeadroom &&
      neededTransferBytes <= totalPoolUploadBudget,
    batchCanFitKeepBoth:
      canHoldAllKeepBoth &&
      neededTransferBytes <= totalPoolHeadroom &&
      neededTransferBytes <= totalPoolUploadBudget,
  };
}

export type UploadActivityStatus = 'uploading' | 'paused' | 'partial' | 'error' | 'cancelled';

export interface CommittedUploadSummaryItem {
  key: string;
  name: string;
  sizeBytes: number;
  poolId: number;
  poolName: string;
  targetPath: string;
}

export interface UploadActivitySummary {
  status: UploadActivityStatus;
  poolId: number;
  poolName: string;
  hasMultiplePools: boolean;
  targetPath: string;
  completedCount: number;
  totalCount: number;
  activeCount: number;
  pausedCount: number;
  failedCount: number;
  cancelledCount: number;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  activeFileName: string | null;
  isEmptyFoldersOnly: boolean;
  canRetryFailed: boolean;
  canRetryCancelled: boolean;
  errorMessage: string | null;
}

export interface UploadActivityActions {
  onOpen: () => void;
  onPauseAll: () => void;
  onResumeAll: () => void;
  onCancelAll: () => void;
  onRetryFailed: () => void;
  onRetryCancelled: () => void;
  onDismiss: () => void;
}

export function deriveUploadActivitySummary(params: {
  items: readonly CommittedUploadSummaryItem[];
  fileProgress: Record<string, FileProgressState>;
  emptyFoldersTotalCount: number;
  emptyFoldersPendingCount: number;
  emptyFoldersFailedCount: number;
  emptyFoldersCancelledCount: number;
  isCreatingEmptyFolders: boolean;
  emptyFolderPoolId: number;
  emptyFolderPoolName: string;
  emptyFolderTargetPath: string;
  folderError: string | null;
  fallbackPoolId: number;
  fallbackPoolName: string;
}): UploadActivitySummary | null {
  const {
    items,
    fileProgress,
    emptyFoldersTotalCount,
    emptyFoldersPendingCount,
    emptyFoldersFailedCount,
    emptyFoldersCancelledCount,
    isCreatingEmptyFolders,
    emptyFolderPoolId,
    emptyFolderPoolName,
    emptyFolderTargetPath,
    folderError,
    fallbackPoolId,
    fallbackPoolName,
  } = params;

  if (items.length === 0 && emptyFoldersTotalCount === 0) {
    return null;
  }

  const isEmptyFoldersOnly = items.length === 0 && emptyFoldersTotalCount > 0;
  const poolIds = new Set<number>();
  if (emptyFoldersTotalCount > 0) {
    poolIds.add(emptyFolderPoolId);
  }

  let completedFiles = 0;
  let activeFiles = 0;
  let pausedFiles = 0;
  let failedFiles = 0;
  let cancelledFiles = 0;
  let loadedBytes = 0;
  let totalFileBytes = 0;
  let activeFileName: string | null = null;
  let firstFileError: string | null = null;
  let primaryItem: CommittedUploadSummaryItem | null = null;

  for (const item of items) {
    poolIds.add(item.poolId);
    totalFileBytes += item.sizeBytes;
    const progress = fileProgress[item.key];
    const status = progress?.status ?? 'queued';
    if (status === 'complete') {
      completedFiles += 1;
      loadedBytes += item.sizeBytes;
    } else if (status === 'uploading' || status === 'pausing' || status === 'queued') {
      activeFiles += 1;
      if (status === 'uploading' || status === 'pausing') {
        loadedBytes += progress?.loaded ?? 0;
        if (activeFileName === null) {
          activeFileName = item.name;
        }
      }
      if (primaryItem === null) {
        primaryItem = item;
      }
    } else if (status === 'paused') {
      pausedFiles += 1;
      loadedBytes += progress?.loaded ?? 0;
      if (primaryItem === null) {
        primaryItem = item;
      }
    } else if (status === 'error') {
      failedFiles += 1;
      if (firstFileError === null && progress?.error) {
        firstFileError = progress.error;
      }
      if (primaryItem === null) {
        primaryItem = item;
      }
    } else if (status === 'cancelled') {
      cancelledFiles += 1;
      if (primaryItem === null) {
        primaryItem = item;
      }
    }
  }

  const hasPendingEmptyFolders = emptyFoldersPendingCount > 0;
  const hasFailedEmptyFolders = emptyFoldersFailedCount > 0 || Boolean(folderError);
  const hasCancelledEmptyFolders = emptyFoldersCancelledCount > 0;

  const isCleanComplete = isEmptyFoldersOnly
    ? !isCreatingEmptyFolders &&
      !hasPendingEmptyFolders &&
      !hasFailedEmptyFolders &&
      !hasCancelledEmptyFolders
    : activeFiles === 0 &&
      pausedFiles === 0 &&
      failedFiles === 0 &&
      cancelledFiles === 0 &&
      !isCreatingEmptyFolders &&
      !hasPendingEmptyFolders &&
      !hasFailedEmptyFolders &&
      !hasCancelledEmptyFolders &&
      completedFiles === items.length;

  if (isCleanComplete) {
    return null;
  }

  const totalCount = isEmptyFoldersOnly ? emptyFoldersTotalCount : items.length;
  const completedCount = isEmptyFoldersOnly
    ? Math.max(0, emptyFoldersTotalCount - emptyFoldersPendingCount - emptyFoldersFailedCount - emptyFoldersCancelledCount)
    : completedFiles;
  const activeCount = isEmptyFoldersOnly
    ? isCreatingEmptyFolders
      ? emptyFoldersPendingCount
      : 0
    : activeFiles;
  const pausedCount = pausedFiles + (isCreatingEmptyFolders ? 0 : emptyFoldersPendingCount);
  const failedCount = isEmptyFoldersOnly
    ? emptyFoldersFailedCount > 0
      ? emptyFoldersFailedCount
      : folderError
        ? 1
        : 0
    : failedFiles;
  const cancelledCount = isEmptyFoldersOnly ? emptyFoldersCancelledCount : cancelledFiles;
  const totalBytes = isEmptyFoldersOnly ? 0 : totalFileBytes;
  const effectiveLoadedBytes = isEmptyFoldersOnly ? 0 : Math.min(totalFileBytes, loadedBytes);

  const percent = isEmptyFoldersOnly
    ? emptyFoldersTotalCount > 0
      ? Math.min(100, Math.round((completedCount / emptyFoldersTotalCount) * 100))
      : 0
    : totalFileBytes > 0
      ? Math.min(100, Math.round((effectiveLoadedBytes / totalFileBytes) * 100))
      : items.length > 0
        ? Math.min(100, Math.round((completedFiles / items.length) * 100))
        : 0;

  let status: UploadActivityStatus;
  if (activeFiles > 0 || isCreatingEmptyFolders) {
    status = 'uploading';
  } else if (pausedCount > 0) {
    status = 'paused';
  } else if (failedFiles > 0 || hasFailedEmptyFolders) {
    status = completedCount > 0 ? 'partial' : 'error';
  } else {
    status = 'cancelled';
  }

  const isIdle = activeFiles === 0 && !isCreatingEmptyFolders;
  const canRetryFailed = isIdle && (failedFiles > 0 || hasFailedEmptyFolders);
  const canRetryCancelled =
    isIdle && !canRetryFailed && (cancelledFiles > 0 || hasCancelledEmptyFolders);

  const contextItem = primaryItem ?? items[0] ?? null;

  return {
    status,
    poolId: contextItem?.poolId ?? (emptyFoldersTotalCount > 0 ? emptyFolderPoolId : fallbackPoolId),
    poolName: contextItem?.poolName ?? (emptyFoldersTotalCount > 0 ? emptyFolderPoolName : fallbackPoolName),
    hasMultiplePools: poolIds.size > 1,
    targetPath: contextItem?.targetPath ?? (emptyFoldersTotalCount > 0 ? emptyFolderTargetPath : '/'),
    completedCount,
    totalCount,
    activeCount,
    pausedCount,
    failedCount,
    cancelledCount,
    loadedBytes: effectiveLoadedBytes,
    totalBytes,
    percent,
    activeFileName,
    isEmptyFoldersOnly,
    canRetryFailed,
    canRetryCancelled,
    errorMessage: folderError ?? firstFileError,
  };
}

export const MAX_CHUNK_RETRIES = 4;
export const MAX_SMALL_UPLOAD_RETRIES = 2;
const MAX_CONFIRMATION_PROBES = 3;
export const UPLOAD_RETRY_BASE_DELAY_MS = 1_000;
export const UPLOAD_RETRY_MAX_DELAY_MS = 15_000;

const FATAL_UPLOAD_ERROR_CODES = new Set([
  'CHECKSUM_MISMATCH',
  'ITEM_EXISTS',
  'LOCAL_FILE_CHANGED',
  'JOB_NOT_ACTIVE',
  'INSUFFICIENT_STORAGE',
  'EXCEEDS_CEILING',
  'SHARE_POOL_READ_ONLY',
  'VALIDATION_ERROR',
  'INSTANCE_NOT_ACTIVE',
  'INSTANCE_CONFLICT',
  'PAIRING_REQUIRED',
  'LAN_ACCESS_DISABLED',
]);

export interface ChunkErrorClassification {
  retryable: boolean;
  ambiguous: boolean;
}

export function classifyUploadChunkError(
  status: number | undefined,
  code?: string | null
): ChunkErrorClassification {
  if (code && FATAL_UPLOAD_ERROR_CODES.has(code)) {
    return { retryable: false, ambiguous: false };
  }
  if (status === undefined) {
    return { retryable: true, ambiguous: true };
  }
  if (status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return { retryable: true, ambiguous: true };
  }
  return { retryable: false, ambiguous: false };
}

export function classifySmallUploadError(
  status: number | undefined,
  code?: string | null
): { retryable: boolean } {
  if (code && FATAL_UPLOAD_ERROR_CODES.has(code)) {
    return { retryable: false };
  }
  if (status === 429) {
    return { retryable: true };
  }
  return { retryable: false };
}

export function nextUploadConfirmationAttempt(offsetBytes: number, totalBytes: number, attempts: number): number {
  if (offsetBytes < totalBytes) return attempts;
  if (attempts >= MAX_CONFIRMATION_PROBES) {
    throw new Error('Drive did not confirm the upload. Retry to check its status.');
  }
  return attempts + 1;
}

export function evaluateChunkAckOutcome(params: {
  previousOffset: number;
  nextOffset: number;
  completed: boolean;
  consecutiveRetries: number;
  maxRetries?: number;
}): {
  madeProgress: boolean;
  nextRetries: number;
  shouldBackoff: boolean;
  shouldFail: boolean;
} {
  const maxRetries = params.maxRetries ?? MAX_CHUNK_RETRIES;
  if (params.completed || params.nextOffset > params.previousOffset) {
    return {
      madeProgress: true,
      nextRetries: 0,
      shouldBackoff: false,
      shouldFail: false,
    };
  }
  if (params.consecutiveRetries >= maxRetries) {
    return {
      madeProgress: false,
      nextRetries: params.consecutiveRetries,
      shouldBackoff: false,
      shouldFail: true,
    };
  }
  return {
    madeProgress: false,
    nextRetries: params.consecutiveRetries + 1,
    shouldBackoff: true,
    shouldFail: false,
  };
}

export function computeUploadRetryDelayMs(attempt: number, jitterFactor = Math.random()): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const rawBase = Math.min(UPLOAD_RETRY_MAX_DELAY_MS, UPLOAD_RETRY_BASE_DELAY_MS * 2 ** safeAttempt);
  const clampedJitter = Math.min(1, Math.max(0, Number.isFinite(jitterFactor) ? jitterFactor : 0.5));
  const jittered = Math.round(rawBase * (0.85 + 0.3 * clampedJitter));
  return Math.min(UPLOAD_RETRY_MAX_DELAY_MS, Math.max(UPLOAD_RETRY_BASE_DELAY_MS, jittered));
}

export function shouldComputeFinalChunkMd5(params: {
  isFinal: boolean;
  needsLocalMd5: boolean;
}): boolean {
  return params.isFinal && params.needsLocalMd5;
}
