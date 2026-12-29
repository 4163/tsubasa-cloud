import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors, layout, motion, radius, spacing, typography } from '../tokens.stylex.js';
import { Header } from './Header.js';
import { Sidebar } from '../features/sidebar/Sidebar.js';
import { ActionPortal } from './ActionPortal.js';
import { TransferActivityBar } from './TransferActivityBar.js';
import { FileTable } from '../features/table/FileTable.js';
import { DitherDivider } from '../primitives/DitherDivider.js';
import { DemoWorkspaceBackdrop } from '../demo/backdrop.js';
import { IconAlertTriangle, IconClose } from '../primitives/Icons.js';
import { WorkspaceOverlays } from './WorkspaceOverlays.js';
import type { LeaseTier } from '../../shared/lanAccess.js';
import type {
  ClientFileRecord,
  SelectedAccountGroup,
  SelectedShareBatch,
} from '../types.js';
import {
  extractErrorMessage,
  reportDevError,
} from '../utils/workspaceHelpers.js';
import {
  buildSingleAccountFolderMap,
  collectFileIdsUnderFolders,
} from '../utils/folderAccounts.js';
import { maskEmail } from '../utils/format.js';
import { useThemeChoice } from '../hooks/useResolvedTheme.js';
import { useBeforeUnload } from '../hooks/useBeforeUnload.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
import { useAccountOperationJobs } from '../hooks/useAccountOperationJobs.js';
import { useResizeAnimationStopper } from '../hooks/useResizeAnimationStopper.js';
import { useWorkspaceData } from './useWorkspaceData.js';
import { useWorkspaceNavigation } from './useWorkspaceNavigation.js';
import { useWorkspaceModals } from './useWorkspaceModals.js';
import { useDemoCrossTabSync } from './useDemoCrossTabSync.js';
import { useSyncAndRebalance } from './useSyncAndRebalance.js';
import { useSelectionAndClipboard } from '../features/table/useSelectionAndClipboard.js';
import { useItemCrud } from '../features/items/useItemCrud.js';
import { useItemDownload } from '../features/items/useItemDownload.js';
import { useItemMoveCopy } from '../features/items/useItemMoveCopy.js';
import { useTrashMutations } from '../features/items/useTrashMutations.js';
import { useExternalDropUpload } from '../features/upload/useExternalDropUpload.js';
import { useUploadSession, type UploadMutationResult } from '../features/upload/useUploadSession.js';
import { useAccountLifecycle } from '../features/sidebar/useAccountLifecycle.js';
import { useBulkAccountActions } from '../features/sidebar/useBulkAccountActions.js';
import { usePoolManagement } from '../features/sidebar/usePoolManagement.js';
import { useShareActions } from '../features/share/useShareActions.js';
import { clearPoolCache, invalidateShareInspectCache } from '../utils/queryCache.js';
import { getParentDir, normalizeVirtualPath } from '../utils/virtualPath.js';
import { applyWindowTitle, formatWorkspaceTitle } from '../utils/windowTitle.js';
import { updateDebugWorkspaceState } from '../utils/debugHook.js';

const styles = stylex.create({
  shell: {
    width: '100vw',
    height: '100dvh',
    display: 'flex',
    backgroundColor: colors.canvas,
    overflow: 'hidden',
    position: 'relative',
  },
  mainWorkspace: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    height: '100%',
    minWidth: 0,
    overflow: 'hidden',
    position: 'relative',
  },
  workspaceTopChrome: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    minWidth: 0,
    marginLeft: layout.ditherStripHeight,
    '@media (max-width: 768px)': {
      marginLeft: '0px',
    },
  },
  workspaceErrorRegion: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    flexShrink: 0,
  },
  workspaceErrorBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    backgroundColor: colors.dangerSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    borderRadius: radius.compact,
    color: colors.dangerTextOnSurface,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    boxSizing: 'border-box',
  },
  workspaceWarningBanner: {
    backgroundColor: colors.warningSurface,
    borderColor: colors.warningBorder,
    color: colors.warning,
  },
  workspaceErrorContent: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    flex: 1,
  },
  workspaceErrorIcon: {
    flexShrink: 0,
  },
  workspaceErrorText: {
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  workspaceErrorDismissBtn: {
    height: '28px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    backgroundColor: colors.surface,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightSection,
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    whiteSpace: 'nowrap',
    flexShrink: 0,
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      minWidth: '44px',
    },
  },
  workspaceWarningDismissBtn: {
    borderColor: colors.warningBorder,
  },
  fileTableStage: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  fileTablePane: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  fileTablePaneHidden: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    contentVisibility: 'hidden',
    display: {
      default: 'flex',
      '@supports not (content-visibility: hidden)': 'none',
    },
  },
  demoBackdropOverlay: {
    position: 'absolute',
    inset: 0,
    zIndex: 50,
    overflow: 'hidden',
  },
});

const EMPTY_SELECTED_IDS = new Set<string>();

export interface AppProps {
  clientTier?: LeaseTier;
  suspendedForHidden?: boolean;
}

