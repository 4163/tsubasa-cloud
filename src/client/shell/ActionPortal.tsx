import React, { useRef, useState, useEffect, useLayoutEffect, useCallback } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../tokens.stylex.js';
import {
  IconUpload,
  IconFolderPlus,
  IconRefreshCw,
  IconTrash,
  IconFolder,
} from '../primitives/Icons.js';
import { rejectInvalidInternalDragOver, parseInternalDropItems, markDropHandled } from '../utils/virtualPath.js';
import type {
  ActionPortalClipboard,
  SelectedAccountGroup,
  SelectedShareBatch,
} from '../types.js';
import {
  SelectionBatchBar,
  SelectionSummaryContent,
  SelectionActionsContent,
  SelectionClearButton,
  ClipboardPasteBar,
  ClipboardBannerContent,
  SharePoolBar,
  actionButtonStyles,
} from './ActionPortalBars.js';
import { useHorizontalWheelScroll } from '../hooks/useHorizontalWheelScroll.js';
import { useRafResizeObserver } from '../hooks/useRafResizeObserver.js';
import { useMediaQuery } from '../hooks/useBeforeUnload.js';
import { useTapActivation } from '../hooks/useTapActivation.js';

interface ActionPortalProps {
  currentPath: string;
  onNavigatePath: (path: string) => void;
  isSearching?: boolean;
  onUploadFiles: (files: FileList) => void;
  onCreateFolderPrompt: () => void;
  onSyncAll: () => void;
  isSyncing: boolean;
  isTrashView?: boolean;
  trashedCount?: number;
  onEmptyTrash?: () => void;
  selectedCount?: number;
  selectedTotalBytes?: number;
  selectedAccountGroups?: SelectedAccountGroup[];
  onOpenMoveFilesModal?: (group: SelectedAccountGroup) => void;
  activeMoveSourceAccountIds?: ReadonlySet<string>;
  busyTransferAccountIds?: ReadonlySet<string>;
  hasTransferringSelection?: boolean;
  onClearSelection?: () => void;
  onDeleteSelected?: () => void;
  onOpenFileLocation?: () => void;
  onRenamePrompt?: () => void;
  onRestoreSelected?: () => void;
  onCutSelected?: () => void;
  onCopySelected?: () => void;
  clipboard?: ActionPortalClipboard | null;
  onPaste?: () => void;
  onMoveItemsToPath?: (items: Array<{ kind: 'file' | 'folder'; id: string }>, targetPath: string) => void;
  onCopyItemsToPath?: (items: Array<{ kind: 'file' | 'folder'; id: string }>, targetPath: string) => void;
  onDropExternalToPath?: (targetPath: string, dataTransfer: DataTransfer) => void;
  onShareSelected?: () => void;
  onDownloadSelected?: () => void;
  isPreparingDownload?: boolean;
  isSharePoolActive?: boolean;
  sharePoolItemCount?: number;
  onClearSharePool?: () => void;
  activeShareLinksCount?: number;
  onCopyActiveShareLinks?: () => Promise<boolean> | void;
  selectedShareBatches?: SelectedShareBatch[];
  onCopyShareBatchLinks?: (batchFolderName: string) => Promise<boolean> | void;
}

const spinAnimation = stylex.keyframes({
  '0%': { transform: 'rotate(0deg)' },
  '100%': { transform: 'rotate(360deg)' },
});

