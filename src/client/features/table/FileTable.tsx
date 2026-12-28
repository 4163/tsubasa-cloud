import React, { useRef, useState, useEffect, useMemo, useCallback } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography } from '../../tokens.stylex.js';
import { IconUpload } from '../../primitives/Icons.js';
import { useMediaQuery } from '../../hooks/useBeforeUnload.js';
import { useCopiedFeedback } from '../../hooks/useCopiedFeedback.js';
import { useUploadHoverScroll } from '../../hooks/useUploadHoverScroll.js';
import {
  type DragItemPayload,
  getParentDir,
  normalizeVirtualPath,
  markDropHandled,
  setActiveInternalDragPayload,
  rejectInvalidInternalDragOver,
  parseInternalDropItems,
} from '../../utils/virtualPath.js';
import {
  extractDataTransferEntries,
  isInternalItemDrag,
  isExternalFileDrag,
} from '../../utils/dataTransfer.js';
import {
  sortFolders,
  sortFiles,
  getNextSortDirection,
  SESSION_SORT_COL_KEY,
  SESSION_SORT_DIR_KEY,
  SESSION_TRASH_SORT_COL_KEY,
  SESSION_TRASH_SORT_DIR_KEY,
  getSessionSortColumn,
  getSessionSortDirection,
} from '../../utils/fileTableSort.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { FileTableHeader } from './FileTableHeader.js';
import { MemoParentRow, MemoFolderRow } from './FolderRow.js';
import { MemoFileRow } from './FileRow.js';
import { useMarqueeSelection } from './useMarqueeSelection.js';
import { useTableTouchGestures } from './useTableTouchGestures.js';
import { getDragPayload, type TableDropActions, type TableItem } from './tableDrag.js';
import { useTableKeyboardNav } from './useTableKeyboardNav.js';
import { useHorizontalWheelScroll } from '../../hooks/useHorizontalWheelScroll.js';
import type {
  AccountItem,
  AccountMoveJob,
  ActiveFileMoveEntry,
  ClientFileRecord,
  ClientFolder,
  SortColumn,
  SortDirection,
} from '../../types.js';
import {
  forEachFolderFileHit,
  type SingleAccountFolderInfo,
} from '../../utils/folderAccounts.js';

const TABLE_ROW_HEIGHT_DESKTOP = 36;
const TABLE_ROW_HEIGHT_COARSE = 44;
const TABLE_ROW_HEIGHT_MOBILE = 64;
const DOUBLE_CLICK_MS = 500;

export interface FileTableProps extends TableDropActions {
  files: ClientFileRecord[];
  folders: ClientFolder[];
  currentPath: string;
  searchQuery?: string;
  selectedIds: Set<string>;
  onSelect: (id: string, isMulti: boolean) => void;
  onSelectMultiple?: (ids: string[], mode?: 'set' | 'add' | 'toggle') => void;
  onClearSelection?: () => void;
  onNavigate: (path: string) => void;
  onDownload: (file: ClientFileRecord) => void;
  onDownloadFolder?: (folder: ClientFolder) => void;
  onTrash: (file: ClientFileRecord) => void;
  onDeleteFolder?: (folder: ClientFolder) => void;
  isTrashView?: boolean;
  onRestore?: (file: ClientFileRecord) => void;
  onPermanentDelete?: (file: ClientFileRecord) => void;
  onDropFiles?: (files: File[]) => void;
  onStageDroppedUpload?: (dropped: {
    files: Array<{ file: File; virtualPath: string }>;
    emptyFolders: string[];
    basePath?: string;
  }) => void;
  onCopyItems?: (items: Array<{ kind: 'file' | 'folder'; id: string }>, targetPath: string) => Promise<void> | void;
  scrollRequest?: { id: string; seq: number; targetPath?: string; align?: 'auto' | 'center' } | null;
  onOpenFileLocation?: (item: { kind: 'file' | 'folder'; id: string; virtualPath: string }) => void;
  clipboard?: { mode: 'cut' | 'copy'; items: Array<{ kind: 'file' | 'folder'; id: string; name: string; virtualPath: string }> } | null;
  accounts?: AccountItem[];
  singleAccountFolders?: Map<string, SingleAccountFolderInfo>;
  onTransferFile?: (fileId: string, targetAccountId: string) => Promise<void>;
  transferringFileIds?: ReadonlySet<string>;
  onTransferFolder?: (folder: ClientFolder, targetAccountId: string) => void;
  transferringFolderIds?: ReadonlySet<string>;
  busyTransferAccountIds?: ReadonlySet<string>;
  activeMoveByFileId?: ReadonlyMap<string, ActiveFileMoveEntry>;
  activeMoveByFolderId?: ReadonlyMap<string, AccountMoveJob>;
  onOpenMoveJob?: (jobId: string) => void;
  sortColumn?: SortColumn;
  sortDirection?: SortDirection;
  onSortChange?: (column: SortColumn, direction: SortDirection) => void;
  onShareItem?: (item: { kind: 'file' | 'folder'; id: string; name: string; virtualPath: string }) => void;
  isSharePoolActive?: boolean;
  isLoading?: boolean;
  uploadContextKey?: number | null;
  shareLinksByBatch?: Record<string, Array<{ webViewLink: string; accountId: string }>>;
  onCopyShareLinks?: (batchFolderName: string) => Promise<boolean> | void;
}