export function App({
  clientTier = 'desktop-web',
  suspendedForHidden = false,
}: AppProps = {}) {
  const { themeChoice, effectiveTheme, handleThemeChange } = useThemeChoice();
  const bindTap = useTapActivation();

  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [showElevatedWarning, setShowElevatedWarning] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.tsubasaDesktop
      ?.isElevated?.()
      .then((elevated) => {
        if (!cancelled && elevated) {
          setShowElevatedWarning(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const surfaceWorkspaceError = useCallback((context: string, err: unknown, fallback: string) => {
    const message = extractErrorMessage(err, fallback);
    setWorkspaceError(message);
    reportDevError(context, err instanceof Error ? err : message);
  }, []);
  const [scrollRequest, setScrollRequest] = useState<{
    id: string;
    seq: number;
    targetPath?: string;
    align?: 'auto' | 'center';
  } | null>(null);

  const isSyncingRef = useRef(false);
  const pendingOpsCountRefForData = useRef(0);
  const currentPathRefForData = useRef('/');
  const uiCallbacksRef = useRef({
    onClearUiState: () => {},
    onRestoreCachedPoolUi: () => {},
    onPoolSwitched: () => {},
    onAuthConflictsDetected: (_accountFilterId?: string) => {},
    onPopStateCloseModals: () => {},
    setSelectedIds: (_updater: React.SetStateAction<Set<string>>) => {},
    handleMoveItems: async (
      _items: Array<{ kind: 'file' | 'folder'; id: string }>,
      _targetFolderPath: string
    ) => {},
    handleCopyItems: async (
      _items: Array<{ kind: 'file' | 'folder'; id: string }>,
      _targetFolderPath: string
    ) => {},
    handleOpenNewFolder: () => {},
    handleOpenRenameSelected: () => {},
    handleDeleteSelected: async () => {},
    handleDownload: (_file: ClientFileRecord) => {},
  });

  const handleClearUiState = useCallback(() => uiCallbacksRef.current.onClearUiState(), []);
  const handleRestoreCachedPoolUi = useCallback(() => uiCallbacksRef.current.onRestoreCachedPoolUi(), []);
  const handlePoolSwitched = useCallback(() => uiCallbacksRef.current.onPoolSwitched(), []);
  const handleAuthConflictsDetected = useCallback(
    (accountFilterId?: string) => uiCallbacksRef.current.onAuthConflictsDetected(accountFilterId),
    []
  );
  const handlePopStateCloseModals = useCallback(() => uiCallbacksRef.current.onPopStateCloseModals(), []);
  const setSelectedIdsProxy = useCallback(
    (updater: React.SetStateAction<Set<string>>) => uiCallbacksRef.current.setSelectedIds(updater),
    []
  );
  const handleMoveItemsProxy = useCallback(
    (items: Array<{ kind: 'file' | 'folder'; id: string }>, targetFolderPath: string) =>
      uiCallbacksRef.current.handleMoveItems(items, targetFolderPath),
    []
  );
  const handleCopyItemsProxy = useCallback(
    (items: Array<{ kind: 'file' | 'folder'; id: string }>, targetFolderPath: string) =>
      uiCallbacksRef.current.handleCopyItems(items, targetFolderPath),
    []
  );
  const handleOpenNewFolderProxy = useCallback(() => uiCallbacksRef.current.handleOpenNewFolder(), []);
  const handleOpenRenameSelectedProxy = useCallback(() => uiCallbacksRef.current.handleOpenRenameSelected(), []);
  const handleDeleteSelectedProxy = useCallback(() => uiCallbacksRef.current.handleDeleteSelected(), []);
  const handleDownloadProxy = useCallback(
    (file: ClientFileRecord) => uiCallbacksRef.current.handleDownload(file),
    []
  );

  const {
    pools,
    setPools,
    poolsRef,
    activePoolId,
    setActivePoolId,
    activePoolIdRef,
    activePool,
    isSharePoolActive,
    isPoolSharePool,
    storage,
    setStorage,
    storageRef,
    discovered,
    setDiscovered,
    discoveredRef,
    files,
    setFiles,
    filesRef,
    folders,
    setFolders,
    foldersRef,
    trashedFiles,
    setTrashedFiles,
    trashedFilesRef,
    loadedFilesPoolId,
    loadedTrashPoolId,
    setLoadedTrashPoolId,
    shareLinksByBatch,
    setShareLinksByBatch,
    shareLinksPoolId,
    pendingDiscrepancies,
    setPendingDiscrepancies,
    trashStaleRef,
    failedFilesLoadPoolRef,
    skipNextPoolEffectRef,
    markTrashStale,
    invalidateAccountPool,
    checkAccountDiscrepancies,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    clearWorkspaceState,
    handleSelectPool,
    presentAuthorizedAccount,
  } = useWorkspaceData({
    currentPathRef: currentPathRefForData,
    isSyncingRef,
    pendingOpsCountRef: pendingOpsCountRefForData,
    surfaceWorkspaceError,
    onClearUiState: handleClearUiState,
    onRestoreCachedPoolUi: handleRestoreCachedPoolUi,
    onPoolSwitched: handlePoolSwitched,
    onAuthConflictsDetected: handleAuthConflictsDetected,
  });

  const {
    renameModalItem,
    setRenameModalItem,
    movePoolTargetAccount,
    setMovePoolTargetAccount,
    moveFilesModalGroup,
    setMoveFilesModalGroup,
    activeMoveJobId,
    setActiveMoveJobId,
    activeMoveJobIdRef,
    isMobileOpen,
    isMobileViewport,
    isExternalChangesOpen,
    isExternalChangesClosing,
    externalChangesAccountId,
    confirmEmptyTrash,
    setConfirmEmptyTrash,
    pendingPurgeFiles,
    setPendingPurgeFiles,
    isNewFolderOpen,
    setIsNewFolderOpen,
    shareModalState,
    setShareModalState,
    isClearSharePoolOpen,
    setIsClearSharePoolOpen,
    handleOpenNewFolder,
    handleRenamePoolPrompt,
    handleOpenMovePool,
    handleOpenExternalChanges,
    handleCloseStartExternalChanges,
    handleCloseExternalChanges,
    handleOpenAuthConflicts,
    handleCloseMobile,
    handleToggleMobileMenu,
    handleOpenEmptyTrash,
    handleOpenMoveFilesModal,
    handleOpenMoveJob,
    closeModalsForPoolSwitch,
    closeModalsForPopState,
    resetForDemoReset,
  } = useWorkspaceModals({ isSharePoolActive });

  const isPopStateBlockedRef = useRef(false);

  const {
    currentPath,
    currentPathRef,
    searchQuery,
    handleSearchChange,
    handleSearchCommit,
    handleClearSearch,
    resetNavigationForPoolSwitch,
    currentNav,
    setCurrentNav,
    currentNavRef,
    hasVisitedFiles,
    hasVisitedTrash,
    filteredAccountIds,
    setFilteredAccountIds,
    handleToggleAccountFilter,
    handleSelectNav,
    handleNavigate,
    handleNavigatePath,
    displayedFiles,
    displayedTrashedFiles,
    displayedFolders,
    visibleSelectableIds,
  } = useWorkspaceNavigation({
    activePoolId,
    loadedFilesPoolId,
    failedFilesLoadPoolRef,
    files,
    folders,
    trashedFiles,
    setSelectedIds: setSelectedIdsProxy,
    setWorkspaceError,
    isPopStateBlockedRef,
    onPopStateCloseModals: handlePopStateCloseModals,
  });

  const deferredSearchQuery = useDeferredValue(searchQuery);
  const isSearchActive = searchQuery.trim().length > 0;

  const {
    selectedIds,
    setSelectedIds,
    clipboard,
    setClipboard,
    handleSelect,
    handleSelectMultiple,
    handleClearSelection,
    handleCutSelected,
    handleCopySelected,
    handlePaste,
    actionableSelectedCount,
    selectedFiles,
    selectedTotalBytes,
  } = useSelectionAndClipboard({
    activePoolId,
    loadedFilesPoolId,
    loadedTrashPoolId,
    isSharePoolActive,
    currentNav,
    currentPath,
    isSearching: isSearchActive,
    files,
    folders,
    trashedFiles,
    displayedFiles,
    displayedTrashedFiles,
    visibleSelectableIds,
    handleNavigate,
    handleMoveItems: handleMoveItemsProxy,
    handleCopyItems: handleCopyItemsProxy,
    handleOpenNewFolder: handleOpenNewFolderProxy,
    handleOpenRenameSelected: handleOpenRenameSelectedProxy,
    handleDeleteSelected: handleDeleteSelectedProxy,
    handleDownload: handleDownloadProxy,
  });

  const {
    pendingOpsCount,
    runPendingOp,
    handleCreateFolder,
    handleDeleteFolder,
    handleDeleteSelected,
    handleTrashItems,
    handleRename,
  } = useItemCrud({
    isSharePoolActive,
    activePoolIdRef,
    poolsRef,
    setPools,
    filesRef,
    setFiles,
    foldersRef,
    setFolders,
    trashedFilesRef,
    setTrashedFiles,
    currentNavRef,
    currentPathRef,
    filteredAccountIds,
    selectedIds,
    setSelectedIds,
    clipboard,
    setClipboard,
    setPendingPurgeFiles,
    setConfirmEmptyTrash,
    setScrollRequest,
    setWorkspaceError,
    surfaceWorkspaceError,
    markTrashStale,
    handleNavigate,
    loadFiles,
    loadTrashFiles,
    loadClusterData,
  });

  const {
    isPreparingDownload,
    downloads,
    hasActiveDownloads,
    pauseDownload,
    resumeDownload,
    cancelDownload,
    retryDownload,
    revealDownload,
    dismissDownload,
    clearFinishedDownloads,
    handleDownload,
    handleDownloadFolder,
    handleDownloadSelected,
  } = useItemDownload({
    activePoolIdRef,
    filesRef,
    foldersRef,
    currentNavRef,
    selectedIds,
    setWorkspaceError,
    surfaceWorkspaceError,
  });

  const {
    pendingMoveConflict,
    setPendingMoveConflict,
    isResolvingMoveConflict,
    setIsResolvingMoveConflict,
    handleMoveItems,
    handleDropItemsToRoot,
    handleResolveMoveConflict,
    handleCopyItems,
  } = useItemMoveCopy({
    isSharePoolActive,
    activePoolIdRef,
    filesRef,
    setFiles,
    foldersRef,
    setFolders,
    currentNavRef,
    currentPathRef,
    selectedIds,
    setSelectedIds,
    clipboard,
    setClipboard,
    setWorkspaceError,
    surfaceWorkspaceError,
    markTrashStale,
    runPendingOp,
    loadFiles,
    loadTrashFiles,
    loadClusterData,
  });

  const {
    handleTrash,
    handleRestoreFile,
    handlePermanentDelete,
    handleConfirmPurgeFiles,
    handleBatchRestore,
    handleEmptyTrashExecute,
  } = useTrashMutations({
    activePoolIdRef,
    filesRef,
    setFiles,
    trashedFilesRef,
    setTrashedFiles,
    trashStaleRef,
    currentNav,
    currentNavRef,
    currentPathRef,
    selectedIds,
    setSelectedIds,
    pendingPurgeFiles,
    setPendingPurgeFiles,
    setConfirmEmptyTrash,
    setWorkspaceError,
    surfaceWorkspaceError,
    markTrashStale,
    runPendingOp,
    loadFiles,
    loadTrashFiles,
    loadClusterData,
  });

  const loadedTrashPoolIdRef = useRef(loadedTrashPoolId);
  loadedTrashPoolIdRef.current = loadedTrashPoolId;

  const refreshAccountData = useCallback(async (poolId: number) => {
    invalidateShareInspectCache();
    invalidateAccountPool(poolId);
    if (activePoolIdRef.current !== poolId) {
      await loadClusterData(activePoolIdRef.current, true);
      return;
    }
    const [accounts] = await Promise.all([
      loadClusterData(poolId),
      loadFiles(currentPathRef.current, poolId),
      loadTrashFiles(poolId),
    ]);
    if (accounts && activePoolIdRef.current === poolId) {
      setFilteredAccountIds((prev) => {
        if (!prev.size) return prev;
        const next = new Set(accounts.map((a) => a.accountId).filter((id) => prev.has(id)));
        return next.size === prev.size ? prev : next;
      });
    }
  }, [activePoolIdRef, currentPathRef, invalidateAccountPool, loadClusterData, loadFiles, loadTrashFiles, setFilteredAccountIds]);

  const jobs = useAccountOperationJobs(refreshAccountData, storage?.accounts);

  const {
    isSyncing,
    syncingAccountIds,
    transferringFileIds,
    transferringFolderIds,
    busyTransferAccountIds,
    accountMoveJobs,
    activeMoveByFileId,
    activeMoveByFolderId,
    handleSyncAll,
    handleSyncAccount,
    accountItems,
    externalChangesAccounts,
    handleTransferFile,
    handleTransferBatch,
    handleTransferFolder,
    handleDismissMoveJob,
    handleRetryFailedMoveJob,
  } = useSyncAndRebalance({
    evacuationAccountIds: jobs.busyAccountIds,
    activePoolId,
    activePoolIdRef,
    isSharePoolActive,
    isPoolSharePool,
    storage,
    discovered,
    discoveredRef,
    files,
    pendingDiscrepancies,
    currentNavRef,
    currentPathRef,
    externalChangesAccountId,
    openMoveJobIdRef: activeMoveJobIdRef,
    setWorkspaceError,
    surfaceWorkspaceError,
    runPendingOp,
    markTrashStale,
    checkAccountDiscrepancies,
    loadClusterData,
    loadFiles,
  });

  const dismissOpenDoneMoveJob = useCallback(() => {
    const openJobId = activeMoveJobIdRef.current;
    if (!openJobId) return;
    const openJob = accountMoveJobs.find((j) => j.jobId === openJobId);
    if (openJob && openJob.status === 'done') {
      handleDismissMoveJob(openJobId);
    }
  }, [accountMoveJobs, activeMoveJobIdRef, handleDismissMoveJob]);

  const handleUploadMutated = useCallback(
    async ({ poolId }: UploadMutationResult) => {
      invalidateShareInspectCache();
      if (poolId === activePoolIdRef.current) {
        await Promise.all([
          loadClusterData(poolId),
          loadFiles(currentPathRef.current, poolId),
        ]);
        return;
      }
      clearPoolCache(poolId);
      void loadClusterData(activePoolIdRef.current);
    },
    [activePoolIdRef, currentPathRef, loadClusterData, loadFiles]
  );

  const uploadSession = useUploadSession({
    activePoolId,
    activePoolName: activePool?.name ?? `Pool ${activePoolId}`,
    isSharePoolActive,
    currentPath,
    accounts: accountItems,
    onUploadMutated: handleUploadMutated,
    suspendedForHidden,
  });

  const { closeDrawer: closeUploadDrawer, resetSession: resetUploadSession } = uploadSession;

  const { handleDropExternalToPath, handleDropExternalToRoot } = useExternalDropUpload({
    isSharePoolActive,
    currentNav,
    currentPath,
    activePoolIdRef,
    canAcceptExternalDrop: uploadSession.canAcceptExternalDrop,
    notifyBlockedDrop: uploadSession.notifyBlockedDrop,
    stageUpload: uploadSession.stageUpload,
    surfaceWorkspaceError,
  });

  const {
    isImporting,
    sidebarError: lifecycleError,
    clearSidebarError: clearLifecycleError,
    driveActionModal,
    setDriveActionModal,
    handleImportOAuth,
    handleEnableAccount,
    handleDisableAccountItem,
    handleRemoveAccountItem,
    handleConfirmDriveAction: handleExecuteDriveAction,
    driveFilesCount,
    driveTotalBytes,
    authUrls,
    authUrlErrors,
    desktopOnlyAuthIds,
    copiedAuthUrlId,
    handleCopyAuthUrl,
    authorizingAccountId,
    handleAuthorizeDemoAccount,
  } = useAccountLifecycle({
    activePoolIdRef,
    clientTier,
    accountItems,
    files,
    trashedFiles,
    loadedTrashPoolIdRef,
    trashStaleRef,
    trackEvacuation: jobs.trackEvacuation,
    refreshAccountData,
    loadClusterData,
    loadTrashFiles,
    presentAuthorizedAccount,
  });

  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const clearSidebarError = useCallback(() => {
    setSidebarError(null);
    clearLifecycleError();
  }, [clearLifecycleError]);

  const {
    bulkActions,
    dialog: bulkAccountDialog,
    close: closeBulkAccountDialog,
    showRemovals,
  } = useBulkAccountActions({
    pools,
    activePoolIdRef,
    busyTransferAccountIds,
    jobs,
    refreshClusterData: (poolId) => loadClusterData(poolId, true),
    invalidateAccountPool,
    setSidebarError: (message) => {
      clearLifecycleError();
      setSidebarError(message);
    },
    refreshAccountData,
    runPendingOp,
  });

  const {
    handleCreatePool,
    handleDeletePool,
    handleSwitchAccountPool,
  } = usePoolManagement({
    poolsRef,
    setPools,
    activePoolIdRef,
    skipNextPoolEffectRef,
    setStorage,
    storageRef,
    setDiscovered,
    discoveredRef,
    currentNavRef,
    currentPathRef,
    setWorkspaceError,
    surfaceWorkspaceError,
    runPendingOp,
    markTrashStale,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    handleSelectPool,
  });

  const {
    handleShareSelected,
    handleShareItem,
    handleShareComplete,
    handleClearSharePoolConfirm,
    handleCopyBatchLinks,
    hasLockedSharePoolAccounts,
  } = useShareActions({
    activePoolId,
    activePoolIdRef,
    isSharePoolActive,
    skipNextPoolEffectRef,
    setActivePoolId,
    accountItems,
    files,
    setFiles,
    folders,
    setFolders,
    setTrashedFiles,
    setLoadedTrashPoolId,
    trashStaleRef,
    shareLinksByBatch,
    setShareLinksByBatch,
    currentNav,
    currentNavRef,
    setCurrentNav,
    currentPathRef,
    selectedIds,
    setSelectedIds,
    setShareModalState,
    setWorkspaceError,
    runPendingOp,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    clearWorkspaceState,
    handleNavigate,
  });

  isSyncingRef.current = isSyncing;

  const handleOpenRenameSelected = useCallback(() => {
    if (isSharePoolActive) return;
    if (selectedIds.size !== 1 || selectedIds.has('__parent__')) return;
    const selectedId = Array.from(selectedIds)[0];
    const foundFolder = folders.find((f) => f.id === selectedId);
    if (foundFolder) {
      setRenameModalItem({ kind: 'folder', id: foundFolder.id, name: foundFolder.name });
      return;
    }
    const allFiles = currentNav === 'trash' ? trashedFiles : files;
    const foundFile = allFiles.find((f) => f.id === selectedId);
    if (foundFile) {
      setRenameModalItem({ kind: 'file', id: foundFile.id, name: foundFile.name });
    }
  }, [isSharePoolActive, selectedIds, currentNav, folders, files, trashedFiles, setRenameModalItem]);

  const handleOpenFileLocation = useCallback(
    (item: { kind: 'file' | 'folder'; id: string; virtualPath: string }) => {
      if (currentNavRef.current === 'trash') return;
      const targetPath = getParentDir(normalizeVirtualPath(item.virtualPath));
      handleNavigate(targetPath, { selectedIds: new Set([item.id]) });
      setScrollRequest((prev) => ({
        id: item.id,
        seq: (prev?.seq ?? 0) + 1,
        targetPath,
        align: 'center',
      }));
    },
    [currentNavRef, handleNavigate]
  );

  const isSearching = deferredSearchQuery.trim().length > 0;
  const singleSelectedSearchItem = useMemo<
    { kind: 'file' | 'folder'; id: string; virtualPath: string } | null
  >(() => {
    if (currentNav === 'trash' || !isSearching || actionableSelectedCount !== 1) return null;
    let targetId: string | null = null;
    for (const id of selectedIds) {
      if (id !== '__parent__' && visibleSelectableIds.has(id)) {
        targetId = id;
        break;
      }
    }
    if (!targetId) return null;
    const foundFolder = displayedFolders.find((f) => f.id === targetId);
    if (foundFolder) {
      return { kind: 'folder', id: foundFolder.id, virtualPath: foundFolder.virtualPath };
    }
    const foundFile = displayedFiles.find((f) => f.id === targetId);
    if (foundFile) {
      return { kind: 'file', id: foundFile.id, virtualPath: foundFile.virtualPath };
    }
    return null;
  }, [
    currentNav,
    isSearching,
    actionableSelectedCount,
    selectedIds,
    visibleSelectableIds,
    displayedFolders,
    displayedFiles,
  ]);

  const handleOpenSelectedFileLocation = useCallback(() => {
    if (!singleSelectedSearchItem) return;
    handleOpenFileLocation(singleSelectedSearchItem);
  }, [singleSelectedSearchItem, handleOpenFileLocation]);

  pendingOpsCountRefForData.current = pendingOpsCount;
  isPopStateBlockedRef.current = driveActionModal.isLoading || pendingOpsCount > 0 || isResolvingMoveConflict;
  currentPathRefForData.current = currentPath;
  uiCallbacksRef.current = {
    onClearUiState: () => {
      setFilteredAccountIds(new Set());
      setSelectedIds(new Set());
      setClipboard(null);
      setWorkspaceError(null);
      clearSidebarError();
      setPendingMoveConflict(null);
      setPendingPurgeFiles(null);
      setIsResolvingMoveConflict(false);
      setScrollRequest(null);
    },
    onRestoreCachedPoolUi: () => {
      setFilteredAccountIds(new Set());
      setSelectedIds(new Set());
      setClipboard(null);
    },
    onPoolSwitched: () => {
      closeBulkAccountDialog();
      resetNavigationForPoolSwitch();
      setWorkspaceError(null);
      clearSidebarError();
      closeModalsForPoolSwitch(dismissOpenDoneMoveJob, closeUploadDrawer);
      setPendingMoveConflict(null);
      setIsResolvingMoveConflict(false);
      setDriveActionModal((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
    },
    onAuthConflictsDetected: handleOpenAuthConflicts,
    onPopStateCloseModals: () => {
      closeBulkAccountDialog();
      closeModalsForPopState(dismissOpenDoneMoveJob, closeUploadDrawer);
      if (pendingMoveConflict) setPendingMoveConflict(null);
      if (driveActionModal.isOpen && !driveActionModal.isLoading) {
        setDriveActionModal((prev) => ({ ...prev, isOpen: false }));
      }
    },
    setSelectedIds,
    handleMoveItems,
    handleCopyItems,
    handleOpenNewFolder,
    handleOpenRenameSelected,
    handleDeleteSelected,
    handleDownload,
  };

  const hasInFlightAppProcess =
    isSyncing ||
    isImporting ||
    transferringFileIds.size > 0 ||
    uploadSession.hasInFlightUpload ||
    hasActiveDownloads ||
    driveActionModal.isLoading ||
    pendingOpsCount > 0;

  useBeforeUnload(hasInFlightAppProcess);
  useResizeAnimationStopper();

  useEffect(() => {
    applyWindowTitle(
      formatWorkspaceTitle({
        poolName: activePool?.name,
        isSharePool: isSharePoolActive,
        currentNav,
        currentPath,
        searchQuery: deferredSearchQuery,
      })
    );
  }, [activePool?.name, isSharePoolActive, currentNav, currentPath, deferredSearchQuery]);

  useEffect(() => {
    if (currentNav === 'trash') {
      if (loadedTrashPoolId !== activePoolId || trashStaleRef.current) {
        void loadTrashFiles(activePoolId);
      }
    }
    setConfirmEmptyTrash(false);
    setPendingPurgeFiles(null);
  }, [
    currentNav,
    activePoolId,
    loadedTrashPoolId,
    trashStaleRef,
    loadTrashFiles,
    setConfirmEmptyTrash,
    setPendingPurgeFiles,
  ]);

  const isSharePoolDataReady = isSharePoolActive && loadedFilesPoolId === activePoolId;
  const isShareLinksReady = isSharePoolDataReady && shareLinksPoolId === activePoolId;

  useEffect(() => {
    if (
      isSharePoolDataReady &&
      files.length === 0 &&
      folders.length === 0 &&
      hasLockedSharePoolAccounts &&
      (loadedTrashPoolId !== activePoolId || trashStaleRef.current)
    ) {
      void loadTrashFiles(activePoolId);
    }
  }, [
    isSharePoolDataReady,
    files.length,
    folders.length,
    hasLockedSharePoolAccounts,
    loadedTrashPoolId,
    activePoolId,
    trashStaleRef,
    loadTrashFiles,
  ]);
  const isTableLoading =
    currentNav === 'trash' ? loadedTrashPoolId !== activePoolId : loadedFilesPoolId !== activePoolId;
  const activeBatchFolderName =
    isShareLinksReady && currentNav !== 'trash' && currentPath !== '/'
      ? (currentPath.split('/').filter(Boolean)[0] ?? null)
      : null;
  const activeBatchLinks = activeBatchFolderName ? (shareLinksByBatch[activeBatchFolderName] ?? []) : [];

  const trashedTotalBytes = useMemo(
    () => trashedFiles.reduce((acc, f) => acc + (f.sizeBytes || 0), 0),
    [trashedFiles]
  );
  const pendingPurgeTotalBytes = useMemo(
    () => (pendingPurgeFiles ?? []).reduce((acc, f) => acc + (f.sizeBytes || 0), 0),
    [pendingPurgeFiles]
  );
  const sharePoolTotalBytes = useMemo(
    () =>
      Math.max(
        activePool?.totalBytes ?? 0,
        files.reduce((acc, f) => acc + (f.sizeBytes || 0), 0)
      ) + trashedTotalBytes,
    [activePool?.totalBytes, files, trashedTotalBytes]
  );
  const sharePoolTotalItemCount =
    Math.max(activePool?.fileCount ?? 0, files.length) + folders.length + trashedFiles.length;

  const singleAccountFolders = useMemo(
    () => buildSingleAccountFolderMap(folders, files),
    [folders, files]
  );

  const selectedAccountGroups: SelectedAccountGroup[] = useMemo(() => {
    if (currentNav === 'trash') return [];
    const groupsMap = new Map<
      string,
      { fileIds: string[]; seen: Set<string>; totalBytes: number; itemCount: number }
    >();

    const getOrCreateGroup = (accountId: string) => {
      let group = groupsMap.get(accountId);
      if (!group) {
        group = { fileIds: [], seen: new Set<string>(), totalBytes: 0, itemCount: 0 };
        groupsMap.set(accountId, group);
      }
      return group;
    };

    for (const f of selectedFiles) {
      const group = getOrCreateGroup(f.accountId);
      if (!group.seen.has(f.id)) {
        group.seen.add(f.id);
        group.fileIds.push(f.id);
        group.totalBytes += f.sizeBytes || 0;
      }
      group.itemCount += 1;
    }

    const selectedSingleFolders = displayedFolders.filter(
      (f) => selectedIds.has(f.id) && singleAccountFolders.has(f.id)
    );
    if (selectedSingleFolders.length > 0) {
      const idsByFolder = collectFileIdsUnderFolders(selectedSingleFolders, files);
      const fileById = new Map<string, ClientFileRecord>();
      for (const f of files) {
        if (!f.isTrashed) fileById.set(f.id, f);
      }

      for (const folder of selectedSingleFolders) {
        const info = singleAccountFolders.get(folder.id);
        if (!info) continue;
        const group = getOrCreateGroup(info.accountId);
        group.itemCount += 1;
        const folderFileIds = idsByFolder.get(folder.id) ?? [];
        for (const fid of folderFileIds) {
          if (group.seen.has(fid)) continue;
          group.seen.add(fid);
          group.fileIds.push(fid);
          group.totalBytes += fileById.get(fid)?.sizeBytes || 0;
        }
      }
    }

    return Array.from(groupsMap.entries()).map(([accountId, group]) => {
      const acc = accountItems.find((a) => a.id === accountId);
      return {
        accountId,
        accountName: acc?.displayName || accountId,
        fileIds: group.fileIds,
        totalBytes: group.totalBytes,
        itemCount: group.itemCount,
      };
    });
  }, [currentNav, selectedFiles, displayedFolders, selectedIds, singleAccountFolders, files, accountItems]);

  const selectedShareBatches: SelectedShareBatch[] = useMemo(() => {
    if (!isShareLinksReady || currentNav === 'trash' || currentPath !== '/') {
      return [];
    }
    const batches: SelectedShareBatch[] = [];
    for (const folder of displayedFolders) {
      if (!selectedIds.has(folder.id)) continue;
      const segments = folder.virtualPath.split('/').filter(Boolean);
      if (segments.length !== 1) continue;
      const batchFolderName = segments[0];
      const links = shareLinksByBatch[batchFolderName] ?? [];
      if (links.length === 0) continue;
      batches.push({
        batchFolderName,
        linksCount: links.length,
      });
    }
    return batches;
  }, [isShareLinksReady, currentNav, currentPath, displayedFolders, selectedIds, shareLinksByBatch]);

  const modalFiles = useMemo(() => {
    if (!moveFilesModalGroup) return [];
    const idsSet = new Set(moveFilesModalGroup.fileIds);
    return files.filter(
      (f) => idsSet.has(f.id) && f.accountId === moveFilesModalGroup.accountId && !f.isTrashed
    );
  }, [moveFilesModalGroup, files]);

  const activeMoveJob = useMemo(
    () => (activeMoveJobId ? accountMoveJobs.find((j) => j.jobId === activeMoveJobId) ?? null : null),
    [activeMoveJobId, accountMoveJobs]
  );

  const accountNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const acc of accountItems) {
      map.set(acc.id, acc.displayName?.trim() || maskEmail(acc.id));
    }
    return map;
  }, [accountItems]);

  const activeMoveSourceAccountIds = useMemo(() => {
    if (isSharePoolActive || currentNav === 'trash') return undefined;
    const ids = new Set<string>();
    for (const job of accountMoveJobs) {
      if (
        (job.status === 'running' || job.status === 'partial' || job.status === 'error') &&
        job.sourceAccountId
      ) {
        ids.add(job.sourceAccountId);
      }
    }
    return ids.size > 0 ? ids : undefined;
  }, [isSharePoolActive, currentNav, accountMoveJobs]);

  const hasTransferringSelection = useMemo(() => {
    if (transferringFileIds.size === 0 && transferringFolderIds.size === 0) return false;
    for (const id of selectedIds) {
      if (transferringFileIds.has(id) || transferringFolderIds.has(id)) {
        return true;
      }
    }
    return false;
  }, [selectedIds, transferringFileIds, transferringFolderIds]);

  const handleCloseMoveFilesModal = useCallback(() => {
    dismissOpenDoneMoveJob();
    setActiveMoveJobId(null);
    setMoveFilesModalGroup(null);
  }, [dismissOpenDoneMoveJob, setActiveMoveJobId, setMoveFilesModalGroup]);

  const handleConfirmMoveFiles = useCallback(
    async (fileIds: string[], targetAccountId: string): Promise<string> => {
      const groupAccountId = moveFilesModalGroup?.accountId;
      const rootFolderIds = groupAccountId
        ? displayedFolders
            .filter(
              (folder) =>
                selectedIds.has(folder.id) &&
                singleAccountFolders.get(folder.id)?.accountId === groupAccountId
            )
            .map((folder) => folder.id)
        : [];
      const jobId = await handleTransferBatch(fileIds, targetAccountId, { rootFolderIds });
      activeMoveJobIdRef.current = jobId;
      setActiveMoveJobId(jobId);
      setMoveFilesModalGroup(null);
      return jobId;
    },
    [
      moveFilesModalGroup,
      displayedFolders,
      selectedIds,
      singleAccountFolders,
      handleTransferBatch,
      activeMoveJobIdRef,
      setActiveMoveJobId,
      setMoveFilesModalGroup,
    ]
  );

  const handleDismissMoveJobAndClose = useCallback(
    (jobId: string) => {
      handleDismissMoveJob(jobId);
      setActiveMoveJobId((prev) => (prev === jobId ? null : prev));
      setMoveFilesModalGroup(null);
    },
    [handleDismissMoveJob, setActiveMoveJobId, setMoveFilesModalGroup]
  );

  const handleRetryMoveJob = useCallback(
    (jobId: string) => {
      void handleRetryFailedMoveJob(jobId).then((nextJobId) => {
        if (nextJobId) {
          activeMoveJobIdRef.current = nextJobId;
          setActiveMoveJobId(nextJobId);
        }
      });
    },
    [handleRetryFailedMoveJob, activeMoveJobIdRef, setActiveMoveJobId]
  );

  const handleOpenClearSharePool = useCallback(() => {
    const poolId = activePoolIdRef.current;
    if (loadedTrashPoolIdRef.current !== poolId || trashStaleRef.current) {
      void loadTrashFiles(poolId);
    }
    setIsClearSharePoolOpen(true);
  }, [activePoolIdRef, trashStaleRef, loadTrashFiles, setIsClearSharePoolOpen]);

  const activeBatchFolderNameRef = useRef(activeBatchFolderName);
  activeBatchFolderNameRef.current = activeBatchFolderName;

  const handleCopyActiveShareLinks = useCallback(async () => {
    if (!activeBatchFolderNameRef.current) return false;
    return handleCopyBatchLinks(activeBatchFolderNameRef.current);
  }, [handleCopyBatchLinks]);

  const handleResetDemoModals = useCallback(() => {
    closeBulkAccountDialog();
    resetForDemoReset();
    resetUploadSession();
  }, [closeBulkAccountDialog, resetForDemoReset, resetUploadSession]);

  const { isResettingDemo, hasDemoHydrated, handleResetDemo } = useDemoCrossTabSync({
    storage,
    activePoolId,
    activePoolIdRef,
    setActivePoolId,
    loadedFilesPoolId,
    failedFilesLoadPoolRef,
    skipNextPoolEffectRef,
    currentPath,
    currentPathRef,
    currentNavRef,
    foldersLength: folders.length,
    workspaceError,
    pendingOpsCount,
    pendingOpsCountRef: pendingOpsCountRefForData,
    isSyncing,
    isSyncingRef,
    isPoolSharePool,
    clearWorkspaceState,
    resetNavigationForPoolSwitch,
    onDemoResetModals: handleResetDemoModals,
    onPoolSwitched: handlePoolSwitched,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    markTrashStale,
    checkAccountDiscrepancies,
    handleNavigate,
    surfaceWorkspaceError,
  });

  useEffect(() => {
    if (!__TSUBASA_DEBUG__) return;
    updateDebugWorkspaceState(pendingOpsCount, accountMoveJobs);
  }, [pendingOpsCount, accountMoveJobs]);

  return (
    <div
      {...stylex.props(
        styles.shell,
        effectiveTheme === 'dark' && darkColors
      )}
      data-theme={effectiveTheme}
      inert={suspendedForHidden}
    >
      {__DEMO_MODE__ && (!hasDemoHydrated || isResettingDemo) && (
        <div
          aria-busy="true"
          aria-label="Loading workspace"
          {...stylex.props(styles.demoBackdropOverlay)}
        >
          <DemoWorkspaceBackdrop
            effectiveTheme={effectiveTheme}
            themeChoice={themeChoice}
            isDemoMode={true}
          />
        </div>
      )}

      <Sidebar
        accounts={accountItems}
        bulkActions={bulkActions}
        filteredAccountIds={filteredAccountIds}
        onToggleAccountFilter={handleToggleAccountFilter}
        tsubasaUsedBytes={storage?.totalTsubasaUsedBytes ?? storage?.systemStorage?.systemBytesTotal ?? 0}
        poolHeadroomBytes={storage?.totalHeadroomBytes ?? 0}
        clusterTransfer={storage?.clusterTransfer}
        pools={pools}
        activePoolId={activePoolId}
        onSelectPool={handleSelectPool}
        onCreatePool={handleCreatePool}
        onRenamePoolPrompt={isSharePoolActive ? undefined : handleRenamePoolPrompt}
        onDeletePoolPrompt={isSharePoolActive ? undefined : handleDeletePool}
        onOpenMovePool={handleOpenMovePool}
        currentNav={currentNav}
        onSelectNav={handleSelectNav}
        onRefreshStorage={loadClusterData}
        onSyncAccount={isSharePoolActive ? undefined : handleSyncAccount}
        syncingAccountIds={syncingAccountIds}
        isSyncingAll={isSyncing}
        busyTransferAccountIds={busyTransferAccountIds}
        onOpenExternalChanges={isSharePoolActive ? undefined : handleOpenExternalChanges}
        onImportOAuth={handleImportOAuth}
        onDisableAccount={handleDisableAccountItem}
        onEnableAccount={(id) => {
          if (!busyTransferAccountIds.has(id)) void handleEnableAccount(id);
          else setWorkspaceError('This account is busy moving files.');
        }}
        onRemoveAccount={handleRemoveAccountItem}
        authUrls={authUrls}
        authUrlErrors={authUrlErrors}
        desktopOnlyAuthIds={desktopOnlyAuthIds}
        clientTier={clientTier}
        copiedAuthUrlId={copiedAuthUrlId}
        onCopyAuthUrl={handleCopyAuthUrl}
        authorizingAccountId={authorizingAccountId}
        onAuthorizeDemoAccount={__DEMO_MODE__ ? handleAuthorizeDemoAccount : undefined}
        isImporting={isImporting}
        sidebarError={lifecycleError ?? sidebarError}
        onDismissSidebarError={clearSidebarError}
        isMobileOpen={isMobileOpen}
        isDimmed={isExternalChangesOpen && !isExternalChangesClosing}
        onCloseMobile={handleCloseMobile}
        onDropItemsToRoot={isSharePoolActive ? undefined : handleDropItemsToRoot}
        onDropItemsToTrash={handleTrashItems}
        onDropExternalToRoot={isSharePoolActive ? undefined : handleDropExternalToRoot}
      />

      <div {...stylex.props(styles.mainWorkspace)}>
        <DitherDivider orientation="vertical" isDark={effectiveTheme === 'dark'} />

        <div {...stylex.props(styles.workspaceTopChrome)}>
          <Header
            searchQuery={searchQuery}
            onSearchChange={handleSearchChange}
            onSearchCommit={handleSearchCommit}
            onSearchClear={handleClearSearch}
            theme={themeChoice}
            effectiveTheme={effectiveTheme}
            onThemeChange={handleThemeChange}
            onToggleMobileMenu={handleToggleMobileMenu}
            isMobileMenuOpen={isMobileOpen}
            onResetDemo={__DEMO_MODE__ ? handleResetDemo : undefined}
            isResettingDemo={isResettingDemo}
          />

          <ActionPortal
            currentPath={currentPath}
            onNavigatePath={handleNavigatePath}
            isSearching={isSearchActive}
            onUploadFiles={uploadSession.stageFileList}
            onCreateFolderPrompt={handleOpenNewFolder}
            onSyncAll={handleSyncAll}
            isSyncing={isSyncing}
            isTrashView={currentNav === 'trash'}
            trashedCount={displayedTrashedFiles.length}
            onEmptyTrash={handleOpenEmptyTrash}
            selectedCount={actionableSelectedCount}
            selectedTotalBytes={selectedTotalBytes}
            selectedAccountGroups={selectedAccountGroups}
            onOpenMoveFilesModal={isSharePoolActive ? undefined : handleOpenMoveFilesModal}
            activeMoveSourceAccountIds={activeMoveSourceAccountIds}
            busyTransferAccountIds={busyTransferAccountIds}
            hasTransferringSelection={hasTransferringSelection}
            onClearSelection={handleClearSelection}
            onDeleteSelected={handleDeleteSelected}
            onOpenFileLocation={singleSelectedSearchItem ? handleOpenSelectedFileLocation : undefined}
            onRenamePrompt={isSharePoolActive ? undefined : handleOpenRenameSelected}
            onRestoreSelected={handleBatchRestore}
            onCutSelected={isSharePoolActive ? undefined : handleCutSelected}
            onCopySelected={isSharePoolActive ? undefined : handleCopySelected}
            clipboard={isSharePoolActive ? null : clipboard}
            onPaste={isSharePoolActive ? undefined : handlePaste}
            onMoveItemsToPath={isSharePoolActive ? undefined : handleMoveItems}
            onCopyItemsToPath={isSharePoolActive ? undefined : handleCopyItems}
            onDropExternalToPath={isSharePoolActive ? undefined : handleDropExternalToPath}
            onShareSelected={isSharePoolActive ? undefined : handleShareSelected}
            onDownloadSelected={currentNav === 'trash' ? undefined : handleDownloadSelected}
            isPreparingDownload={isPreparingDownload}
            isSharePoolActive={isSharePoolActive}
            sharePoolItemCount={isSharePoolDataReady ? sharePoolTotalItemCount : 0}
            onClearSharePool={isSharePoolDataReady ? handleOpenClearSharePool : undefined}
            activeShareLinksCount={activeBatchLinks.length}
            onCopyActiveShareLinks={
              activeBatchLinks.length > 0 && activeBatchFolderName ? handleCopyActiveShareLinks : undefined
            }
            selectedShareBatches={selectedShareBatches}
            onCopyShareBatchLinks={handleCopyBatchLinks}
          />

          {(showElevatedWarning || workspaceError || showRemovals) && (
            <div {...stylex.props(styles.workspaceErrorRegion)}>
              {showRemovals && (
                <div role="status" {...stylex.props(styles.workspaceErrorBanner, styles.workspaceWarningBanner)}>
                  <span {...stylex.props(styles.workspaceErrorText)}>
                    {bulkActions.isBulkActionPending ? 'Removing accounts...' : 'Some accounts remain.'}
                  </span>
                  <button
                    type="button"
                    {...bindTap(showRemovals)}
                    {...stylex.props(styles.workspaceErrorDismissBtn, styles.workspaceWarningDismissBtn)}
                  >
                    Show removals
                  </button>
                </div>
              )}
              {showElevatedWarning && (
                <div
                  {...stylex.props(styles.workspaceErrorBanner, styles.workspaceWarningBanner)}
                  role="status"
                >
                  <div {...stylex.props(styles.workspaceErrorContent)}>
                    <IconAlertTriangle size={16} {...stylex.props(styles.workspaceErrorIcon)} />
                    <span {...stylex.props(styles.workspaceErrorText)}>
                      Running as Administrator. Windows blocks file drag-and-drop from File Explorer
                      into elevated apps; restart without elevation to drop files.
                    </span>
                  </div>
                  <button
                    type="button"
                    {...bindTap(() => setShowElevatedWarning(false))}
                    aria-label="Dismiss warning"
                    {...stylex.props(
                      styles.workspaceErrorDismissBtn,
                      styles.workspaceWarningDismissBtn
                    )}
                  >
                    <IconClose size={14} />
                    <span>Dismiss</span>
                  </button>
                </div>
              )}

              {workspaceError && (
                <div {...stylex.props(styles.workspaceErrorBanner)} role="alert">
                  <div {...stylex.props(styles.workspaceErrorContent)}>
                    <IconAlertTriangle size={16} {...stylex.props(styles.workspaceErrorIcon)} />
                    <span {...stylex.props(styles.workspaceErrorText)}>{workspaceError}</span>
                  </div>
                  <button
                    type="button"
                    {...bindTap(() => setWorkspaceError(null))}
                    aria-label="Dismiss error"
                    {...stylex.props(styles.workspaceErrorDismissBtn)}
                  >
                    <IconClose size={14} />
                    <span>Dismiss</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div {...stylex.props(styles.fileTableStage)}>
          {hasVisitedFiles && (
            <div
              {...stylex.props(
                styles.fileTablePane,
                currentNav !== 'files' && styles.fileTablePaneHidden
              )}
              inert={currentNav !== 'files'}
            >
              <FileTable
                files={displayedFiles}
                uploadContextKey={currentNav === 'files' ? activePoolId : null}
                folders={displayedFolders}
                isLoading={isTableLoading && currentNav === 'files'}
                currentPath={currentPath}
                searchQuery={deferredSearchQuery}
                selectedIds={currentNav === 'files' ? selectedIds : EMPTY_SELECTED_IDS}
                onSelect={handleSelect}
                onSelectMultiple={handleSelectMultiple}
                onClearSelection={handleClearSelection}
                onNavigate={handleNavigatePath}
                onOpenFileLocation={handleOpenFileLocation}
                onDownload={handleDownload}
                onDownloadFolder={handleDownloadFolder}
                onTrash={handleTrash}
                onDeleteFolder={handleDeleteFolder}
                isTrashView={false}
                onRestore={handleRestoreFile}
                onPermanentDelete={handlePermanentDelete}
                onDropFiles={isSharePoolActive ? undefined : uploadSession.stageDroppedFiles}
                onStageDroppedUpload={isSharePoolActive ? undefined : uploadSession.stageDroppedUpload}
                onMoveItems={isSharePoolActive ? undefined : handleMoveItems}
                onDropItemsToTrash={handleTrashItems}
                onCopyItems={isSharePoolActive ? undefined : handleCopyItems}
                scrollRequest={scrollRequest}
                clipboard={isSharePoolActive ? null : clipboard}
                accounts={accountItems}
                singleAccountFolders={singleAccountFolders}
                onTransferFile={isSharePoolActive ? undefined : handleTransferFile}
                transferringFileIds={transferringFileIds}
                onTransferFolder={isSharePoolActive ? undefined : handleTransferFolder}
                transferringFolderIds={transferringFolderIds}
                busyTransferAccountIds={busyTransferAccountIds}
                activeMoveByFileId={isSharePoolActive ? undefined : activeMoveByFileId}
                activeMoveByFolderId={isSharePoolActive ? undefined : activeMoveByFolderId}
                onOpenMoveJob={isSharePoolActive ? undefined : handleOpenMoveJob}
                onShareItem={isSharePoolActive ? undefined : handleShareItem}
                isSharePoolActive={isSharePoolActive}
                shareLinksByBatch={isShareLinksReady ? shareLinksByBatch : undefined}
                onCopyShareLinks={isShareLinksReady ? handleCopyBatchLinks : undefined}
              />
            </div>
          )}

          {hasVisitedTrash && (
            <div
              {...stylex.props(
                styles.fileTablePane,
                currentNav !== 'trash' && styles.fileTablePaneHidden
              )}
              inert={currentNav !== 'trash'}
            >
              <FileTable
                files={displayedTrashedFiles}
                uploadContextKey={currentNav === 'trash' ? activePoolId : null}
                folders={[]}
                isLoading={isTableLoading && currentNav === 'trash'}
                currentPath={currentPath}
                searchQuery={deferredSearchQuery}
                selectedIds={currentNav === 'trash' ? selectedIds : EMPTY_SELECTED_IDS}
                onSelect={handleSelect}
                onSelectMultiple={handleSelectMultiple}
                onClearSelection={handleClearSelection}
                onNavigate={handleNavigatePath}
                onOpenFileLocation={undefined}
                onDownload={handleDownload}
                onDownloadFolder={undefined}
                onTrash={handleTrash}
                onDeleteFolder={handleDeleteFolder}
                isTrashView={true}
                onRestore={handleRestoreFile}
                onPermanentDelete={handlePermanentDelete}
                onDropFiles={undefined}
                onStageDroppedUpload={undefined}
                onMoveItems={undefined}
                clipboard={null}
                accounts={accountItems}
                onTransferFile={undefined}
                transferringFileIds={transferringFileIds}
                onShareItem={undefined}
                isSharePoolActive={isSharePoolActive}
                shareLinksByBatch={undefined}
                onCopyShareLinks={undefined}
              />
            </div>
          )}
        </div>

        <TransferActivityBar
          moveJobs={accountMoveJobs}
          accountNameById={accountNameById}
          onOpenMoveJob={handleOpenMoveJob}
          activePoolId={activePoolId}
          uploadActivity={uploadSession.activity}
          uploadActions={uploadSession.activityActions}
          downloads={downloads}
          onPauseDownload={pauseDownload}
          onResumeDownload={resumeDownload}
          onCancelDownload={cancelDownload}
          onRetryDownload={retryDownload}
          onRevealDownload={revealDownload}
          onDismissDownload={dismissDownload}
          onClearFinishedDownloads={clearFinishedDownloads}
        />
      </div>

      <WorkspaceOverlays
        bulkAccountDialog={bulkAccountDialog}
        currentPath={currentPath}
        currentNav={currentNav}
        activePoolId={activePoolId}
        pools={pools}
        accountItems={accountItems}
        uploadSession={uploadSession}
        isExternalChangesOpen={isExternalChangesOpen}
        onCloseExternalChanges={handleCloseExternalChanges}
        onCloseStartExternalChanges={handleCloseStartExternalChanges}
        externalChangesAccounts={externalChangesAccounts}
        externalChangesAccountId={externalChangesAccountId}
        isMobileSidebarOpen={isMobileViewport && isMobileOpen}
        onExternalChangesResolved={async (summary) => {
          invalidateShareInspectCache();
          if (summary) {
            setPendingDiscrepancies((prev) => ({
              ...prev,
              [summary.accountId]: summary.remainingCount > 0,
            }));
          }
          await Promise.all([
            loadClusterData(),
            summary?.refreshFiles !== false ? loadFiles(currentPath) : Promise.resolve(),
          ]);
        }}
        isNewFolderOpen={isNewFolderOpen}
        onCloseNewFolder={() => setIsNewFolderOpen(false)}
        onCreateFolder={handleCreateFolder}
        renameModalItem={renameModalItem}
        onCloseRenameModal={() => setRenameModalItem(null)}
        onRename={handleRename}
        movePoolTargetAccount={movePoolTargetAccount}
        onCloseMovePool={() => setMovePoolTargetAccount(null)}
        onConfirmMovePool={handleSwitchAccountPool}
        moveFilesModalGroup={moveFilesModalGroup}
        onCloseMoveFilesModal={handleCloseMoveFilesModal}
        modalFiles={modalFiles}
        onConfirmMoveFiles={handleConfirmMoveFiles}
        busyTransferAccountIds={busyTransferAccountIds}
        activeMoveJob={activeMoveJob}
        onRetryFailedMoveJob={handleRetryMoveJob}
        onDismissMoveJob={handleDismissMoveJobAndClose}
        pendingMoveConflict={pendingMoveConflict}
        isResolvingMoveConflict={isResolvingMoveConflict}
        onCloseMoveConflict={() => {
          if (!isResolvingMoveConflict) {
            setPendingMoveConflict(null);
          }
        }}
        onResolveMoveConflict={handleResolveMoveConflict}
        confirmEmptyTrash={confirmEmptyTrash}
        onCloseEmptyTrash={() => setConfirmEmptyTrash(false)}
        onConfirmEmptyTrash={handleEmptyTrashExecute}
        trashedFilesCount={trashedFiles.length}
        trashedTotalBytes={trashedTotalBytes}
        pendingPurgeFiles={pendingPurgeFiles}
        onClosePurgeFiles={() => setPendingPurgeFiles(null)}
        onConfirmPurgeFiles={handleConfirmPurgeFiles}
        pendingPurgeTotalBytes={pendingPurgeTotalBytes}
        shareModalState={shareModalState}
        onCloseShareModal={() => setShareModalState(null)}
        onShareComplete={handleShareComplete}
        isClearSharePoolOpen={isClearSharePoolOpen}
        onCloseClearSharePool={() => setIsClearSharePoolOpen(false)}
        onConfirmClearSharePool={handleClearSharePoolConfirm}
        sharePoolTotalItemCount={sharePoolTotalItemCount}
        sharePoolTotalBytes={sharePoolTotalBytes}
        driveActionModal={driveActionModal}
        onCloseDriveAction={() => {
          if (!driveActionModal.isLoading) {
            setDriveActionModal((prev) => ({ ...prev, isOpen: false }));
          }
        }}
        onConfirmDriveAction={handleExecuteDriveAction}
        driveFilesCount={driveFilesCount}
        driveTotalBytes={driveTotalBytes}
      />
    </div>
  );
}

export default App;