const styles = stylex.create({
  portalRegion: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    minWidth: 0,
    zIndex: 15,
  },
  primaryBarWrap: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  },
  portal: {
    position: 'relative',
    height: {
      default: layout.actionsPortalHeight,
      '@media (min-width: 769px)': {
        default: layout.actionsPortalHeight,
        '@media (pointer: coarse)': 'auto',
      },
      '@media (max-width: 768px)': 'auto',
    },
    minHeight: {
      default: null,
      '@media (min-width: 769px)': {
        default: null,
        '@media (pointer: coarse)': layout.actionsPortalHeight,
      },
      '@media (max-width: 768px)': layout.actionsPortalHeight,
    },
    paddingTop: {
      default: null,
      '@media (min-width: 769px)': {
        default: null,
        '@media (pointer: coarse)': spacing.space1,
      },
      '@media (max-width: 768px)': spacing.space2,
    },
    paddingBottom: {
      default: null,
      '@media (min-width: 769px)': {
        default: null,
        '@media (pointer: coarse)': spacing.space1,
      },
      '@media (max-width: 768px)': spacing.space2,
    },
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    paddingLeft: {
      default: spacing.space6,
      '@media (max-width: 768px)': spacing.space4,
    },
    paddingRight: {
      default: spacing.space6,
      '@media (max-width: 768px)': spacing.space4,
    },
    rowGap: {
      default: spacing.space3,
      '@media (max-width: 768px)': spacing.space2,
    },
    columnGap: {
      default: spacing.space3,
      '@media (max-width: 768px)': spacing.space2,
    },
    flexWrap: {
      default: 'nowrap',
      '@media (max-width: 768px)': 'wrap',
    },
    overflowX: {
      default: 'hidden',
      '@media (max-width: 768px)': 'clip',
    },
    boxSizing: 'border-box',
  },
  portalCompact: {
    overflowX: 'auto',
  },
  breadcrumbs: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    marginRight: 'auto',
    paddingRight: spacing.space2,
    fontSize: typography.fontSizeBody,
    fontFamily: typography.fontFamilyBody,
    color: colors.secondaryText,
    whiteSpace: 'nowrap',
    flexShrink: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
      whiteSpace: 'normal',
      flexShrink: 1,
      minWidth: 0,
      paddingRight: spacing.space0,
      rowGap: spacing.space1,
      columnGap: spacing.space1,
    },
  },
  crumbBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    color: colors.secondaryText,
    cursor: 'pointer',
    fontSize: typography.fontSizeBody,
    fontFamily: typography.fontFamilyBody,
    paddingTop: spacing.space1,
    paddingBottom: spacing.space1,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    transitionProperty: 'background-color, color, border-color',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  crumbActive: {
    color: colors.primaryText,
    fontWeight: typography.fontWeightTitle,
    cursor: 'default',
  },
  crumbActiveTrash: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space3,
  },
  crumbDragOver: {
    backgroundColor: colors.brandAccentSurface,
    color: colors.brandAccent,
    borderColor: colors.accentGold,
  },
  crumbSeparator: {
    color: colors.dimText,
    userSelect: 'none',
  },
  commandSlot: {
    display: 'contents',
    '@media (max-width: 768px)': {
      display: 'flex',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.space2,
      marginLeft: 'auto',
      minWidth: 0,
      maxWidth: '100%',
    },
  },
  touchDropStrip: {
    position: 'absolute',
    top: '100%',
    left: 0,
    right: 0,
    zIndex: 25,
    minHeight: '56px',
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: spacing.space3,
    boxSizing: 'border-box',
  },
  contextBanner: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    boxSizing: 'border-box',
    overflowX: 'clip',
  },
  selectionSummaryBanner: {
    backgroundColor: colors.surfaceAlt,
  },
  selectionSummaryPills: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.space2,
  },
  selectionActionsBanner: {
    backgroundColor: colors.surface,
    flexWrap: 'wrap',
  },
  clipboardBanner: {
    backgroundColor: colors.brandAccentSurface,
    flexWrap: 'wrap',
  },
  touchDropChip: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.space2,
    minHeight: '44px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'dashed',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    whiteSpace: 'nowrap',
    boxSizing: 'border-box',
    flexShrink: 0,
  },
  touchDropRootChip: {
    backgroundColor: colors.brandAccentSurface,
    borderColor: colors.brandAccent,
    color: colors.brandAccent,
  },
  touchDropTrashChip: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  spinIcon: {
    animationName: spinAnimation,
    animationDuration: '1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
    '@media (prefers-reduced-motion: reduce)': {
      animationName: 'none',
    },
  },
  hiddenInput: {
    display: 'none',
  },
  emptyTrashBtn: {
    height: '32px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.button,
    backgroundColor: colors.danger,
    color: colors.dangerText,
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    whiteSpace: 'nowrap',
    flexShrink: 0,
    transitionProperty: 'background-color, opacity',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerHover,
      },
    },
    ':disabled': {
      opacity: 0.5,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      height: 'auto',
      minHeight: '44px',
    },
  },
});