type UploadDragTarget = 'gutter' | 'zone' | null;

function getUploadDragTarget(target: EventTarget | null): UploadDragTarget {
  if (!(target instanceof Element)) return null;
  if (
    target.matches('[data-marquee-gutter], [data-file-table-track]') ||
    target.closest('[data-file-row="true"]')
  ) {
    return 'gutter';
  }
  return target.closest('[data-upload-drop-zone]') ? 'zone' : null;
}

function isTableRowGap(target: EventTarget | null): boolean {
  return target instanceof Element && target.matches('[data-file-table-track] > [role="row"]');
}

function isUploadScrollTarget(target: EventTarget | null): boolean {
  return getUploadDragTarget(target) === 'gutter';
}

const styles = stylex.create({
  container: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    height: '100%',
    backgroundColor: colors.surfaceContainer,
    overflow: 'hidden',
    position: 'relative',
  },
  scrollViewport: {
    flex: 1,
    overflowY: 'auto',
    position: 'relative',
    userSelect: 'none',
  },
  virtualTrack: {
    width: '100%',
    position: 'relative',
    flexShrink: 0,
    userSelect: 'none',
  },
  dragChip: {
    position: 'fixed',
    top: 0,
    left: 0,
    pointerEvents: 'none',
    zIndex: 100,
    maxWidth: 'min(240px, 80vw)',
    boxSizing: 'border-box',
    padding: spacing.space4,
    borderRadius: radius.button,
    backgroundColor: colors.brandAccent,
    color: colors.brandAccentText,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  marqueeBox: {
    position: 'absolute',
    top: 0,
    left: 0,
    display: 'none',
    willChange: 'transform, width, height',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.accentGold,
    backgroundColor: colors.accentGoldMarqueeBg,
    borderRadius: radius.compact,
    pointerEvents: 'none',
    zIndex: 50,
    boxSizing: 'border-box',
  },
  emptyState: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    marginLeft: layout.ditherStripHeight,
    padding: spacing.space10,
    textAlign: 'center',
    color: colors.secondaryText,
    gap: spacing.space2,
    boxSizing: 'border-box',
    '@media (max-width: 768px)': {
      marginLeft: '0px',
    },
  },
  emptyTitle: {
    fontFamily: typography.fontFamilyBrand,
    fontSize: typography.fontSizeTitle,
    color: colors.primaryText,
    margin: 0,
  },
  emptyDesc: {
    fontSize: typography.fontSizeBody,
    color: colors.secondaryText,
    maxWidth: 'min(360px, 100%)',
    minWidth: 0,
  },
  emptyQueryWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    maxWidth: '100%',
  },
  emptyQueryText: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  emptyStateDragOver: {
    padding: spacing.space2,
  },
  tableBodyContainer: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100%',
    width: '100%',
    minWidth: '863px',
    paddingLeft: layout.ditherStripHeight,
    position: 'relative',
    boxSizing: 'border-box',
    userSelect: 'none',
    '@media (min-width: 769px)': {
      '@media (pointer: coarse)': {
        minWidth: '899px',
      },
    },
    '@media (max-width: 768px)': {
      minWidth: 0,
      paddingLeft: '0px',
    },
  },
  tableBodyContainerSearching: {
    minWidth: '893px',
    '@media (min-width: 769px)': {
      '@media (pointer: coarse)': {
        minWidth: '939px',
      },
    },
    '@media (max-width: 768px)': {
      minWidth: 0,
    },
  },
  emptyDropZone: {
    flex: 1,
    minHeight: '120px',
    width: '100%',
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    padding: spacing.space2,
  },
  dropBox: {
    flex: 1,
    width: '100%',
    minHeight: '120px',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.space2,
    borderRadius: radius.card,
    borderWidth: '2px',
    borderStyle: 'dashed',
    borderColor: colors.accentGold,
    backgroundColor: colors.accentGoldDropBg,
    pointerEvents: 'none',
    userSelect: 'none',
    padding: spacing.space6,
  },
  dropBoxInList: {
    position: 'absolute',
    inset: spacing.space2,
    minHeight: 0,
    width: 'auto',
    padding: spacing.space2,
  },
  dropTitle: {
    fontFamily: typography.fontFamilyBrand,
    fontSize: typography.fontSizeTitle,
    fontWeight: typography.fontWeightBrand,
    color: colors.primaryText,
    letterSpacing: '0.02em',
    margin: 0,
    lineHeight: typography.lineHeightBrand,
  },
  dropSubtitle: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    margin: 0,
    lineHeight: typography.lineHeightBody,
  },
  loadingSpinner: {
    position: 'relative',
    width: layout.loadingSpinnerSize,
    height: layout.loadingSpinnerSize,
    borderRadius: radius.pill,
    appearance: 'none',
    color: colors.brandAccent,
    backgroundColor: colors.progressTrack,
  },
});

