import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountItem,
  ClientFileRecord,
  PoolSummary,
  RenameTarget,
  SelectedAccountGroup,
  ShareTargetItem,
  StagedItem,
} from '../types.js';
import { useMediaQuery } from '../hooks/useBeforeUnload.js';
import { isModalActive } from '../utils/workspaceHelpers.js';

export interface UseWorkspaceModalsOptions {
  isSharePoolActive: boolean;
}

export function useWorkspaceModals({ isSharePoolActive }: UseWorkspaceModalsOptions) {
  const [renameModalItem, setRenameModalItem] = useState<RenameTarget | null>(null);
  const [movePoolTargetAccount, setMovePoolTargetAccount] = useState<AccountItem | null>(null);
  const [moveFilesModalGroup, setMoveFilesModalGroup] = useState<SelectedAccountGroup | null>(null);
  const [activeMoveJobId, setActiveMoveJobId] = useState<string | null>(null);
  const activeMoveJobIdRef = useRef<string | null>(activeMoveJobId);
  activeMoveJobIdRef.current = activeMoveJobId;

  const [isMobileOpen, setIsMobileOpen] = useState<boolean>(false);

  const [stagedFiles, setStagedFiles] = useState<Array<File | StagedItem>>([]);
  const [stagedEmptyFolders, setStagedEmptyFolders] = useState<string[]>([]);
  const [uploadTargetPath, setUploadTargetPath] = useState<string | undefined>(undefined);
  const [isUploadDrawerOpen, setIsUploadDrawerOpen] = useState<boolean>(false);

  const [isExternalChangesOpen, setIsExternalChangesOpen] = useState<boolean>(false);
  const [isExternalChangesClosing, setIsExternalChangesClosing] = useState<boolean>(false);
  const [externalChangesAccountId, setExternalChangesAccountId] = useState<string | undefined>(undefined);

  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState<boolean>(false);
  const [pendingPurgeFiles, setPendingPurgeFiles] = useState<ClientFileRecord[] | null>(null);
  const [isNewFolderOpen, setIsNewFolderOpen] = useState<boolean>(false);
  const [shareModalState, setShareModalState] = useState<{
    items: ShareTargetItem[];
    sourcePoolId: number;
  } | null>(null);
  const [isClearSharePoolOpen, setIsClearSharePoolOpen] = useState<boolean>(false);

  const isMobileViewport = useMediaQuery('(max-width: 768px)');
  const prevMobileViewportRef = useRef(isMobileViewport);
  useEffect(() => {
    if (prevMobileViewportRef.current !== isMobileViewport) {
      prevMobileViewportRef.current = isMobileViewport;
      if (!isMobileViewport) {
        setIsMobileOpen(false);
      }
      setIsExternalChangesOpen(false);
      setIsExternalChangesClosing(false);
      setExternalChangesAccountId(undefined);
    }
  }, [isMobileViewport]);

  const handleOpenNewFolder = useCallback(() => {
    if (isSharePoolActive) return;
    setIsNewFolderOpen(true);
  }, [isSharePoolActive]);

  const handleUploadFiles = useCallback(
    (fileList: FileList) => {
      if (isSharePoolActive) return;
      const list = Array.from(fileList);
      if (list.length > 0) {
        setStagedFiles(list);
        setStagedEmptyFolders([]);
        setUploadTargetPath(undefined);
        setIsUploadDrawerOpen(true);
      }
    },
    [isSharePoolActive]
  );

  const handleStageDroppedUpload = useCallback(
    (dropped: {
      files: Array<{ file: File; virtualPath: string }>;
      emptyFolders: string[];
      basePath?: string;
    }) => {
      if (isSharePoolActive || isModalActive()) return;
      if (dropped.files.length > 0 || dropped.emptyFolders.length > 0) {
        setStagedFiles(dropped.files);
        setStagedEmptyFolders(dropped.emptyFolders);
        setUploadTargetPath(dropped.basePath);
        setIsUploadDrawerOpen(true);
      }
    },
    [isSharePoolActive]
  );

  const handleDropFilesToTable = useCallback((droppedFiles: File[]) => {
    if (isModalActive()) return;
    if (droppedFiles.length > 0) {
      setStagedFiles(droppedFiles);
      setStagedEmptyFolders([]);
      setUploadTargetPath(undefined);
      setIsUploadDrawerOpen(true);
    }
  }, []);

  const handleClearUploadFiles = useCallback(() => {
    setStagedFiles([]);
    setStagedEmptyFolders([]);
    setUploadTargetPath(undefined);
  }, []);

  const handleCloseUploadDrawer = useCallback(() => {
    setIsUploadDrawerOpen(false);
    setStagedFiles([]);
    setStagedEmptyFolders([]);
    setUploadTargetPath(undefined);
  }, []);

  const handleRenamePoolPrompt = useCallback((pool: PoolSummary) => {
    setRenameModalItem({ kind: 'pool', id: String(pool.id), name: pool.name });
  }, []);

  const handleOpenMovePool = useCallback((acc: AccountItem) => {
    setMovePoolTargetAccount(acc);
  }, []);

  const handleOpenExternalChanges = useCallback((accId?: string) => {
    setExternalChangesAccountId(accId);
    setIsExternalChangesClosing(false);
    setIsExternalChangesOpen(true);
  }, []);

  const handleCloseStartExternalChanges = useCallback(() => {
    setIsExternalChangesClosing(true);
  }, []);

  const handleCloseExternalChanges = useCallback(() => {
    setIsExternalChangesOpen(false);
    setIsExternalChangesClosing(false);
    setExternalChangesAccountId(undefined);
  }, []);

  const handleOpenAuthConflicts = useCallback((accountFilterId?: string) => {
    if (accountFilterId) {
      setExternalChangesAccountId(accountFilterId);
    }
    setIsExternalChangesClosing(false);
    setIsExternalChangesOpen(true);
  }, []);

  const handleCloseMobile = useCallback(() => {
    setIsMobileOpen(false);
  }, []);

  const handleToggleMobileMenu = useCallback(() => {
    setIsMobileOpen((o) => !o);
  }, []);

  const handleOpenEmptyTrash = useCallback(() => {
    setPendingPurgeFiles(null);
    setConfirmEmptyTrash(true);
  }, []);

  const handleOpenMoveFilesModal = useCallback((group: SelectedAccountGroup) => {
    setActiveMoveJobId(null);
    setMoveFilesModalGroup(group);
  }, []);

  const handleOpenMoveJob = useCallback((jobId: string) => {
    setMoveFilesModalGroup(null);
    setActiveMoveJobId(jobId);
  }, []);

  const closeModalsForPoolSwitch = useCallback((dismissOpenDoneMoveJob: () => void) => {
    setIsUploadDrawerOpen(false);
    setIsExternalChangesOpen(false);
    setIsExternalChangesClosing(false);
    setShareModalState(null);
    setIsClearSharePoolOpen(false);
    setMoveFilesModalGroup(null);
    dismissOpenDoneMoveJob();
    setActiveMoveJobId(null);
    setPendingPurgeFiles(null);
    setRenameModalItem(null);
  }, []);

  const closeModalsForPopState = useCallback(
    (dismissOpenDoneMoveJob: () => void) => {
      if (renameModalItem) setRenameModalItem(null);
      if (movePoolTargetAccount) setMovePoolTargetAccount(null);
      if (moveFilesModalGroup) setMoveFilesModalGroup(null);
      if (activeMoveJobId) {
        dismissOpenDoneMoveJob();
        setActiveMoveJobId(null);
      }
      if (isUploadDrawerOpen) setIsUploadDrawerOpen(false);
      if (isExternalChangesOpen) {
        setIsExternalChangesOpen(false);
        setIsExternalChangesClosing(false);
      }
      if (isNewFolderOpen) setIsNewFolderOpen(false);
      if (confirmEmptyTrash) setConfirmEmptyTrash(false);
      if (pendingPurgeFiles) setPendingPurgeFiles(null);
      if (shareModalState) setShareModalState(null);
      if (isClearSharePoolOpen) setIsClearSharePoolOpen(false);
    },
    [
      renameModalItem,
      movePoolTargetAccount,
      moveFilesModalGroup,
      activeMoveJobId,
      isUploadDrawerOpen,
      isExternalChangesOpen,
      isNewFolderOpen,
      confirmEmptyTrash,
      pendingPurgeFiles,
      shareModalState,
      isClearSharePoolOpen,
    ]
  );

  const resetForDemoReset = useCallback(() => {
    setIsMobileOpen(false);
    setExternalChangesAccountId(undefined);
    setStagedFiles([]);
    setStagedEmptyFolders([]);
    setUploadTargetPath(undefined);
  }, []);

  return {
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
    stagedFiles,
    setStagedFiles,
    stagedEmptyFolders,
    setStagedEmptyFolders,
    uploadTargetPath,
    setUploadTargetPath,
    isUploadDrawerOpen,
    setIsUploadDrawerOpen,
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
    handleUploadFiles,
    handleStageDroppedUpload,
    handleDropFilesToTable,
    handleClearUploadFiles,
    handleCloseUploadDrawer,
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
  };
}
