import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountItem, StagedItem } from '../../types.js';
import {
  deriveUploadActivitySummary,
  mergeDroppedUpload,
  type UploadActivityActions,
  type UploadActivityStatus,
  type UploadActivitySummary,
} from '../../utils/uploadQueueModel.js';
import { isModalActive } from '../../utils/workspaceHelpers.js';
import type { ExtractedDrop } from '../../utils/dataTransfer.js';
import { useUploadQueue, type UseUploadQueueResult } from './useUploadQueue.js';
import {
  useUploadRunner,
  type CommittedEmptyFolderTask,
  type CommittedUploadItem,
  type UploadMutationResult,
  type UseUploadRunnerResult,
} from './useUploadRunner.js';

export type {
  CommittedEmptyFolderTask,
  CommittedUploadItem,
  UploadActivityActions,
  UploadActivityStatus,
  UploadActivitySummary,
  UploadMutationResult,
  UseUploadQueueResult,
  UseUploadRunnerResult,
};

export interface UploadStageInput {
  files: Array<File | StagedItem>;
  emptyFolders?: string[];
  targetPath?: string;
}

export interface UploadSessionDraft {
  id: number;
  stagedFiles: Array<File | StagedItem>;
  stagedEmptyFolders: string[];
  poolId: number;
  poolName: string;
  targetPath: string;
  accountsSnapshot: AccountItem[];
}

export interface UploadDropContext {
  generation: number;
  draftId: number | null;
  poolId: number;
  targetPath: string;
}

export interface UploadAppendResult {
  status: 'appended' | 'unchanged' | 'stale' | 'blocked';
  addedFileCount: number;
  addedEmptyFolderCount: number;
  duplicateFileCount: number;
  conflictingPaths: string[];
  firstAcceptedPath: string | null;
}

export interface UseUploadSessionOptions {
  activePoolId: number;
  activePoolName: string;
  isSharePoolActive: boolean;
  currentPath: string;
  accounts: AccountItem[];
  onUploadMutated: (result: UploadMutationResult) => Promise<void>;
  suspendedForHidden?: boolean;
}

export interface UploadSessionController {
  captureDropContext: () => UploadDropContext | null;
  appendDroppedUpload: (dropped: ExtractedDrop, context: UploadDropContext) => UploadAppendResult;
  draft: UploadSessionDraft | null;
  isDrawerOpen: boolean;
  isUploading: boolean;
  hasInFlightUpload: boolean;
  activity: UploadActivitySummary | null;
  activityActions: UploadActivityActions;
  draftQueue: UseUploadQueueResult;
  runner: UseUploadRunnerResult;
  knownAccountsById: ReadonlyMap<string, AccountItem>;
  stageUpload: (input: UploadStageInput) => boolean;
  stageFileList: (fileList: FileList) => boolean;
  stageDroppedFiles: (files: File[]) => boolean;
  stageDroppedUpload: (dropped: {
    files: Array<{ file: File; virtualPath: string }>;
    emptyFolders: string[];
    basePath?: string;
  }) => boolean;
  commitDraft: () => void;
  discardDraft: () => void;
  openDrawer: () => void;
  closeDrawer: () => void;
  dismissSession: () => void;
  resetSession: () => void;
  canAcceptExternalDrop: () => boolean;
  notifyBlockedDrop: () => void;
}

const EMPTY_FILES: Array<File | StagedItem> = [];
const EMPTY_FOLDERS: string[] = [];
const EMPTY_ACCOUNTS: AccountItem[] = [];