export function FileTable({
  files,
  folders,
  currentPath,
  searchQuery = '',
  selectedIds,
  onSelect,
  onSelectMultiple,
  onClearSelection,
  onNavigate,
  onDownload,
  onDownloadFolder,
  onTrash,
  onDeleteFolder,
  isTrashView = false,
  onRestore,
  onPermanentDelete,
  onDropFiles,
  onStageDroppedUpload,
  onMoveItems,
  onDropItemsToTrash,
  onCopyItems,
  scrollRequest,
  onOpenFileLocation,
  clipboard,
  accounts = [],
  singleAccountFolders,
  onTransferFile,
  transferringFileIds,
  onTransferFolder,
  transferringFolderIds,
  busyTransferAccountIds,
  activeMoveByFileId,
  activeMoveByFolderId,
  onOpenMoveJob,
  sortColumn: sortColumnProp,
  sortDirection: sortDirectionProp,
  onSortChange,
  onShareItem,
  isSharePoolActive = false,
  isLoading = false,
  uploadContextKey = 0,
  shareLinksByBatch,
  onCopyShareLinks,
}: FileTableProps) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const [isDropZoneActive, setDropZoneActive] = useState(false);
  const [dragOverRowId, setDragOverRowId] = useState<string | null>(null);
  const { copiedKey: copiedBatchId, markCopied: markCopiedBatch } = useCopiedFeedback<string>();
  const lastSelectedIdRef = useRef<string | null>(null);
  const anchorIndexRef = useRef<number>(-1);
  const focusIndexRef = useRef<number>(-1);
  const lastHandledScrollSeqRef = useRef<number>(0);
  const lastClickRef = useRef<{ id: string; path: string; time: number } | null>(null);
  const isMobile = useMediaQuery('(max-width: 768px)');
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const rowHeight = isMobile
    ? TABLE_ROW_HEIGHT_MOBILE
    : isCoarsePointer
      ? TABLE_ROW_HEIGHT_COARSE
      : TABLE_ROW_HEIGHT_DESKTOP;

  const folderMetrics = useMemo(() => {
    const sizeMap = new Map<string, number>();
    const modifiedMap = new Map<string, number>();

    for (const folder of folders) {
      sizeMap.set(folder.id, 0);
    }

    forEachFolderFileHit(folders, files, (folderId, file) => {
      const size = file.sizeBytes || 0;
      if (size > 0) {
        sizeMap.set(folderId, (sizeMap.get(folderId) || 0) + size);
      }
      const fileTime = new Date(file.updatedAt).getTime() || 0;
      const prevTime = modifiedMap.get(folderId);
      if (prevTime === undefined || fileTime > prevTime) {
        modifiedMap.set(folderId, fileTime);
      }
    });

    for (const folder of folders) {
      if (!modifiedMap.has(folder.id)) {
        modifiedMap.set(folder.id, new Date(folder.updatedAt).getTime() || 0);
      }
    }

    return { sizeMap, modifiedMap };
  }, [folders, files]);

  const defaultSortColumn: SortColumn = isTrashView ? 'date' : 'name';
  const defaultSortDirection: SortDirection = isTrashView ? 'desc' : 'asc';

  const [internalSortColumn, setInternalSortColumn] = useState<SortColumn>(() =>
    getSessionSortColumn(defaultSortColumn, isTrashView)
  );
  const [internalSortDirection, setInternalSortDirection] = useState<SortDirection>(() =>
    getSessionSortDirection(defaultSortDirection, isTrashView)
  );

  const currentSortColumn = sortColumnProp ?? internalSortColumn;
  const currentSortDirection = sortDirectionProp ?? internalSortDirection;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const colKey = isTrashView ? SESSION_TRASH_SORT_COL_KEY : SESSION_SORT_COL_KEY;
    const dirKey = isTrashView ? SESSION_TRASH_SORT_DIR_KEY : SESSION_SORT_DIR_KEY;
    try {
      window.sessionStorage.setItem(colKey, currentSortColumn);
      window.sessionStorage.setItem(dirKey, currentSortDirection);
    } catch {
    }
  }, [isTrashView, currentSortColumn, currentSortDirection]);

  const handleSort = (column: SortColumn) => {
    const newDirection = getNextSortDirection(
      column,
      currentSortColumn === column,
      currentSortDirection
    );
    if (sortColumnProp === undefined) {
      setInternalSortColumn(column);
    }
    if (sortDirectionProp === undefined) {
      setInternalSortDirection(newDirection);
    }
    onSortChange?.(column, newDirection);
  };

  const cleanPath = normalizeVirtualPath(currentPath);
  const { updateHover, cancelHover, resetHover } = useUploadHoverScroll({
    viewportRef: parentRef,
    enabled: !isTrashView && !isSharePoolActive && uploadContextKey !== null,
    contextKey: `${uploadContextKey}:${cleanPath}`,
    isEligibleTarget: isUploadScrollTarget,
  });

  useEffect(() => {
    setDropZoneActive(false);
  }, [uploadContextKey, cleanPath, isTrashView, isSharePoolActive]);

  const processDropTarget = useCallback(
    async (e: React.DragEvent, targetVirtualPath: string) => {
      if (isTrashView || isSharePoolActive) return;
      e.preventDefault();
      e.stopPropagation();
      markDropHandled(e);
      setActiveInternalDragPayload(null);
      setDropZoneActive(false);
      resetHover();
      setDragOverRowId(null);

      if (!e.dataTransfer) return;

      if (isInternalItemDrag(e)) {
        const isCopyDrag = (e.ctrlKey || e.altKey) && Boolean(onCopyItems);
        const parsed = parseInternalDropItems(e, targetVirtualPath, isCopyDrag);
        if (parsed) {
          if (isCopyDrag) {
            onCopyItems?.(parsed, targetVirtualPath);
          } else {
            onMoveItems?.(parsed, targetVirtualPath);
          }
        }
        return;
      }

      if (isExternalFileDrag(e)) {
        if (onStageDroppedUpload) {
          const extracted = await extractDataTransferEntries(e.dataTransfer, targetVirtualPath);
          if (extracted.files.length > 0 || extracted.emptyFolders.length > 0) {
            onStageDroppedUpload(extracted);
          }
        } else if (onDropFiles && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          onDropFiles(Array.from(e.dataTransfer.files));
        }
      }
    },
    [isTrashView, isSharePoolActive, onMoveItems, onCopyItems, onStageDroppedUpload, onDropFiles, resetHover]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => processDropTarget(e, cleanPath),
    [processDropTarget, cleanPath]
  );

  const handleUploadDrag = (e: React.DragEvent<HTMLDivElement>) => {
    if (isTrashView || isSharePoolActive || !isExternalFileDrag(e)) return;
    const target = getUploadDragTarget(e.target);
    if (!target && isTableRowGap(e.target)) {
      cancelHover();
      return;
    }
    setDropZoneActive(target !== null);
    if (target === 'gutter') updateHover(e.clientX, e.clientY);
    else if (target === 'zone') cancelHover();
    else resetHover();
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleRowDrop = useCallback(
    (e: React.DragEvent, targetVirtualPath: string) => processDropTarget(e, targetVirtualPath),
    [processDropTarget]
  );

  const accountById = useMemo(() => {
    const map = new Map<string, AccountItem>();
    for (const acc of accounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [accounts]);

  const canTransferAccounts = Boolean(!isSharePoolActive && !isTrashView && accounts && accounts.length > 1);
  const canTransferFiles = canTransferAccounts && Boolean(onTransferFile);
  const canTransferFolders = canTransferAccounts && Boolean(onTransferFolder);

  const isSearching = searchQuery.trim().length > 0;
  const searchLower = searchQuery.toLowerCase();

  const items = useMemo<TableItem[]>(() => {
    const result: TableItem[] = [];

    if (isTrashView) {
      const list = isSearching
        ? files.filter(
            (f) =>
              f.name.toLowerCase().includes(searchLower) ||
              (f.virtualPath && f.virtualPath.toLowerCase().includes(searchLower))
          )
        : files;

      const sortedList = sortFiles(list, currentSortColumn, currentSortDirection, true, {
        accountById,
        canTransfer: false,
        useVirtualPathName: true,
      });
      sortedList.forEach((f) => result.push({ kind: 'trash', data: f }));
    } else if (isSearching) {
      const matchedFolders = folders.filter(
        (f) => f.name.toLowerCase().includes(searchLower) || f.virtualPath.toLowerCase().includes(searchLower)
      );
      const sortedFoldersList = sortFolders(matchedFolders, currentSortColumn, currentSortDirection, {
        folderSizeMap: folderMetrics.sizeMap,
        folderModifiedMap: folderMetrics.modifiedMap,
        singleAccountFolders,
        accountById,
        canTransfer: canTransferFolders,
        useVirtualPathName: true,
      });
      sortedFoldersList.forEach((f) => result.push({ kind: 'folder', data: f }));

      const matchedFiles = files.filter(
        (f) =>
          !f.isTrashed &&
          (f.name.toLowerCase().includes(searchLower) || f.virtualPath.toLowerCase().includes(searchLower))
      );
      const sortedFilesList = sortFiles(matchedFiles, currentSortColumn, currentSortDirection, false, {
        accountById,
        canTransfer: canTransferFiles,
        useVirtualPathName: true,
      });
      sortedFilesList.forEach((f) => result.push({ kind: 'file', data: f }));
    } else {
      if (cleanPath !== '/') {
        result.push({ kind: 'parent', path: getParentDir(cleanPath) });
      }

      const dirFolders = folders.filter((f) => getParentDir(f.virtualPath) === cleanPath);
      const sortedFoldersList = sortFolders(dirFolders, currentSortColumn, currentSortDirection, {
        folderSizeMap: folderMetrics.sizeMap,
        folderModifiedMap: folderMetrics.modifiedMap,
        singleAccountFolders,
        accountById,
        canTransfer: canTransferFolders,
        useVirtualPathName: false,
      });
      sortedFoldersList.forEach((f) => result.push({ kind: 'folder', data: f }));

      const dirFiles = files.filter((f) => !f.isTrashed && getParentDir(f.virtualPath) === cleanPath);
      const sortedFilesList = sortFiles(dirFiles, currentSortColumn, currentSortDirection, false, {
        accountById,
        canTransfer: canTransferFiles,
        useVirtualPathName: false,
      });
      sortedFilesList.forEach((f) => result.push({ kind: 'file', data: f }));
    }

    return result;
  }, [
    isTrashView,
    isSearching,
    searchLower,
    cleanPath,
    files,
    folders,
    currentSortColumn,
    currentSortDirection,
    folderMetrics,
    singleAccountFolders,
    accountById,
    canTransferFolders,
    canTransferFiles,
  ]);

  const selectableItems = useMemo(
    () => items.filter(item => item.kind !== 'parent'),
    [items]
  );
  const selectableIds = useMemo(() => selectableItems.map((item) => item.data.id), [selectableItems]);
  const selectedInViewCount = useMemo(
    () => selectableIds.reduce((count, id) => (selectedIds.has(id) ? count + 1 : count), 0),
    [selectableIds, selectedIds]
  );
  const isAllSelected = selectableIds.length > 0 && selectedInViewCount === selectableIds.length;
  const isIndeterminate = selectedInViewCount > 0 && !isAllSelected;

  const clipboardCutIds = useMemo(() => {
    const set = new Set<string>();
    if (clipboard?.mode === 'cut') {
      for (const ci of clipboard.items) {
        set.add(ci.id);
      }
    }
    return set;
  }, [clipboard]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const selectableItemsRef = useRef(selectableItems);
  selectableItemsRef.current = selectableItems;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const selectFromTouch = (id: string, multi: boolean) => {
    const index = items.findIndex(item => item.kind !== 'parent' && item.data.id === id);
    anchorIndexRef.current = index;
    focusIndexRef.current = index;
    lastSelectedIdRef.current = id;
    onSelect(id, multi);
  };

  const { handleTouchPointerDown, armedId, rangeExtractor, chipRef } = useTableTouchGestures({
    viewportRef: parentRef,
    poolId: uploadContextKey,
    path: cleanPath,
    searchQuery,
    items,
    selectableItems,
    selectedIds,
    transferringFileIds,
    transferringFolderIds,
    onSelect: selectFromTouch,
    onNavigate,
    onMoveItems: isTrashView || isSharePoolActive ? undefined : onMoveItems,
    onDropItemsToTrash: isTrashView ? undefined : onDropItemsToTrash,
  });

  const rowVirtualizer = useVirtualizer({
    rangeExtractor,
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => rowHeight,
    overscan: 4,
  });

  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, rowVirtualizer]);

  const getTotalSize = useCallback(() => rowVirtualizer.getTotalSize(), [rowVirtualizer]);

  const { marqueeBoxRef, justFinishedMarquee, hideMarqueeBox, handleMousePointerDown } = useMarqueeSelection({
    viewportRef: parentRef,
    getTotalSize,
    rowHeight,
    itemsRef,
    selectedIds,
    onSelectMultiple,
  });

  const scrollToIndex = useCallback(
    (index: number) => {
      rowVirtualizer.scrollToIndex(index, { align: 'auto' });
    },
    [rowVirtualizer]
  );

  const { resetTypeAhead } = useTableKeyboardNav({
    parentRef,
    items,
    selectableIds,
    selectedIds,
    rowHeight,
    scrollToIndex,
    onSelect,
    onSelectMultiple,
    anchorIndexRef,
    focusIndexRef,
    lastSelectedIdRef,
  });

  useHorizontalWheelScroll({
    viewportRef: parentRef,
    headerRef,
    allowVerticalScrollFirst: true,
  });

  useEffect(() => {
    const handleGlobalDragEnd = () => {
      setActiveInternalDragPayload(null);
      setDropZoneActive(false);
      resetHover();
      setDragOverRowId(null);
      hideMarqueeBox();
    };

    const handleGlobalDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget) {
        handleGlobalDragEnd();
      }
    };

    const handleGlobalDragEnter = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      const grid = parentRef.current?.parentElement;
      if (grid && e.target instanceof Node && !grid.contains(e.target)) {
        handleGlobalDragEnd();
      }
    };

    const handleGlobalMouseUp = () => {
      hideMarqueeBox();
    };

    window.addEventListener('dragenter', handleGlobalDragEnter, true);
    window.addEventListener('dragleave', handleGlobalDragLeave);
    window.addEventListener('dragend', handleGlobalDragEnd);
    window.addEventListener('drop', handleGlobalDragEnd);
    window.addEventListener('mouseup', handleGlobalMouseUp);

    return () => {
      window.removeEventListener('dragenter', handleGlobalDragEnter, true);
      window.removeEventListener('dragleave', handleGlobalDragLeave);
      window.removeEventListener('dragend', handleGlobalDragEnd);
      window.removeEventListener('drop', handleGlobalDragEnd);
      window.removeEventListener('mouseup', handleGlobalMouseUp);
    };
  }, [hideMarqueeBox, resetHover]);

  useEffect(() => {
    anchorIndexRef.current = -1;
    focusIndexRef.current = -1;
    lastSelectedIdRef.current = null;
    lastClickRef.current = null;
    resetTypeAhead();
  }, [cleanPath, resetTypeAhead]);

  useEffect(() => {
    if (!scrollRequest || scrollRequest.seq === lastHandledScrollSeqRef.current) return;
    if (
      scrollRequest.targetPath !== undefined &&
      (isSearching || cleanPath !== normalizeVirtualPath(scrollRequest.targetPath))
    ) {
      return;
    }
    const idx = items.findIndex((it) => it.kind !== 'parent' && it.data.id === scrollRequest.id);
    if (idx === -1) return;
    lastHandledScrollSeqRef.current = scrollRequest.seq;
    anchorIndexRef.current = idx;
    focusIndexRef.current = idx;
    lastSelectedIdRef.current = scrollRequest.id;
    rowVirtualizer.scrollToIndex(idx, { align: scrollRequest.align ?? 'auto' });
  }, [scrollRequest, items, isSearching, cleanPath, rowVirtualizer]);

  const handleCopyBatchLinks = useCallback(
    async (folderId: string, folderName: string) => {
      if (!onCopyShareLinks) return;
      const result = await onCopyShareLinks(folderName);
      if (result !== false) {
        markCopiedBatch(folderId);
      }
    },
    [onCopyShareLinks, markCopiedBatch]
  );

  const handleToggleSelectAll = () => {
    if (selectableIds.length === 0) return;
    if (isAllSelected) {
      if (onSelectMultiple) {
        onSelectMultiple([], 'set');
      } else {
        onClearSelection?.();
      }
    } else {
      if (onSelectMultiple) {
        onSelectMultiple(selectableIds, 'set');
      } else {
        for (const id of selectableIds) {
          if (!selectedIds.has(id)) onSelect(id, true);
        }
      }
    }
  };

  const getNavigationTarget = useCallback(
    (id: string): string | null => {
      if (id === '__parent__') return getParentDir(cleanPath);
      const item = itemsRef.current.find((it) => it.kind === 'folder' && it.data.id === id);
      return item?.kind === 'folder' ? item.data.virtualPath : null;
    },
    [cleanPath]
  );

  const handleItemClick = useCallback(
    (id: string, e: React.MouseEvent) => {
      if (justFinishedMarquee.current) return;

      const hasModifier = e.shiftKey || e.ctrlKey || e.metaKey;
      const navTarget = hasModifier ? null : getNavigationTarget(id);
      if (navTarget === null) {
        lastClickRef.current = null;
      } else {
        const now = performance.now();
        const last = lastClickRef.current;
        if (last && last.id === id && last.path === cleanPath && now - last.time <= DOUBLE_CLICK_MS) {
          lastClickRef.current = null;
          onNavigate(navTarget);
          return;
        }
        lastClickRef.current = { id, path: cleanPath, time: now };
      }

      if (id === '__parent__') {
        anchorIndexRef.current = 0;
        focusIndexRef.current = 0;
        lastSelectedIdRef.current = null;
        onSelect('__parent__', false);
        return;
      }

      const curItems = itemsRef.current;
      const curSelectableItems = selectableItemsRef.current;
      const clickedIdx = curItems.findIndex((it) => it.kind !== 'parent' && it.data.id === id);
      if (clickedIdx !== -1) {
        if (!e.shiftKey || anchorIndexRef.current === -1) {
          anchorIndexRef.current = clickedIdx;
        }
        focusIndexRef.current = clickedIdx;
      }

      if (e.shiftKey && onSelectMultiple) {
        const anchorItem =
          anchorIndexRef.current >= 0 && anchorIndexRef.current < curItems.length
            ? curItems[anchorIndexRef.current]
            : null;
        const anchorId =
          anchorItem && anchorItem.kind !== 'parent'
            ? anchorItem.data.id
            : lastSelectedIdRef.current;
        if (anchorId) {
          const idxA = curSelectableItems.findIndex((it) => it.data.id === anchorId);
          const idxB = curSelectableItems.findIndex((it) => it.data.id === id);
          if (idxA !== -1 && idxB !== -1) {
            const start = Math.min(idxA, idxB);
            const end = Math.max(idxA, idxB);
            const rangeIds = curSelectableItems.slice(start, end + 1).map((it) => it.data.id);
            onSelectMultiple(rangeIds, e.ctrlKey || e.metaKey ? 'add' : 'set');
            return;
          }
        }
      }

      lastSelectedIdRef.current = id;
      onSelect(id, e.shiftKey || e.ctrlKey || e.metaKey);
    },
    [cleanPath, getNavigationTarget, justFinishedMarquee, onNavigate, onSelect, onSelectMultiple]
  );

  const handleCheckboxToggle = useCallback(
    (id: string, e: React.MouseEvent) => {
      e.stopPropagation();
      lastSelectedIdRef.current = id;
      const clickedIdx = itemsRef.current.findIndex((it) => it.kind !== 'parent' && it.data.id === id);
      if (clickedIdx !== -1) {
        anchorIndexRef.current = clickedIdx;
        focusIndexRef.current = clickedIdx;
      }
      onSelect(id, true);
    },
    [onSelect]
  );

  const handleRowDragStart = useCallback(
    (e: React.DragEvent, item: DragItemPayload) => {
      if (isTrashView) {
        e.preventDefault();
        return;
      }
      hideMarqueeBox();
      const curSelectedIds = selectedIdsRef.current;
      const dragPayload = getDragPayload(item, curSelectedIds, selectableItemsRef.current);
      if (!curSelectedIds.has(item.id)) onSelect(item.id, false);
      setActiveInternalDragPayload(dragPayload);
      e.dataTransfer.setData('application/x-tsubasa-items', JSON.stringify(dragPayload));
      e.dataTransfer.effectAllowed = 'copyMove';
    },
    [hideMarqueeBox, isTrashView, onSelect]
  );

  const isSearchActionsExpanded = isSearching && !isTrashView && Boolean(onOpenFileLocation);

  return (
    <div
      role="grid"
      aria-rowcount={items.length + 1}
      aria-label={isTrashView ? 'Trash files' : 'Files'}
      aria-multiselectable="true"
      onDragEnterCapture={handleUploadDrag}
      onDragOverCapture={handleUploadDrag}
      onDragLeave={(e) => {
        if (
          isDropZoneActive &&
          !getUploadDragTarget(e.relatedTarget) &&
          !isTableRowGap(e.relatedTarget)
        ) {
          setDropZoneActive(false);
          resetHover();
        } else if (getUploadDragTarget(e.relatedTarget) !== 'gutter') {
          cancelHover();
        }
      }}
      onDrop={(e) => {
        if (isExternalFileDrag(e) && getUploadDragTarget(e.target) === 'gutter') handleDrop(e);
      }}
      {...stylex.props(styles.container)}
      aria-busy={isLoading ? 'true' : undefined}
    >
      <FileTableHeader
        headerRef={headerRef}
        isMobile={isMobile}
        isSearchActionsExpanded={isSearchActionsExpanded}
        isTrashView={isTrashView}
        selectableCount={selectableIds.length}
        isAllSelected={isAllSelected}
        isIndeterminate={isIndeterminate}
        currentSortColumn={currentSortColumn}
        currentSortDirection={currentSortDirection}
        onToggleSelectAll={handleToggleSelectAll}
        onSort={handleSort}
      />

      <div
        ref={parentRef}
        data-file-table-viewport="true"
        {...stylex.props(styles.scrollViewport)}
        onScroll={(e) => {
          if (headerRef.current) {
            headerRef.current.scrollLeft = e.currentTarget.scrollLeft;
          }
        }}
        onPointerDown={(event) => {
          if (event.pointerType === 'mouse') {
            handleMousePointerDown(event);
          } else {
            lastClickRef.current = null;
            handleTouchPointerDown(event);
          }
        }}
        onDragOver={(e) => {
          if (isTrashView || isSharePoolActive) return;
          if (isInternalItemDrag(e)) {
            const isCopyDrag = (e.ctrlKey || e.altKey) && Boolean(onCopyItems);
            if (rejectInvalidInternalDragOver(e, cleanPath, undefined, isCopyDrag)) {
              return;
            }
            e.preventDefault();
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect = isCopyDrag ? 'copy' : 'move';
            }
            return;
          }
          if (isExternalFileDrag(e)) {
            e.preventDefault();
          }
        }}
        onDrop={(e) => {
          if (isTrashView || isSharePoolActive) return;
          if (isInternalItemDrag(e)) {
            const isCopyDrag = (e.ctrlKey || e.altKey) && Boolean(onCopyItems);
            if (isCopyDrag) {
              handleDrop(e);
            }
          }
        }}
        onClick={() => {
          if (!justFinishedMarquee.current) {
            anchorIndexRef.current = -1;
            focusIndexRef.current = -1;
            lastSelectedIdRef.current = null;
            onClearSelection?.();
          }
        }}
      >
        <div ref={marqueeBoxRef} {...stylex.props(styles.marqueeBox)} aria-hidden="true" />
        {items.length === 0 ? (
          <div
            {...stylex.props(
              styles.emptyState,
              isDropZoneActive && !isTrashView && !isSharePoolActive && styles.emptyStateDragOver
            )}
            data-upload-drop-zone="true"
            onDrop={handleDrop}
          >
            {isDropZoneActive && !isTrashView && !isSharePoolActive ? (
              <div {...stylex.props(styles.dropBox)}>
                <IconUpload size={36} color={colors.accentGold} strokeWidth={2.5} />
                <h3 {...stylex.props(styles.dropTitle)}>Drop files to upload</h3>
                <p {...stylex.props(styles.dropSubtitle)}>
                  Files will be staged for cluster allocation
                </p>
              </div>
            ) : isLoading ? (
              <progress
                aria-label={isTrashView ? 'Loading trash' : 'Loading folder contents'}
                data-loading-spinner="true"
                {...stylex.props(styles.loadingSpinner)}
              />
            ) : (
              <>
                <h3 {...stylex.props(styles.emptyTitle)}>
                  {isTrashView
                    ? 'Trash is empty'
                    : isSearching
                    ? 'No search results'
                    : 'Folder is empty'}
                </h3>
                <p {...stylex.props(styles.emptyDesc)}>
                  {isTrashView ? (
                    'Soft-deleted files across connected accounts will appear here.'
                  ) : isSearching ? (
                    <>
                      {'No files or directories match '}
                      <span {...stylex.props(styles.emptyQueryWrap)}>
                        {'"'}
                        <span
                          {...stylex.props(styles.emptyQueryText)}
                          onMouseEnter={syncOverflowTitle}
                        >
                          {searchQuery}
                        </span>
                        {'".'}
                      </span>
                    </>
                  ) : isSharePoolActive ? (
                    'Files and folders copied to the Share Pool appear here.'
                  ) : (
                    'Upload files or create subfolders to populate this directory.'
                  )}
                </p>
              </>
            )}
          </div>
        ) : (
          <div
            {...stylex.props(
              styles.tableBodyContainer,
              isSearchActionsExpanded && styles.tableBodyContainerSearching
            )}
          >
            <div
              data-file-table-track="true"
              {...stylex.props(styles.virtualTrack)}
              style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
            >
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const item = items[virtualRow.index];
                if (!item) return null;

                if (item.kind === 'parent') {
                  return (
                    <MemoParentRow
                      key={`parent-${virtualRow.index}`}
                      path={item.path}
                      rowIndex={virtualRow.index}
                      virtualSize={virtualRow.size}
                      virtualStart={virtualRow.start}
                      isSelected={selectedIds.has('__parent__')}
                      isDragOver={dragOverRowId === '__parent__'}
                      isTrashView={isTrashView}
                      isSharePoolActive={isSharePoolActive}
                      canCopy={Boolean(onCopyItems)}
                      onItemClick={handleItemClick}
                      onNavigate={onNavigate}
                      onSetDragOverRowId={setDragOverRowId}
                      onRowDrop={handleRowDrop}
                    />
                  );
                }

                if (item.kind === 'folder') {
                  const folder = item.data;
                  const singleAccount = singleAccountFolders?.get(folder.id);
                  const activeMoveJob = activeMoveByFolderId?.get(folder.id);
                  const activeMoveTargetName = activeMoveJob
                    ? (accountById.get(activeMoveJob.targetAccountId)?.displayName?.trim() ||
                      activeMoveJob.targetAccountName)
                    : undefined;
                  const folderBatchLinks =
                    isSharePoolActive && !isTrashView && getParentDir(folder.virtualPath) === '/'
                      ? shareLinksByBatch?.[folder.name]
                      : undefined;
                  return (
                    <MemoFolderRow
                      key={folder.id}
                      folder={folder}
                      rowIndex={virtualRow.index}
                      virtualSize={virtualRow.size}
                      virtualStart={virtualRow.start}
                      isSelected={selectedIds.has(folder.id) || armedId === folder.id}
                      isDragOver={dragOverRowId === folder.id}
                      isCut={clipboardCutIds.has(folder.id)}
                      folderSize={folderMetrics.sizeMap.get(folder.id) || 0}
                      folderModifiedAt={folderMetrics.modifiedMap.get(folder.id)}
                      singleAccount={singleAccount}
                      folderAcc={singleAccount ? accountById.get(singleAccount.accountId) : undefined}
                      accounts={accounts}
                      canTransfer={canTransferFolders}
                      isTransferring={Boolean(transferringFolderIds?.has(folder.id))}
                      busyTransferAccountIds={busyTransferAccountIds}
                      activeMoveJob={activeMoveJob}
                      activeMoveTargetName={activeMoveTargetName}
                      onOpenMoveJob={onOpenMoveJob}
                      onTransferFolder={onTransferFolder}
                      folderBatchLinks={folderBatchLinks}
                      isCopiedBatch={copiedBatchId === folder.id}
                      isTrashView={isTrashView}
                      isSharePoolActive={isSharePoolActive}
                      canCopy={Boolean(onCopyItems)}
                      isSearching={isSearching}
                      onItemClick={handleItemClick}
                      onCheckboxToggle={handleCheckboxToggle}
                      onRowDragStart={handleRowDragStart}
                      onSetDragOverRowId={setDragOverRowId}
                      onRowDrop={handleRowDrop}
                      onShareItem={onShareItem}
                      onOpenFileLocation={onOpenFileLocation}
                      onCopyBatchLinks={onCopyShareLinks ? handleCopyBatchLinks : undefined}
                      onDownloadFolder={onDownloadFolder}
                      onDeleteFolder={onDeleteFolder}
                    />
                  );
                }

                const file = item.data;
                const isTrashItem = item.kind === 'trash';
                const activeMoveEntry = !isTrashItem ? activeMoveByFileId?.get(file.id) : undefined;
                const activeMoveTargetName = activeMoveEntry
                  ? (accountById.get(activeMoveEntry.job.targetAccountId)?.displayName?.trim() ||
                    activeMoveEntry.job.targetAccountName)
                  : undefined;
                return (
                  <MemoFileRow
                    key={isTrashItem ? `trash-${file.id}` : file.id}
                    file={file}
                    isTrashItem={isTrashItem}
                    rowIndex={virtualRow.index}
                    virtualSize={virtualRow.size}
                    virtualStart={virtualRow.start}
                    isSelected={selectedIds.has(file.id) || armedId === file.id}
                    isCut={!isTrashItem && clipboardCutIds.has(file.id)}
                    fileAcc={accountById.get(file.accountId)}
                    accounts={accounts}
                    canTransfer={canTransferFiles}
                    isTransferring={Boolean(transferringFileIds?.has(file.id))}
                    busyTransferAccountIds={busyTransferAccountIds}
                    activeMoveEntry={activeMoveEntry}
                    activeMoveTargetName={activeMoveTargetName}
                    onOpenMoveJob={onOpenMoveJob}
                    isTrashView={isTrashView}
                    isSharePoolActive={isSharePoolActive}
                    isSearching={isSearching}
                    onItemClick={handleItemClick}
                    onCheckboxToggle={handleCheckboxToggle}
                    onRowDragStart={handleRowDragStart}
                    onTransferFile={onTransferFile}
                    onShareItem={onShareItem}
                    onOpenFileLocation={onOpenFileLocation}
                    onDownload={onDownload}
                    onTrash={onTrash}
                    onRestore={onRestore}
                    onPermanentDelete={onPermanentDelete}
                  />
                );
              })}
            </div>

            <div
              {...stylex.props(styles.emptyDropZone)}
              data-upload-drop-zone="true"
              onDrop={handleDrop}
            >
              {isDropZoneActive && !isTrashView && !isSharePoolActive && (
                <div {...stylex.props(styles.dropBox, styles.dropBoxInList)}>
                  <IconUpload size={32} color={colors.accentGold} strokeWidth={2.5} />
                  <h3 {...stylex.props(styles.dropTitle)}>Drop files to upload</h3>
                  <p {...stylex.props(styles.dropSubtitle)}>
                    Files will be staged for cluster allocation
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <div ref={chipRef} hidden aria-hidden="true" data-touch-drag-chip="true" {...stylex.props(styles.dragChip)} />
    </div>
  );
}
