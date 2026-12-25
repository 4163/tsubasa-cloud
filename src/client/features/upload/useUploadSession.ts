import { useCallback, useMemo, useRef, useState } from 'react';
import type { AccountItem, StagedItem } from '../../types.js';
import {
  deriveUploadActivitySummary,
  type UploadActivityActions,
  type UploadActivityStatus,
  type UploadActivitySummary,
} from '../../utils/uploadQueueModel.js';
import { isModalActive } from '../../utils/workspaceHelpers.js';
import { useUploadQueue, type UseUploadQueueResult } from './useUploadQueue.js';
import type {
  UploadMutationResult,
  UploadRunSettledOutcome,
} from './useUploadRunner.js';

export type {
  UploadActivityActions,
  UploadActivityStatus,
  UploadActivitySummary,
  UploadMutationResult,
  UseUploadQueueResult,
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

export interface UseUploadSessionOptions {
  activePoolId: number;
  activePoolName: string;
  isSharePoolActive: boolean;
  currentPath: string;
  accounts: AccountItem[];
  onUploadMutated: (result: UploadMutationResult) => Promise<void>;
}

export interface UploadSessionController {
  session: UploadSessionDraft | null;
  isDrawerOpen: boolean;
  isUploading: boolean;
  hasStarted: boolean;
  isCleanComplete: boolean;
  hasProtectedSession: boolean;
  blockedStageNotice: string | null;
  activity: UploadActivitySummary | null;
  activityActions: UploadActivityActions;
  queue: UseUploadQueueResult;
  stageUpload: (input: UploadStageInput) => boolean;
  stageFileList: (fileList: FileList) => boolean;
  stageDroppedFiles: (files: File[]) => boolean;
  stageDroppedUpload: (dropped: {
    files: Array<{ file: File; virtualPath: string }>;
    emptyFolders: string[];
    basePath?: string;
  }) => boolean;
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
}: UseUploadSessionOptions): UploadSessionController {
  const [session, setSession] = useState<UploadSessionDraft | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [blockedStageNotice, setBlockedStageNotice] = useState<string | null>(null);

  const nextSessionIdRef = useRef(0);
  const sessionRef = useRef<UploadSessionDraft | null>(session);
  sessionRef.current = session;
  const isDrawerOpenRef = useRef(isDrawerOpen);
  isDrawerOpenRef.current = isDrawerOpen;
  const hasStartedRef = useRef(hasStarted);
  hasStartedRef.current = hasStarted;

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

  const effectiveAccounts = useMemo(() => {
    if (!session) return EMPTY_ACCOUNTS;
    if (activePoolId === session.poolId && accounts.length > 0) {
      return accounts;
    }
    return session.accountsSnapshot;
  }, [session, activePoolId, accounts]);

  const handleRunStarted = useCallback((startedSessionId: number) => {
    if (sessionRef.current?.id !== startedSessionId) return;
    hasStartedRef.current = true;
    setHasStarted(true);
    setBlockedStageNotice(null);
  }, []);

  const handleRunSettled = useCallback((outcome: UploadRunSettledOutcome) => {
    if (
      outcome.completedCleanly &&
      !isDrawerOpenRef.current &&
      sessionRef.current?.id === outcome.sessionId
    ) {
      hasStartedRef.current = false;
      setHasStarted(false);
      setBlockedStageNotice(null);
      sessionRef.current = null;
      setSession(null);
    }
  }, []);

  const queue = useUploadQueue({
    sessionId: session?.id ?? null,
    stagedFiles: session?.stagedFiles ?? EMPTY_FILES,
    stagedEmptyFolders: session?.stagedEmptyFolders ?? EMPTY_FOLDERS,
    targetPath: session?.targetPath ?? '/',
    accounts: effectiveAccounts,
    poolId: session?.poolId ?? activePoolId,
    onUploadMutated,
    onRunSettled: handleRunSettled,
    onRunStarted: handleRunStarted,
  });

  const isUploadingRef = useRef(queue.isUploading);
  isUploadingRef.current = queue.isUploading;
  const isCleanCompleteRef = useRef(queue.isCleanComplete);
  isCleanCompleteRef.current = queue.isCleanComplete;

  const hasProtectedSession =
    session !== null && (queue.isUploading || (hasStarted && !queue.isCleanComplete));
  const hasProtectedSessionRef = useRef(hasProtectedSession);
  hasProtectedSessionRef.current = hasProtectedSession;

  const notifyBlockedDrop = useCallback(() => {
    setBlockedStageNotice(
      isUploadingRef.current
        ? 'An upload is already in progress. Wait for it to finish or cancel it before starting another.'
        : 'Finish, retry, or dismiss the current upload before starting another.'
    );
    isDrawerOpenRef.current = true;
    setIsDrawerOpen(true);
  }, []);

  const canAcceptExternalDrop = useCallback(() => !hasProtectedSessionRef.current, []);

  const stageUpload = useCallback(
    (input: UploadStageInput): boolean => {
      if (isSharePoolActiveRef.current) return false;
      const emptyFolders = input.emptyFolders ?? EMPTY_FOLDERS;
      if (input.files.length === 0 && emptyFolders.length === 0) return false;
      if (hasProtectedSessionRef.current) {
        notifyBlockedDrop();
        return false;
      }

      const draft: UploadSessionDraft = {
        id: ++nextSessionIdRef.current,
        stagedFiles: input.files,
        stagedEmptyFolders: emptyFolders,
        poolId: activePoolIdRef.current,
        poolName: activePoolNameRef.current,
        targetPath: input.targetPath ?? currentPathRef.current,
        accountsSnapshot: accountsRef.current,
      };
      hasStartedRef.current = false;
      setHasStarted(false);
      setBlockedStageNotice(null);
      sessionRef.current = draft;
      setSession(draft);
      isDrawerOpenRef.current = true;
      setIsDrawerOpen(true);
      return true;
    },
    [notifyBlockedDrop]
  );

  const stageFileList = useCallback(
    (fileList: FileList): boolean => {
      const list = Array.from(fileList);
      return stageUpload({ files: list });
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

  const openDrawer = useCallback(() => {
    if (!sessionRef.current) return;
    isDrawerOpenRef.current = true;
    setIsDrawerOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    setBlockedStageNotice(null);
    if (!sessionRef.current) return;
    if (!hasStartedRef.current || (!isUploadingRef.current && isCleanCompleteRef.current)) {
      hasStartedRef.current = false;
      setHasStarted(false);
      sessionRef.current = null;
      setSession(null);
    }
  }, []);

  const dismissSession = useCallback(() => {
    if (isUploadingRef.current) return;
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    setBlockedStageNotice(null);
    hasStartedRef.current = false;
    setHasStarted(false);
    sessionRef.current = null;
    setSession(null);
  }, []);

  const {
    clearActiveXhrs,
    handleAbortUpload,
    handleRetryFailed,
    retryPlan,
    failedItems,
    hasPendingEmptyFolders,
    planError,
    folderError,
    isUploading,
    isCleanComplete,
    actionableItems,
    hasCreatedEmptyFolders,
    fileProgress,
    actionableBytes,
  } = queue;

  const resetSession = useCallback(() => {
    clearActiveXhrs();
    isDrawerOpenRef.current = false;
    setIsDrawerOpen(false);
    setBlockedStageNotice(null);
    hasStartedRef.current = false;
    setHasStarted(false);
    sessionRef.current = null;
    setSession(null);
  }, [clearActiveXhrs]);

  const activity = useMemo(
    () =>
      deriveUploadActivitySummary({
        hasSession: session !== null,
        hasStarted,
        isUploading,
        poolId: session?.poolId ?? activePoolId,
        poolName: session?.poolName ?? activePoolName,
        targetPath: session?.targetPath ?? '/',
        actionableItems,
        stagedEmptyFoldersCount: session?.stagedEmptyFolders.length ?? 0,
        hasCreatedEmptyFolders,
        fileProgress,
        actionableBytes,
        planError,
        folderError,
      }),
    [
      session,
      hasStarted,
      isUploading,
      activePoolId,
      activePoolName,
      actionableItems,
      hasCreatedEmptyFolders,
      fileProgress,
      actionableBytes,
      planError,
      folderError,
    ]
  );

  const failedCount = failedItems.length;
  const handleActivityRetry = useCallback(() => {
    setBlockedStageNotice(null);
    if (failedCount > 0 || hasPendingEmptyFolders) {
      handleRetryFailed();
      return;
    }
    if (planError) {
      retryPlan();
      openDrawer();
    }
  }, [failedCount, hasPendingEmptyFolders, handleRetryFailed, planError, retryPlan, openDrawer]);

  const activityActions = useMemo<UploadActivityActions>(
    () => ({
      onOpen: openDrawer,
      onCancel: handleAbortUpload,
      onRetry: handleActivityRetry,
      onDismiss: dismissSession,
    }),
    [openDrawer, handleAbortUpload, handleActivityRetry, dismissSession]
  );

  return {
    session,
    isDrawerOpen,
    isUploading,
    hasStarted,
    isCleanComplete,
    hasProtectedSession,
    blockedStageNotice,
    activity,
    activityActions,
    queue,
    stageUpload,
    stageFileList,
    stageDroppedFiles,
    stageDroppedUpload,
    openDrawer,
    closeDrawer,
    dismissSession,
    resetSession,
    canAcceptExternalDrop,
    notifyBlockedDrop,
  };
}