export function useUploadSession({
  activePoolId,
  activePoolName,
  isSharePoolActive,
  currentPath,
  accounts,
  onUploadMutated,
  suspendedForHidden = false,
}: UseUploadSessionOptions): UploadSessionController {
  const [draft, setDraft] = useState<UploadSessionDraft | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  const nextDraftIdRef = useRef(0);
  const dropGenerationRef = useRef(0);
  const dropSourceRef = useRef({ activePoolId, currentPath, isSharePoolActive });
  if (dropSourceRef.current.activePoolId !== activePoolId ||
      dropSourceRef.current.currentPath !== currentPath ||
      dropSourceRef.current.isSharePoolActive !== isSharePoolActive) {
    dropGenerationRef.current += 1;
    dropSourceRef.current = { activePoolId, currentPath, isSharePoolActive };
  }
  const nextItemSeqRef = useRef(0);
  const draftRef = useRef<UploadSessionDraft | null>(draft);
  draftRef.current = draft;
  const isDrawerOpenRef = useRef(isDrawerOpen);
  isDrawerOpenRef.current = isDrawerOpen;

  const activePoolIdRef = useRef(activePoolId);
  activePoolIdRef.current = activePoolId;
  const activePoolNameRef = useRef(activePoolName);
  activePoolNameRef.current = activePoolName;
  const isSharePoolActiveRef = useRef(isSharePoolActive);
  isSharePoolActiveRef.current = isSharePoolActive;
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;

  const accountCacheRef = useRef<Map<string, AccountItem>>(new Map());
  for (const acc of accounts) {
    accountCacheRef.current.set(acc.id, acc);
  }

  const clearTerminalRef = useRef<() => void>(() => {});

  const handleQueueSettled = useCallback((outcome: { completedCleanly: boolean }) => {
    if (outcome.completedCleanly && !isDrawerOpenRef.current && draftRef.current === null) {
      clearTerminalRef.current();
    }
  }, []);

  const runner = useUploadRunner({
    onUploadMutated,
    onQueueSettled: handleQueueSettled,
    suspendedForHidden,
  });
  clearTerminalRef.current = runner.clearTerminal;

  const {
    items: committedItems,
    emptyFolders: committedEmptyFolders,
    fileProgress,
    isCreatingEmptyFolders,
    enqueueBatch,
    pauseAll,
    resumeAll,
    cancelAll,
    retryFailed,
    retryCancelled,
    clearTerminal,
    resetAll,
  } = runner;

  const pendingBytesByAccount = useMemo(() => {
    const map = new Map<string, number>();
    if (!draft) return map;
    for (const item of committedItems) {
      if (item.poolId !== draft.poolId || !item.targetAccountId) continue;
      const progress = fileProgress[item.key];
      const status = progress?.status ?? 'queued';
      if (status === 'queued' || status === 'uploading' || status === 'pausing' || status === 'paused') {
        const remaining = Math.max(0, item.file.size - (progress?.loaded ?? 0));
        map.set(item.targetAccountId, (map.get(item.targetAccountId) ?? 0) + remaining);
      }
    }
    return map;
  }, [draft, committedItems, fileProgress]);

  const inFlightVirtualPaths = useMemo(() => {
    const set = new Set<string>();
    if (!draft) return set;
    for (const item of committedItems) {
      if (item.poolId !== draft.poolId) continue;
      const status = fileProgress[item.key]?.status ?? 'queued';
      if (status === 'queued' || status === 'uploading' || status === 'pausing' || status === 'paused') {
        set.add(item.virtualPath);
      }
    }
    return set;
  }, [draft, committedItems, fileProgress]);

  const effectiveDraftAccounts = useMemo(() => {
    if (!draft) return EMPTY_ACCOUNTS;
    if (activePoolId === draft.poolId && accounts.length > 0) {
      return accounts;
    }
    return draft.accountsSnapshot;
  }, [draft, activePoolId, accounts]);

  const draftQueue = useUploadQueue({
    draftId: draft?.id ?? null,
    stagedFiles: draft?.stagedFiles ?? EMPTY_FILES,
    stagedEmptyFolders: draft?.stagedEmptyFolders ?? EMPTY_FOLDERS,
    targetPath: draft?.targetPath ?? '/',
    accounts: effectiveDraftAccounts,
    poolId: draft?.poolId ?? activePoolId,
    pendingBytesByAccount,
    inFlightVirtualPaths,
  });

  const summaryItems = useMemo(
    () =>
      committedItems.map((it) => ({
        key: it.key,
        name: it.file.name,
        sizeBytes: it.file.size,
        poolId: it.poolId,
        poolName: it.poolName,
        targetPath: it.targetPath,
      })),
    [committedItems]
  );

  const emptyFolderStats = useMemo(() => {
    let pending = 0;
    let failed = 0;
    let cancelled = 0;
    let firstError: string | null = null;
    for (const f of committedEmptyFolders) {
      if (f.status === 'queued' || f.status === 'creating') pending += 1;
      else if (f.status === 'error') {
        failed += 1;
        if (firstError === null && f.error) firstError = f.error;
      } else if (f.status === 'cancelled') {
        cancelled += 1;
      }
    }
    const first = committedEmptyFolders[0];
    return {
      total: committedEmptyFolders.length,
      pending,
      failed,
      cancelled,
      firstError,
      poolId: first?.poolId ?? activePoolId,
      poolName: first?.poolName ?? activePoolName,
      targetPath: first?.targetPath ?? '/',
    };
  }, [committedEmptyFolders, activePoolId, activePoolName]);

  const activity = useMemo(
    () =>
      deriveUploadActivitySummary({
        items: summaryItems,
        fileProgress,
        emptyFoldersTotalCount: emptyFolderStats.total,
        emptyFoldersPendingCount: emptyFolderStats.pending,
        emptyFoldersFailedCount: emptyFolderStats.failed,
        emptyFoldersCancelledCount: emptyFolderStats.cancelled,
        isCreatingEmptyFolders,
        emptyFolderPoolId: emptyFolderStats.poolId,
        emptyFolderPoolName: emptyFolderStats.poolName,
        emptyFolderTargetPath: emptyFolderStats.targetPath,
        folderError: emptyFolderStats.firstError,
        fallbackPoolId: activePoolId,
        fallbackPoolName: activePoolName,
      }),
    [
      summaryItems,
      fileProgress,
      emptyFolderStats,
      isCreatingEmptyFolders,
      activePoolId,
      activePoolName,
    ]
  );

  const isUploading = Boolean(activity && activity.status === 'uploading');
  const hasInFlightUpload = Boolean(
    activity && (activity.status === 'uploading' || activity.status === 'paused')
  );
  const hasCommittedItemsRef = useRef(false);
  hasCommittedItemsRef.current = committedItems.length > 0 || committedEmptyFolders.length > 0;
  const activityRef = useRef<UploadActivitySummary | null>(activity);
  activityRef.current = activity;

  useEffect(() => {
    if (isDrawerOpen && draft === null && committedItems.length === 0 && committedEmptyFolders.length === 0) {
      isDrawerOpenRef.current = false;
      setIsDrawerOpen(false);
    }
  }, [isDrawerOpen, draft, committedItems.length, committedEmptyFolders.length]);

  const stageUpload = useCallback((input: UploadStageInput): boolean => {
    if (isSharePoolActiveRef.current) return false;
    const emptyFolders = input.emptyFolders ?? EMPTY_FOLDERS;
    if (input.files.length === 0 && emptyFolders.length === 0) return false;
    dropGenerationRef.current += 1;

    for (const acc of accountsRef.current) {
      accountCacheRef.current.set(acc.id, acc);
    }

    const nextDraft: UploadSessionDraft = {
      id: ++nextDraftIdRef.current,
      stagedFiles: input.files,
      stagedEmptyFolders: emptyFolders,
      poolId: activePoolIdRef.current,
      poolName: activePoolNameRef.current,
      targetPath: input.targetPath ?? currentPathRef.current,
      accountsSnapshot: accountsRef.current,
    };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    isDrawerOpenRef.current = true;
    setIsDrawerOpen(true);
    return true;
  }, []);

  const captureDropContext = useCallback((): UploadDropContext | null => {
    if (!isDrawerOpenRef.current || isSharePoolActiveRef.current) return null;
    const current = draftRef.current;
    return {
      generation: dropGenerationRef.current,
      draftId: current?.id ?? null,
      poolId: current?.poolId ?? activePoolIdRef.current,
      targetPath: current?.targetPath ?? currentPathRef.current,
    };
  }, []);

  const appendDroppedUpload = useCallback((dropped: ExtractedDrop, context: UploadDropContext): UploadAppendResult => {
    const unchanged: UploadAppendResult = {
      status: 'stale', addedFileCount: 0, addedEmptyFolderCount: 0,
      duplicateFileCount: 0, conflictingPaths: [], firstAcceptedPath: null,
    };
    const target = captureDropContext();
    if (!target) return { ...unchanged, status: 'blocked' };
    if (target.generation !== context.generation || target.poolId !== context.poolId ||
        target.targetPath !== context.targetPath ||
        (context.draftId !== null && target.draftId !== context.draftId)) return unchanged;
    const current = draftRef.current;
    const merged = mergeDroppedUpload(current?.stagedFiles ?? [], current?.stagedEmptyFolders ?? [], dropped, context.targetPath);
    const changed = merged.addedFileCount > 0 || merged.addedEmptyFolderCount > 0;
    if (changed) {
      const nextDraft: UploadSessionDraft = current ? {
        ...current, stagedFiles: merged.files, stagedEmptyFolders: merged.emptyFolders,
      } : {
        id: ++nextDraftIdRef.current,
        stagedFiles: merged.files,
        stagedEmptyFolders: merged.emptyFolders,
        poolId: context.poolId,
        poolName: activePoolNameRef.current,
        targetPath: context.targetPath,
        accountsSnapshot: accountsRef.current,
      };
      draftRef.current = nextDraft;
      setDraft(nextDraft);
    }
    return {
      status: changed ? 'appended' : 'unchanged',
      addedFileCount: merged.addedFileCount,
      addedEmptyFolderCount: merged.addedEmptyFolderCount,
      duplicateFileCount: merged.duplicateFileCount,
      conflictingPaths: merged.conflictingPaths,
      firstAcceptedPath: merged.firstAcceptedPath,
    };
  }, [captureDropContext]);

  const stageFileList = useCallback(
    (fileList: FileList): boolean => {
      return stageUpload({ files: Array.from(fileList) });
    },
    [stageUpload]
  );

  const stageDroppedFiles = useCallback(
    (files: File[]): boolean => {
      if (isModalActive()) return false;
      return stageUpload({ files });
    },
    [stageUpload]
  );

  const stageDroppedUpload = useCallback(
    (dropped: {
      files: Array<{ file: File; virtualPath: string }>;
      emptyFolders: string[];
      basePath?: string;
    }): boolean => {
      if (isModalActive()) return false;
      return stageUpload({
        files: dropped.files,
        emptyFolders: dropped.emptyFolders,
        targetPath: dropped.basePath,
      });
    },
    [stageUpload]
  );

  const commitDraft = useCallback(() => {
    const activeDraft = draftRef.current;
    if (!activeDraft || draftQueue.isPlanning) return;

    const newCommittedItems: CommittedUploadItem[] = draftQueue.actionableItems.map((it) => {
      const conflict = draftQueue.conflictsByPath[it.virtualPath];
      const chosenAction = conflict ? draftQueue.conflictActions[it.key] ?? 'skip' : undefined;
      const conflictMode =
        chosenAction === 'replace'
          ? 'replace'
          : chosenAction === 'keep_both'
            ? 'keep_both'
            : 'reject';
      const targetAccountId =
        draftQueue.selectedAccounts[it.key] ||
        draftQueue.previewByPath.get(it.virtualPath)?.targetAccountId;

      return {
        key: `tx::${++nextItemSeqRef.current}::${it.virtualPath}`,
        file: it.file,
        virtualPath: it.virtualPath,
        poolId: activeDraft.poolId,
        poolName: activeDraft.poolName,
        targetPath: activeDraft.targetPath,
        targetAccountId,
        conflictMode,
      };
    });

    const newCommittedEmptyFolders: CommittedEmptyFolderTask[] =
      activeDraft.stagedEmptyFolders.map((folderPath) => ({
        key: `tx-folder::${++nextItemSeqRef.current}::${folderPath}`,
        folderPath,
        poolId: activeDraft.poolId,
        poolName: activeDraft.poolName,
        targetPath: activeDraft.targetPath,
        status: 'queued',
      }));

    if (newCommittedItems.length === 0 && newCommittedEmptyFolders.length === 0) return;
    dropGenerationRef.current += 1;

    draftRef.current = null;
    setDraft(null);
    enqueueBatch(newCommittedItems, newCommittedEmptyFolders);
  }, [
    draftQueue.isPlanning,
    draftQueue.actionableItems,
    draftQueue.conflictsByPath,
    draftQueue.conflictActions,
    draftQueue.selectedAccounts,
    draftQueue.previewByPath,
    enqueueBatch,
  ]);

  const discardDraft = useCallback(() => {
    dropGenerationRef.current += 1;
    draftRef.current = null;
    setDraft(null);
    if (!hasCommittedItemsRef.current) {
      isDrawerOpenRef.current = false;
      setIsDrawerOpen(false);
    }
  }, []);

  const openDrawer = useCallback(() => {
    if (!draftRef.current && !hasCommittedItemsRef.current) return;
    isDrawerOpenRef.current = true;
    setIsDrawerOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    dropGenerationRef.current += 1;
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    if (draftRef.current !== null) {
      draftRef.current = null;
      setDraft(null);
    }
    if (hasCommittedItemsRef.current && activityRef.current === null) {
      clearTerminal();
    }
  }, [clearTerminal]);

  const dismissSession = useCallback(() => {
    if (
      activityRef.current &&
      (activityRef.current.status === 'uploading' || activityRef.current.status === 'paused')
    ) {
      return;
    }
    dropGenerationRef.current += 1;
    draftRef.current = null;
    setDraft(null);
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    clearTerminal();
  }, [clearTerminal]);

  const resetSession = useCallback(() => {
    dropGenerationRef.current += 1;
    draftRef.current = null;
    setDraft(null);
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    resetAll();
  }, [resetAll]);

  const canAcceptExternalDrop = useCallback(() => true, []);
  const notifyBlockedDrop = useCallback(() => {}, []);

  const activityActions = useMemo<UploadActivityActions>(
    () => ({
      onOpen: openDrawer,
      onPauseAll: pauseAll,
      onResumeAll: resumeAll,
      onCancelAll: cancelAll,
      onRetryFailed: retryFailed,
      onRetryCancelled: retryCancelled,
      onDismiss: dismissSession,
    }),
    [
      openDrawer,
      pauseAll,
      resumeAll,
      cancelAll,
      retryFailed,
      retryCancelled,
      dismissSession,
    ]
  );

  return {
    captureDropContext,
    appendDroppedUpload,
    draft,
    isDrawerOpen,
    isUploading,
    hasInFlightUpload,
    activity,
    activityActions,
    draftQueue,
    runner,
    knownAccountsById: accountCacheRef.current,
    stageUpload,
    stageFileList,
    stageDroppedFiles,
    stageDroppedUpload,
    commitDraft,
    discardDraft,
    openDrawer,
    closeDrawer,
    dismissSession,
    resetSession,
    canAcceptExternalDrop,
    notifyBlockedDrop,
  };
}