export function ActionPortal({
  currentPath,
  onNavigatePath,
  isSearching = false,
  onUploadFiles,
  onCreateFolderPrompt,
  onSyncAll,
  isSyncing,
  isTrashView = false,
  trashedCount = 0,
  onEmptyTrash,
  selectedCount = 0,
  selectedTotalBytes = 0,
  selectedAccountGroups,
  onOpenMoveFilesModal,
  activeMoveSourceAccountIds,
  busyTransferAccountIds,
  hasTransferringSelection = false,
  onClearSelection,
  onDeleteSelected,
  onOpenFileLocation,
  onRenamePrompt,
  onRestoreSelected,
  onCutSelected,
  onCopySelected,
  clipboard,
  onPaste,
  onMoveItemsToPath,
  onCopyItemsToPath,
  onDropExternalToPath,
  onShareSelected,
  onDownloadSelected,
  isPreparingDownload = false,
  isSharePoolActive = false,
  sharePoolItemCount = 0,
  onClearSharePool,
  activeShareLinksCount = 0,
  onCopyActiveShareLinks,
  selectedShareBatches,
  onCopyShareBatchLinks,
}: ActionPortalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const portalRef = useRef<HTMLDivElement | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [copyFeedbackVersion, setCopyFeedbackVersion] = useState<number>(0);
  const handleCopyStateChange = useCallback(() => {
    setCopyFeedbackVersion((v) => v + 1);
  }, []);
  const isNarrowViewport = useMediaQuery('(max-width: 768px)');
  const isNarrowViewportRef = useRef(isNarrowViewport);
  isNarrowViewportRef.current = isNarrowViewport;
  const [desktopCompact, setDesktopCompact] = useState<boolean>(false);
  const desktopCompactRef = useRef<boolean>(false);
  desktopCompactRef.current = desktopCompact;
  const compact = isNarrowViewport || desktopCompact;
  const collapseThresholdRef = useRef<number>(0);
  const bindTap = useTapActivation(`${currentPath}|${isTrashView ? 1 : 0}`);

  const accountGroupsKey =
    selectedAccountGroups
      ?.map((g) => `${g.accountId}:${g.itemCount}:${g.fileIds.length}:${g.totalBytes}`)
      .join(',') ?? '';
  const shareBatchesKey =
    selectedShareBatches
      ?.map((b) => `${b.batchFolderName}:${b.linksCount}`)
      .join(',') ?? '';
  const activeMoveSourcesKey = activeMoveSourceAccountIds
    ? Array.from(activeMoveSourceAccountIds).sort().join(',')
    : '';
  const layoutSignature = [
    currentPath,
    isSearching ? 1 : 0,
    selectedCount,
    selectedTotalBytes,
    accountGroupsKey,
    activeMoveSourcesKey,
    shareBatchesKey,
    clipboard ? `${clipboard.mode}:${clipboard.items.length}` : '',
    isTrashView ? 1 : 0,
    isTrashView ? trashedCount : 0,
    isSharePoolActive ? 1 : 0,
    isSharePoolActive && (sharePoolItemCount ?? 0) > 0 ? 1 : 0,
    isSharePoolActive ? activeShareLinksCount : 0,
    isSyncing ? 1 : 0,
    copyFeedbackVersion,
    onRestoreSelected ? 1 : 0,
    onOpenFileLocation ? 1 : 0,
    onRenamePrompt ? 1 : 0,
    onCutSelected ? 1 : 0,
    onCopySelected ? 1 : 0,
    onShareSelected ? 1 : 0,
    onDownloadSelected ? 1 : 0,
    isPreparingDownload ? 1 : 0,
    onDeleteSelected ? 1 : 0,
    onClearSelection ? 1 : 0,
    onPaste ? 1 : 0,
    onClearSharePool ? 1 : 0,
    onCopyActiveShareLinks ? 1 : 0,
    onCopyShareBatchLinks ? 1 : 0,
  ].join('|');

  const styledBadgeBtnsRef = useRef<Set<HTMLElement>>(new Set());

  const clearBadgeFloorWidths = useCallback(() => {
    if (styledBadgeBtnsRef.current.size > 0) {
      for (const prevBtn of styledBadgeBtnsRef.current) {
        prevBtn.style.minWidth = '';
      }
      styledBadgeBtnsRef.current.clear();
    }
  }, []);

  const syncBadgeFloorWidths = useCallback((container: HTMLElement) => {
    clearBadgeFloorWidths();
    if (isNarrowViewportRef.current) return;

    const badgeButtons = Array.from(
      container.querySelectorAll<HTMLElement>('[data-badge-btn="true"]')
    );
    if (badgeButtons.length === 0) return;

    const floors: Array<{ btn: HTMLElement; minWidth: string }> = [];
    for (const btn of badgeButtons) {
      const truncateEl = btn.querySelector<HTMLElement>('[data-badge-truncate="true"]');
      if (!truncateEl) continue;

      const btnStyle = getComputedStyle(btn);
      const padLeft = parseFloat(btnStyle.paddingLeft) || 0;
      const padRight = parseFloat(btnStyle.paddingRight) || 0;
      const borderLeft = parseFloat(btnStyle.borderLeftWidth) || 0;
      const borderRight = parseFloat(btnStyle.borderRightWidth) || 0;
      const gap = parseFloat(btnStyle.columnGap) || parseFloat(btnStyle.gap) || 0;

      let staticWidth = 0;
      for (const child of Array.from(btn.children) as HTMLElement[]) {
        if (child.tagName.toLowerCase() === 'svg') {
          staticWidth += child.getBoundingClientRect().width;
        }
      }
      for (const staticEl of Array.from(
        btn.querySelectorAll<HTMLElement>('[data-badge-static="true"]')
      )) {
        staticWidth += staticEl.getBoundingClientRect().width;
      }

      const totalGaps = Math.max(0, btn.children.length - 1) * gap;
      const truncateFloor = parseFloat(getComputedStyle(truncateEl).minWidth) || 28;
      const floorWidth =
        padLeft + padRight + borderLeft + borderRight + totalGaps + staticWidth + truncateFloor;
      floors.push({ btn, minWidth: `${Math.ceil(floorWidth)}px` });
    }

    for (const { btn, minWidth } of floors) {
      btn.style.minWidth = minWidth;
      styledBadgeBtnsRef.current.add(btn);
    }
  }, [clearBadgeFloorWidths]);

  const measureExpandedScrollWidth = useCallback((container: HTMLElement): number => {
    const compactBtns = Array.from(
      container.querySelectorAll<HTMLElement>('[data-compact-btn]')
    );
    const compactLabels = Array.from(
      container.querySelectorAll<HTMLElement>('[data-compact-label="true"]')
    );
    const compactShorts = Array.from(
      container.querySelectorAll<HTMLElement>('[data-compact-short="true"]')
    );

    const prevWidth = container.style.width;
    container.style.width = 'max-content';
    for (const label of compactLabels) {
      label.style.display = 'inline';
    }
    for (const shortEl of compactShorts) {
      shortEl.style.display = 'none';
    }
    syncBadgeFloorWidths(container);
    for (const badgeBtn of styledBadgeBtnsRef.current) {
      badgeBtn.style.maxWidth = badgeBtn.style.minWidth;
    }
    for (const btn of compactBtns) {
      const pad = btn.dataset.compactBtn === 'primary' ? spacing.space5 : spacing.space4;
      btn.style.width = 'auto';
      btn.style.paddingLeft = pad;
      btn.style.paddingRight = pad;
    }

    const expandedWidth = Math.ceil(container.getBoundingClientRect().width);

    container.style.width = prevWidth;
    for (const badgeBtn of styledBadgeBtnsRef.current) {
      badgeBtn.style.maxWidth = '';
    }
    for (const btn of compactBtns) {
      btn.style.width = '';
      btn.style.paddingLeft = '';
      btn.style.paddingRight = '';
    }
    for (const label of compactLabels) {
      label.style.display = '';
    }
    for (const shortEl of compactShorts) {
      shortEl.style.display = '';
    }
    syncBadgeFloorWidths(container);

    return expandedWidth;
  }, [syncBadgeFloorWidths]);

  const reconcileOverflow = useCallback(() => {
    const el = portalRef.current;
    if (!el) return;
    if (isNarrowViewportRef.current) {
      clearBadgeFloorWidths();
      return;
    }

    const { scrollWidth, clientWidth } = el;
    if (clientWidth === 0) return;

    const applyCompact = (next: boolean) => {
      if (desktopCompactRef.current === next) return;
      desktopCompactRef.current = next;
      setDesktopCompact(next);
    };

    if (!desktopCompactRef.current) {
      if (scrollWidth > clientWidth) {
        collapseThresholdRef.current = scrollWidth;
        applyCompact(true);
      }
      return;
    }

    if (scrollWidth > clientWidth) {
      return;
    }

    if (collapseThresholdRef.current === 0) {
      const expandedWidth = measureExpandedScrollWidth(el);
      if (clientWidth >= expandedWidth + 8) {
        applyCompact(false);
      } else {
        collapseThresholdRef.current = expandedWidth;
      }
      return;
    }

    if (clientWidth >= collapseThresholdRef.current + 8) {
      const expandedWidth = measureExpandedScrollWidth(el);
      if (clientWidth >= expandedWidth + 8) {
        collapseThresholdRef.current = 0;
        applyCompact(false);
      } else {
        collapseThresholdRef.current = expandedWidth;
      }
    }
  }, [clearBadgeFloorWidths, measureExpandedScrollWidth]);

  const prevSignatureRef = useRef<string | null>(null);
  const prevDesktopCompactRef = useRef<boolean>(desktopCompact);
  const prevNarrowRef = useRef<boolean>(isNarrowViewport);
  useLayoutEffect(() => {
    const el = portalRef.current;
    if (!el) return;
    const narrowChanged = prevNarrowRef.current !== isNarrowViewport;
    if (narrowChanged) {
      prevNarrowRef.current = isNarrowViewport;
      collapseThresholdRef.current = 0;
    }
    if (isNarrowViewport) {
      clearBadgeFloorWidths();
      return;
    }
    const signatureChanged = prevSignatureRef.current !== layoutSignature;
    const compactChanged = prevDesktopCompactRef.current !== desktopCompact;
    if (signatureChanged) {
      prevSignatureRef.current = layoutSignature;
      collapseThresholdRef.current = 0;
    }
    if (signatureChanged || compactChanged || narrowChanged) {
      prevDesktopCompactRef.current = desktopCompact;
      syncBadgeFloorWidths(el);
    }
    reconcileOverflow();
  }, [
    layoutSignature,
    desktopCompact,
    isNarrowViewport,
    clearBadgeFloorWidths,
    syncBadgeFloorWidths,
    reconcileOverflow,
  ]);

  const handleFontsReady = useCallback(
    (el: HTMLElement) => {
      syncBadgeFloorWidths(el);
      reconcileOverflow();
    },
    [syncBadgeFloorWidths, reconcileOverflow]
  );

  useRafResizeObserver({
    targetRef: portalRef,
    onResize: reconcileOverflow,
    onFontsReady: handleFontsReady,
  });

  useHorizontalWheelScroll({ viewportRef: portalRef });

  useEffect(() => {
    const handleDragEnd = () => setDragOverIndex(null);
    window.addEventListener('dragend', handleDragEnd);
    return () => window.removeEventListener('dragend', handleDragEnd);
  }, []);

  const cleanPath = currentPath.trim() === '' ? '/' : currentPath;
  const segments = cleanPath.split('/').filter(Boolean);
  const shareResetTrigger = `${currentPath}|${activeShareLinksCount}|${isSharePoolActive ? 1 : 0}`;

  function handleBreadcrumbClick(index: number) {
    if (index === -1) {
      onNavigatePath('/');
    } else {
      const targetPath = '/' + segments.slice(0, index + 1).join('/');
      onNavigatePath(targetPath);
    }
  }

  function handleBreadcrumbDragOver(e: React.DragEvent, index: number) {
    if (isSharePoolActive) return;
    const hasTsubasa = e.dataTransfer?.types?.includes('application/x-tsubasa-items');
    const hasFiles = e.dataTransfer?.types?.includes('Files');
    if (!hasTsubasa && !hasFiles) return;

    const targetPath = index === -1 ? '/' : '/' + segments.slice(0, index + 1).join('/');
    const isCopyDrag = hasTsubasa && (e.ctrlKey || e.altKey) && Boolean(onCopyItemsToPath);
    if (
      rejectInvalidInternalDragOver(
        e,
        targetPath,
        () => setDragOverIndex((prev) => (prev === index ? null : prev)),
        isCopyDrag
      )
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = hasTsubasa ? (isCopyDrag ? 'copy' : 'move') : 'copy';
    setDragOverIndex(index);
  }

  function handleBreadcrumbDragLeave(e: React.DragEvent, index: number) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
      setDragOverIndex((prev) => (prev === index ? null : prev));
    }
  }

  function handleBreadcrumbDrop(e: React.DragEvent, index: number) {
    if (isSharePoolActive) return;
    e.preventDefault();
    e.stopPropagation();
    markDropHandled(e);
    setDragOverIndex(null);
    const targetPath = index === -1 ? '/' : '/' + segments.slice(0, index + 1).join('/');

    if (e.dataTransfer.types.includes('application/x-tsubasa-items')) {
      const isCopyDrag = (e.ctrlKey || e.altKey) && Boolean(onCopyItemsToPath);
      const parsed = parseInternalDropItems(e, targetPath, isCopyDrag);
      if (parsed) {
        if (isCopyDrag) {
          onCopyItemsToPath?.(parsed, targetPath);
        } else {
          onMoveItemsToPath?.(parsed, targetPath);
        }
      }
      return;
    }

    if (e.dataTransfer.types.includes('Files') && e.dataTransfer.files.length > 0) {
      onDropExternalToPath?.(targetPath, e.dataTransfer);
    }
  }

  const hasSelectionActions = Boolean(
    (isTrashView && onRestoreSelected) ||
      (!isTrashView && selectedCount === 1 && onOpenFileLocation) ||
      (!isTrashView && !isSharePoolActive && selectedCount === 1 && onRenamePrompt) ||
      (!isTrashView && !isSharePoolActive && onCutSelected) ||
      (!isTrashView && !isSharePoolActive && onCopySelected) ||
      (!isTrashView && !isSharePoolActive && onShareSelected) ||
      (isSharePoolActive &&
        !isTrashView &&
        selectedShareBatches &&
        selectedShareBatches.length > 0 &&
        onCopyShareBatchLinks) ||
      (!isTrashView && onDownloadSelected) ||
      onDeleteSelected
  );

  return (
    <div data-action-portal-region="true" {...stylex.props(styles.portalRegion)}>
      <div {...stylex.props(styles.primaryBarWrap)}>
        <div
          ref={portalRef}
          data-action-portal-bar="true"
          {...stylex.props(styles.portal, !isNarrowViewport && desktopCompact && styles.portalCompact)}
        >
      <nav aria-label="Breadcrumb" {...stylex.props(styles.breadcrumbs)}>
        <button
          type="button"
          data-drop-path={!isSharePoolActive && !isTrashView ? '/' : undefined}
          {...stylex.props(
            styles.crumbBtn,
            actionButtonStyles.focusRing,
            !isTrashView && !isSearching && segments.length === 0 && styles.crumbActive,
            dragOverIndex === -1 && styles.crumbDragOver
          )}
          {...bindTap(() => handleBreadcrumbClick(-1))}
          onDragOver={(e) => handleBreadcrumbDragOver(e, -1)}
          onDragLeave={(e) => handleBreadcrumbDragLeave(e, -1)}
          onDrop={(e) => handleBreadcrumbDrop(e, -1)}
        >
          All files
        </button>

        {isTrashView ? (
          <>
            <span {...stylex.props(styles.crumbSeparator)}>›</span>
            <span
              {...stylex.props(styles.crumbActive, styles.crumbActiveTrash)}
            >
              <IconTrash size={14} />
              Trash ({trashedCount} item{trashedCount === 1 ? '' : 's'})
            </span>
          </>
        ) : (
          segments.map((segment, idx) => {
            const isLast = idx === segments.length - 1;
            const isActiveCrumb = isLast && !isSearching;
            const targetPath = '/' + segments.slice(0, idx + 1).join('/');
            return (
              <React.Fragment key={segment + idx}>
                <span {...stylex.props(styles.crumbSeparator)}>›</span>
                <button
                  type="button"
                  data-drop-path={!isSharePoolActive ? targetPath : undefined}
                  {...stylex.props(
                    styles.crumbBtn,
                    actionButtonStyles.focusRing,
                    isActiveCrumb && styles.crumbActive,
                    dragOverIndex === idx && styles.crumbDragOver
                  )}
                  {...bindTap(() => {
                    if (!isActiveCrumb) handleBreadcrumbClick(idx);
                  })}
                  onDragOver={(e) => handleBreadcrumbDragOver(e, idx)}
                  onDragLeave={(e) => handleBreadcrumbDragLeave(e, idx)}
                  onDrop={(e) => handleBreadcrumbDrop(e, idx)}
                  aria-current={isActiveCrumb ? 'page' : undefined}
                >
                  {segment}
                </button>
              </React.Fragment>
            );
          })
        )}
      </nav>

      <div {...stylex.props(styles.commandSlot)}>
      {!isNarrowViewport && (
        <SelectionBatchBar
          selectedCount={selectedCount}
          selectedTotalBytes={selectedTotalBytes}
          selectedAccountGroups={selectedAccountGroups}
          onOpenMoveFilesModal={onOpenMoveFilesModal}
          activeMoveSourceAccountIds={activeMoveSourceAccountIds}
          busyTransferAccountIds={busyTransferAccountIds}
          hasTransferringSelection={hasTransferringSelection}
          onClearSelection={onClearSelection}
          onDeleteSelected={onDeleteSelected}
          onOpenFileLocation={onOpenFileLocation}
          onRenamePrompt={onRenamePrompt}
          onRestoreSelected={onRestoreSelected}
          onCutSelected={onCutSelected}
          onCopySelected={onCopySelected}
          onShareSelected={onShareSelected}
          onDownloadSelected={onDownloadSelected}
          isPreparingDownload={isPreparingDownload}
          isTrashView={isTrashView}
          isSharePoolActive={isSharePoolActive}
          selectedShareBatches={selectedShareBatches}
          onCopyShareBatchLinks={onCopyShareBatchLinks}
          compact={compact}
          shareResetTrigger={shareResetTrigger}
          onCopyStateChange={handleCopyStateChange}
        />
      )}

      {!isNarrowViewport && (
        <ClipboardPasteBar
          clipboard={clipboard}
          isTrashView={isTrashView}
          isSharePoolActive={isSharePoolActive}
          onPaste={onPaste}
          compact={compact}
        />
      )}

      {isTrashView ? (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(styles.emptyTrashBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(() => onEmptyTrash?.())}
          disabled={trashedCount === 0}
          aria-label="Empty trash"
          title={compact ? 'Empty trash' : undefined}
        >
          <IconTrash {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Empty trash
          </span>
        </button>
      ) : (
        <>
          {!isSharePoolActive && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                {...stylex.props(styles.hiddenInput)}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onUploadFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />

              <input
                ref={folderInputRef}
                type="file"
                multiple
                webkitdirectory=""
                directory=""
                {...stylex.props(styles.hiddenInput)}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    onUploadFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />

              <button
                type="button"
                data-compact-btn="primary"
                {...stylex.props(actionButtonStyles.primaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
                onClick={() => fileInputRef.current?.click()}
                aria-label="Upload file"
                title={compact ? 'Upload file' : undefined}
              >
                <IconUpload strokeWidth={2.5} {...stylex.props(actionButtonStyles.btnIcon)} />
                <span
                  data-compact-label="true"
                  {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
                >
                  Upload file
                </span>
              </button>

              <button
                type="button"
                data-compact-btn="secondary"
                {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
                onClick={() => folderInputRef.current?.click()}
                aria-label="Upload folder"
                title={compact ? 'Upload folder' : undefined}
              >
                <IconFolderPlus {...stylex.props(actionButtonStyles.btnIcon)} />
                <span
                  data-compact-label="true"
                  {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
                >
                  Upload folder
                </span>
              </button>

              <button
                type="button"
                data-compact-btn="secondary"
                {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
                {...bindTap(onCreateFolderPrompt)}
                aria-label="New folder"
                title={compact ? 'New folder' : undefined}
              >
                <IconFolder {...stylex.props(actionButtonStyles.btnIcon)} />
                <span
                  data-compact-label="true"
                  {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
                >
                  New folder
                </span>
              </button>

              <button
                type="button"
                data-compact-btn="secondary"
                {...stylex.props(
                  actionButtonStyles.secondaryBtn,
                  actionButtonStyles.focusRing,
                  compact && actionButtonStyles.iconOnlyBtn
                )}
                {...bindTap(onSyncAll)}
                disabled={isSyncing}
                aria-busy={isSyncing || undefined}
                aria-label={isSyncing ? 'Fetching Drive changes' : 'Fetch Drive changes'}
                title={compact ? (isSyncing ? 'Fetching Drive changes' : 'Fetch Drive changes') : undefined}
              >
                <IconRefreshCw {...stylex.props(actionButtonStyles.btnIcon, isSyncing && styles.spinIcon)} />
                <span
                  data-compact-label="true"
                  {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
                >
                  {isSyncing ? 'Fetching...' : 'Fetch Drive changes'}
                </span>
              </button>
            </>
          )}

          <SharePoolBar
            isSharePoolActive={isSharePoolActive}
            isTrashView={isTrashView}
            activeShareLinksCount={activeShareLinksCount}
            onCopyActiveShareLinks={onCopyActiveShareLinks}
            sharePoolItemCount={sharePoolItemCount ?? 0}
            onClearSharePool={onClearSharePool}
            compact={compact}
            shareResetTrigger={shareResetTrigger}
            onCopyStateChange={handleCopyStateChange}
          />
        </>
      )}
      </div>
        </div>

        {!isTrashView && (
          <div data-touch-drop-strip="true" {...stylex.props(styles.touchDropStrip)}>
            {!isSharePoolActive && (
              <div
                data-drop-path="/"
                {...stylex.props(styles.touchDropChip, styles.touchDropRootChip)}
              >
                <IconFolder size={14} />
                <span>All files</span>
              </div>
            )}
            <div
              data-drop-trash="true"
              {...stylex.props(styles.touchDropChip, styles.touchDropTrashChip)}
            >
              <IconTrash size={14} />
              <span>Trash</span>
            </div>
          </div>
        )}
      </div>

      {isNarrowViewport && selectedCount > 0 && (
        <>
          <div
            data-action-portal-banner="selection-summary"
            {...stylex.props(styles.contextBanner, styles.selectionSummaryBanner)}
          >
            <div {...stylex.props(styles.selectionSummaryPills)}>
              <SelectionSummaryContent
                selectedCount={selectedCount}
                selectedTotalBytes={selectedTotalBytes}
                selectedAccountGroups={selectedAccountGroups}
                onOpenMoveFilesModal={onOpenMoveFilesModal}
                activeMoveSourceAccountIds={activeMoveSourceAccountIds}
                busyTransferAccountIds={busyTransferAccountIds}
                isSharePoolActive={isSharePoolActive}
                compact={compact}
                useFullGenericSummary={true}
                shareResetTrigger={shareResetTrigger}
              />
            </div>
            <SelectionClearButton
              onClearSelection={onClearSelection}
              shareResetTrigger={shareResetTrigger}
              pinnedRight={true}
            />
          </div>

          {hasSelectionActions && (
            <div
              data-action-portal-banner="selection-actions"
              {...stylex.props(styles.contextBanner, styles.selectionActionsBanner)}
            >
              <SelectionActionsContent
                selectedCount={selectedCount}
                hasTransferringSelection={hasTransferringSelection}
                onDeleteSelected={onDeleteSelected}
                onOpenFileLocation={onOpenFileLocation}
                onRenamePrompt={onRenamePrompt}
                onRestoreSelected={onRestoreSelected}
                onCutSelected={onCutSelected}
                onCopySelected={onCopySelected}
                onShareSelected={onShareSelected}
                onDownloadSelected={onDownloadSelected}
                isPreparingDownload={isPreparingDownload}
                isTrashView={isTrashView}
                isSharePoolActive={isSharePoolActive}
                selectedShareBatches={selectedShareBatches}
                onCopyShareBatchLinks={onCopyShareBatchLinks}
                compact={compact}
                shareResetTrigger={shareResetTrigger}
                onCopyStateChange={handleCopyStateChange}
              />
            </div>
          )}
        </>
      )}

      {isNarrowViewport && clipboard && !isTrashView && !isSharePoolActive && onPaste && (
        <div
          data-action-portal-banner="clipboard"
          {...stylex.props(styles.contextBanner, styles.clipboardBanner)}
        >
          <ClipboardBannerContent clipboard={clipboard} onPaste={onPaste} />
        </div>
      )}
    </div>
  );
}

