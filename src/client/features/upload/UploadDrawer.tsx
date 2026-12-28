import React, { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useVirtualizer } from '@tanstack/react-virtual';
import { colors, spacing, radius, typography, motion } from '../../tokens.stylex.js';
import {
  IconCheck,
  IconClose,
  IconUpload,
  IconAlertTriangle,
  IconFolder,
  IconFolderFilled,
  IconPause,
  IconPlay,
  IconRotateCcw,
} from '../../primitives/Icons.js';
import { formatBytes, formatSignedBytes } from '../../utils/format.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { DrawerSectionHeader, DrawerButton, DrawerSheet } from '../../primitives/DrawerPrimitives.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import type { UploadDisplayRow } from '../../utils/uploadQueueModel.js';
import { useUploadDrawerDrop } from './useUploadDrawerDrop.js';
import { UploadDropTray } from './UploadDropTray.js';
import {
  UploadFileCard,
  UploadFolderCard,
  UploadTransferFileCard,
} from './UploadDrawerCards.js';
import type {
  CommittedEmptyFolderTask,
  CommittedUploadItem,
  UploadSessionController,
} from './useUploadSession.js';

export interface UploadDrawerProps {
  session: UploadSessionController;
  activePoolId: number;
  busyTransferAccountIds?: ReadonlySet<string>;
}

const VIRTUALIZE_THRESHOLD = 30;
const EMPTY_FOLDERS: string[] = [];

type TransferDisplayRow =
  | { kind: 'section_header'; key: string; title: string; count: number }
  | { kind: 'file'; key: string; item: CommittedUploadItem }
  | { kind: 'empty_folder'; key: string; task: CommittedEmptyFolderTask };

const styles = stylex.create({
  listViewport: {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
  },
  summaryBar: {
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-right, 0px))',
      },
    },
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    flexShrink: 0,
  },
  summaryMainRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
      rowGap: spacing.space1,
    },
  },
  destinationGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    flex: 1,
  },
  destinationLabel: {
    fontSize: typography.fontSizeMeta,
    color: colors.dimText,
    fontWeight: '500',
    flexShrink: 0,
  },
  destinationPath: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.primaryText,
    maxWidth: {
      default: '220px',
      '@media (max-width: 768px)': '100%',
    },
    minWidth: 0,
  },
  destinationIcon: {
    flexShrink: 0,
  },
  destinationPathText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  stagedStats: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontWeight: '500',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  progressBarContainer: {
    width: '100%',
    height: '3px',
    borderRadius: radius.pill,
    backgroundColor: colors.progressTrack,
    overflow: 'hidden',
  },
  progressBarFill: {
    width: '100%',
    height: '100%',
    backgroundColor: colors.brandAccent,
    borderRadius: radius.pill,
    transformOrigin: 'left center',
    transition: motion.transitionNormal,
  },
  progressBarComplete: {
    backgroundColor: colors.success,
  },
  progressBarPaused: {
    backgroundColor: colors.warning,
  },
  queueContextBanner: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.brandAccentSurface,
    color: colors.primaryText,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    flexShrink: 0,
  },
  fileList: {
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    scrollPaddingTop: spacing.space2,
    scrollPaddingBottom: spacing.space2,
    paddingTop: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 0,
    outline: 'none',
  },
  fileListDropActive: {
    outlineWidth: '2px',
    outlineStyle: 'dashed',
    outlineColor: colors.accentGold,
    outlineOffset: '-2px',
  },
  fileCard: {
    position: 'relative',
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.none,
    borderWidth: '0px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: 'transparent',
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
      },
    },
  },
  fileCardHeader: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.space3,
  },
  fileInfoGroup: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: spacing.space4,
    minWidth: 0,
    flex: 1,
  },
  fileName: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  badge: {
    height: '20px',
    display: 'inline-flex',
    alignItems: 'center',
    fontSize: typography.fontSizeBadge,
    fontFamily: typography.fontFamilyBody,
    fontWeight: typography.fontWeightBadge,
    paddingTop: 0,
    paddingBottom: 0,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.selectionBg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.primaryText,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  badgeMuted: {
    backgroundColor: colors.surfaceAlt,
    borderColor: colors.borderSubtle,
    color: colors.secondaryText,
  },
  badgeSuccess: {
    backgroundColor: colors.successSurface,
    borderColor: colors.borderSubtle,
    color: colors.success,
    gap: '3px',
  },
  badgeError: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  footer: {
    paddingTop: spacing.space3,
    paddingBottom: {
      default: spacing.space3,
      '@media (max-width: 768px)': {
        default: spacing.space3,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-bottom, 0px))',
      },
    },
    paddingLeft: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-right, 0px))',
      },
    },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.space2,
    flexWrap: 'wrap',
    flexShrink: 0,
  },
  secondaryBtn: {
    height: '32px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.compact,
    backgroundColor: colors.surface,
    color: colors.secondaryText,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: '500',
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
        borderColor: colors.primaryText,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.5,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  primaryBtn: {
    height: '32px',
    paddingLeft: spacing.space5,
    paddingRight: spacing.space5,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccent,
    color: colors.brandAccentText,
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentHover,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.5,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  planErrorBanner: {
    position: 'relative',
    marginTop: 0,
    marginBottom: 0,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.none,
    borderWidth: '0px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.dangerSurface,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    flexWrap: 'wrap',
    '::after': {
      content: '""',
      position: 'absolute',
      top: '1px',
      bottom: '1px',
      right: {
        default: spacing.space2,
        '@media (max-width: 768px)': 'auto',
      },
      left: {
        default: 'auto',
        '@media (max-width: 768px)': 0,
      },
      width: '3px',
      backgroundColor: colors.danger,
      pointerEvents: 'none',
      display: 'block',
    },
  },
  planErrorNotice: {
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.danger,
  },
  conflictBanner: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    flexShrink: 0,
  },
  conflictBannerTop: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.warning,
  },
  actionsRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexWrap: 'wrap',
  },
  poolFolderIcon: {
    display: 'inline-flex',
    color: colors.poolGold,
    flexShrink: 0,
    marginTop: '2px',
  },
  fileTitleCol: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    flex: 1,
    gap: spacing.space1,
  },
  fileVirtualPath: {
    fontSize: typography.fontSizeMeta,
    color: colors.dimText,
    fontFamily: typography.fontFamilyMono,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  folderErrorText: {
    fontSize: typography.fontSizeMeta,
    color: colors.danger,
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
  },
  virtualListInner: {
    position: 'relative',
    width: '100%',
    flexShrink: 0,
  },
  virtualRow: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
  },
  dangerBtn: {
    height: '32px',
    paddingLeft: spacing.space5,
    paddingRight: spacing.space5,
    borderRadius: radius.compact,
    backgroundColor: colors.dangerSurface,
    color: colors.dangerTextOnSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.danger,
        color: colors.dangerText,
        borderColor: colors.danger,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
});

export function UploadDrawer({
  session,
  activePoolId,
  busyTransferAccountIds,
}: UploadDrawerProps) {
  const drop = useUploadDrawerDrop(session);
  const { cancelPending } = drop;
  const lastScrolledDrop = useRef(0);
  const requestCloseRef = useRef<((afterClose?: () => void) => void) | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const tap = useTapActivation(activePoolId);

  const {
    draft,
    isDrawerOpen: isOpen,
    activity,
    draftQueue,
    runner,
    knownAccountsById,
    commitDraft,
    discardDraft,
    closeDrawer,
    dismissSession,
  } = session;

  const isStaging = draft !== null;
  const stagedEmptyFolders = draft?.stagedEmptyFolders ?? EMPTY_FOLDERS;

  const {
    accounts,
    normalizedItems,
    previewByPath,
    accountById,
    conflictsByPath,
    contentMatchByKey,
    conflictActions,
    isPlanning,
    planError,
    retryPlan,
    selectedAccounts,
    expandedFolders,
    conflictItems,
    skippedCount,
    actionableBytes,
    totalBytes,
    replacedBytes,
    netDeltaBytes,
    canHoldFile,
    displayRows: stagingRows,
    folderSummaryByKey,
    batchConflictSelection,
    hasEditableConflicts,
    batchCanFitReplace,
    batchCanFitKeepBoth,
    startUploadDisabled,
    startUploadTitle,
    handleSelectAccount,
    handleSelectConflictAction,
    handleApplyBatchConflictAction,
    handleToggleFolderExpand,
    handleApplyFolderConflictAction,
  } = draftQueue;

  const {
    items: committedItems,
    emptyFolders: committedEmptyFolders,
    fileProgress,
    isCreatingEmptyFolders,
    pauseItem,
    resumeItem,
    cancelItem,
    retryItem,
    dismissItem,
    pauseAll,
    resumeAll,
    cancelAll,
    retryFailed,
    retryCancelled,
  } = runner;

  const hasCommittedQueue = committedItems.length > 0 || committedEmptyFolders.length > 0;

  const transferStats = useMemo(() => {
    let activeCount = 0;
    const pausedCount = activity?.pausedCount ?? 0;
    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let loadedBytes = 0;
    let totalTransferBytes = 0;
    const poolIds = new Set<number>();

    for (const item of committedItems) {
      poolIds.add(item.poolId);
      totalTransferBytes += item.file.size;
      const p = fileProgress[item.key];
      const st = p?.status ?? 'queued';
      if (st === 'complete') {
        completedCount += 1;
        loadedBytes += item.file.size;
      } else if (st === 'queued' || st === 'uploading' || st === 'pausing') {
        activeCount += 1;
        if (st === 'uploading' || st === 'pausing') {
          loadedBytes += p?.loaded ?? 0;
        }
      } else if (st === 'paused') {
        loadedBytes += p?.loaded ?? 0;
      } else if (st === 'error') {
        failedCount += 1;
      } else if (st === 'cancelled') {
        cancelledCount += 1;
      }
    }

    let failedEmptyFolders = 0;
    let cancelledEmptyFolders = 0;
    let pendingEmptyFolders = 0;
    for (const f of committedEmptyFolders) {
      poolIds.add(f.poolId);
      if (f.status === 'error') failedEmptyFolders += 1;
      else if (f.status === 'cancelled') cancelledEmptyFolders += 1;
      else if (f.status === 'queued' || f.status === 'creating') pendingEmptyFolders += 1;
    }

    const totalCount =
      committedItems.length > 0 ? committedItems.length : committedEmptyFolders.length;
    const isAllComplete =
      hasCommittedQueue &&
      activeCount === 0 &&
      pausedCount === 0 &&
      failedCount === 0 &&
      cancelledCount === 0 &&
      !isCreatingEmptyFolders &&
      pendingEmptyFolders === 0 &&
      failedEmptyFolders === 0 &&
      cancelledEmptyFolders === 0;
    const percent = isAllComplete
      ? 100
      : totalTransferBytes > 0
        ? Math.min(100, Math.round((loadedBytes / totalTransferBytes) * 100))
        : totalCount > 0
          ? Math.min(100, Math.round((completedCount / totalCount) * 100))
          : 0;

    return {
      activeCount: activeCount + (isCreatingEmptyFolders ? pendingEmptyFolders : 0),
      pausedCount,
      completedCount,
      failedCount,
      cancelledCount,
      failedEmptyFolders,
      cancelledEmptyFolders,
      totalCount,
      loadedBytes: Math.min(totalTransferBytes, loadedBytes),
      totalTransferBytes,
      percent,
      isAllComplete,
      hasMultiplePools: poolIds.size > 1,
    };
  }, [activity?.pausedCount, committedItems, committedEmptyFolders, fileProgress, hasCommittedQueue, isCreatingEmptyFolders]);

  const transferRows = useMemo<TransferDisplayRow[]>(() => {
    const rows: TransferDisplayRow[] = [];
    if (committedEmptyFolders.length > 0) {
      rows.push({
        kind: 'section_header',
        key: 'tx-section::folders',
        title: 'Empty folders',
        count: committedEmptyFolders.length,
      });
      for (const task of committedEmptyFolders) {
        rows.push({ kind: 'empty_folder', key: task.key, task });
      }
    }
    if (committedItems.length > 0) {
      rows.push({
        kind: 'section_header',
        key: 'tx-section::files',
        title: 'Transfers',
        count: committedItems.length,
      });
      for (const item of committedItems) {
        rows.push({ kind: 'file', key: item.key, item });
      }
    }
    return rows;
  }, [committedEmptyFolders, committedItems]);

  const activeRowCount = isStaging ? stagingRows.length : transferRows.length;
  const shouldVirtualize = activeRowCount > VIRTUALIZE_THRESHOLD;

  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? activeRowCount : 0,
    getScrollElement: () => fileListRef.current,
    estimateSize: () => 96,
    getItemKey: (index) =>
      isStaging
        ? (stagingRows[index]?.key ?? index)
        : (transferRows[index]?.key ?? index),
    overscan: 6,
  });

  useLayoutEffect(() => {
    const target = drop.scrollTarget;
    if (!target || lastScrolledDrop.current === target.sequence || !isStaging) return;
    const index = stagingRows.findIndex((row) => {
      if (row.kind === 'loose_file' || row.kind === 'folder_child_file') return row.item.virtualPath === target.path;
      if (row.kind === 'empty_folder') return row.folderPath === target.path;
      if (row.kind === 'folder_group') return row.group.items.some((item) => item.virtualPath === target.path);
      return false;
    });
    if (index < 0) return;
    lastScrolledDrop.current = target.sequence;
    if (shouldVirtualize) rowVirtualizer.scrollToIndex(index, { align: 'start' });
    else fileListRef.current?.querySelectorAll<HTMLElement>('[data-upload-row]')[index]?.scrollIntoView({ block: 'nearest' });
  }, [drop.scrollTarget, isStaging, stagingRows, shouldVirtualize, rowVirtualizer]);

  useScrollableKeyboardNav({
    scrollRef: fileListRef,
    enabled: isOpen,
    onScrollToEnd:
      shouldVirtualize && activeRowCount > 0
        ? () => rowVirtualizer.scrollToIndex(activeRowCount - 1, { align: 'end' })
        : undefined,
  });

  const handleHideDrawer = useCallback(() => {
    if (requestCloseRef.current) {
      requestCloseRef.current();
    } else {
      closeDrawer();
    }
  }, [closeDrawer]);

  const handleDismissAndClose = useCallback(() => {
    if (requestCloseRef.current) {
      requestCloseRef.current(() => dismissSession());
    } else {
      dismissSession();
    }
  }, [dismissSession]);

  const handleDiscardDraft = useCallback(() => {
    cancelPending();
    if (!hasCommittedQueue) {
      if (requestCloseRef.current) {
        requestCloseRef.current(() => discardDraft());
      } else {
        discardDraft();
      }
      return;
    }
    discardDraft();
  }, [hasCommittedQueue, discardDraft, cancelPending]);

  const renderStagingRow = (row: UploadDisplayRow) => {
    if (row.kind === 'section_header') {
      return <DrawerSectionHeader title={row.title} count={row.count} />;
    }

    if (row.kind === 'folder_group') {
      const summary = folderSummaryByKey.get(row.group.key);
      if (!summary) return null;
      const singleTargetAcc = summary.singleTargetAccId
        ? accountById.get(summary.singleTargetAccId)
        : undefined;
      return (
        <UploadFolderCard
          group={row.group}
          summary={summary}
          singleTargetAcc={singleTargetAcc}
          isExpanded={Boolean(expandedFolders[row.group.key])}
          isUploading={false}
          isPlanning={isPlanning}
          onToggleExpand={handleToggleFolderExpand}
          onApplyFolderConflictAction={handleApplyFolderConflictAction}
        />
      );
    }

    if (row.kind === 'empty_folder') {
      return (
        <div {...stylex.props(styles.fileCard)}>
          <div {...stylex.props(styles.fileCardHeader)}>
            <div {...stylex.props(styles.fileInfoGroup)}>
              <span {...stylex.props(styles.poolFolderIcon)}>
                <IconFolderFilled size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {row.name}
                </span>
                <span {...stylex.props(styles.fileVirtualPath)} onMouseEnter={syncOverflowTitle}>
                  {row.folderPath}
                </span>
              </div>
            </div>
            <span {...stylex.props(styles.badge, styles.badgeMuted)}>Empty folder</span>
          </div>
        </div>
      );
    }

    const item = row.item;
    const preview = previewByPath.get(item.virtualPath);
    const existingFile = conflictsByPath[item.virtualPath];
    const existingAcc = existingFile ? accountById.get(existingFile.accountId) : undefined;
    const selectedAccountId = selectedAccounts[item.key];
    const chosenAccountId = selectedAccountId || preview?.targetAccountId || '';
    const chosenAcc = chosenAccountId ? accountById.get(chosenAccountId) : undefined;

    return (
      <UploadFileCard
        item={item}
        preview={preview}
        existingFile={existingFile}
        existingAcc={existingAcc}
        contentMatch={contentMatchByKey[item.key]}
        canHoldUpload={canHoldFile(item.file.size)}
        canHoldReplace={
          existingFile && existingFile.id !== '__in_flight__'
            ? canHoldFile(item.file.size, existingFile)
            : canHoldFile(item.file.size)
        }
        conflictAction={conflictActions[item.key]}
        selectedAccountId={selectedAccountId}
        chosenAcc={chosenAcc}
        accounts={accounts}
        busyTransferAccountIds={busyTransferAccountIds}
        isUploading={false}
        isPlanning={isPlanning}
        planError={planError}
        onSelectAccount={handleSelectAccount}
        onSelectConflictAction={handleSelectConflictAction}
      />
    );
  };

  const renderTransferRow = (row: TransferDisplayRow) => {
    if (row.kind === 'section_header') {
      return <DrawerSectionHeader title={row.title} count={row.count} />;
    }

    if (row.kind === 'empty_folder') {
      const { task } = row;
      const name = task.folderPath.split('/').filter(Boolean).pop() || task.folderPath;
      const pathLine =
        task.poolId !== activePoolId
          ? `${task.poolName} · ${task.folderPath}`
          : task.folderPath;
      return (
        <div {...stylex.props(styles.fileCard)}>
          <div {...stylex.props(styles.fileCardHeader)}>
            <div {...stylex.props(styles.fileInfoGroup)}>
              <span {...stylex.props(styles.poolFolderIcon)}>
                <IconFolderFilled size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {name}
                </span>
                <span {...stylex.props(styles.fileVirtualPath)} onMouseEnter={syncOverflowTitle}>
                  {pathLine}
                </span>
              </div>
            </div>
            {task.status === 'complete' ? (
              <span {...stylex.props(styles.badge, styles.badgeSuccess)}>
                <IconCheck size={12} /> Complete
              </span>
            ) : task.status === 'error' ? (
              <span {...stylex.props(styles.badge, styles.badgeError)}>Failed</span>
            ) : task.status === 'cancelled' ? (
              <span {...stylex.props(styles.badge, styles.badgeMuted)}>Cancelled</span>
            ) : (
              <span {...stylex.props(styles.badge, styles.badgeMuted)}>Creating...</span>
            )}
          </div>
          {task.status === 'error' && task.error && (
            <div {...stylex.props(styles.folderErrorText)}>
              <IconAlertTriangle size={12} />
              {task.error}
            </div>
          )}
        </div>
      );
    }

    const { item } = row;
    const targetAcc = item.targetAccountId
      ? knownAccountsById.get(item.targetAccountId)
      : undefined;

    return (
      <UploadTransferFileCard
        item={item}
        progress={fileProgress[item.key]}
        targetAcc={targetAcc}
        activePoolId={activePoolId}
        onPause={pauseItem}
        onResume={resumeItem}
        onCancel={cancelItem}
        onRetry={retryItem}
        onDismiss={dismissItem}
      />
    );
  };

  const firstCommitted = committedItems[0] ?? committedEmptyFolders[0];
  const destinationDisplay = isStaging
    ? (() => {
        const pathLabel = draft.targetPath === '/' ? 'Root (/)' : draft.targetPath;
        return draft.poolId !== activePoolId ? `${draft.poolName} · ${pathLabel}` : pathLabel;
      })()
    : transferStats.hasMultiplePools
      ? 'Multiple pools'
      : firstCommitted
        ? (() => {
            const pathLabel = firstCommitted.targetPath === '/' ? 'Root (/)' : firstCommitted.targetPath;
            return firstCommitted.poolId !== activePoolId
              ? `${firstCommitted.poolName} · ${pathLabel}`
              : pathLabel;
          })()
        : 'Root (/)';

  const totalFailedRetryable = transferStats.failedCount + transferStats.failedEmptyFolders;
  const totalCancelledRetryable = transferStats.cancelledCount + transferStats.cancelledEmptyFolders;
  const cancelBulkLabel = transferStats.totalCount === 1 ? 'Cancel upload' : 'Cancel all';
  const resumeBulkLabel = transferStats.totalCount === 1 ? 'Resume upload' : 'Resume all';

  return (
    <DrawerSheet
      isOpen={isOpen}
      isLocked={false}
      onClose={closeDrawer}
      onCloseStart={drop.cancelPending}
      {...drop.dragProps}
      ariaLabel="Upload files"
      title={isStaging ? 'Upload & allocation' : 'Upload queue'}
      icon={<IconUpload size={16} strokeWidth={2.25} />}
      closeAriaLabel="Close upload drawer"
      requestCloseRef={requestCloseRef}
    >
      <div {...stylex.props(styles.summaryBar)}>
        <div {...stylex.props(styles.summaryMainRow)}>
          <div {...stylex.props(styles.destinationGroup)}>
            <span {...stylex.props(styles.destinationLabel)}>Destination:</span>
            <span {...stylex.props(styles.destinationPath)}>
              <IconFolder size={12} {...stylex.props(styles.destinationIcon)} />
              <span {...stylex.props(styles.destinationPathText)} onMouseEnter={syncOverflowTitle}>
                {destinationDisplay}
              </span>
            </span>
          </div>

          {isStaging ? (
            <span {...stylex.props(styles.stagedStats)}>
              {normalizedItems.length} {normalizedItems.length === 1 ? 'file' : 'files'}
              {skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}
              {stagedEmptyFolders.length > 0
                ? ` + ${stagedEmptyFolders.length} folder${stagedEmptyFolders.length === 1 ? '' : 's'}`
                : ''}{' '}
              · {formatBytes(skippedCount > 0 ? actionableBytes : totalBytes)}
              {replacedBytes > 0 ? ` (${formatSignedBytes(netDeltaBytes)} net)` : ''}
            </span>
          ) : (
            <span {...stylex.props(styles.stagedStats)}>
              {`${transferStats.completedCount}/${transferStats.totalCount}`}
              {transferStats.totalTransferBytes > 0
                ? ` · ${formatBytes(transferStats.loadedBytes)} / ${formatBytes(transferStats.totalTransferBytes)}`
                : ''}
            </span>
          )}
        </div>

        {!isStaging && hasCommittedQueue && (
          <div {...stylex.props(styles.progressBarContainer)}>
            <div
              {...stylex.props(
                styles.progressBarFill,
                transferStats.isAllComplete && styles.progressBarComplete,
                !transferStats.isAllComplete &&
                  transferStats.activeCount === 0 &&
                  transferStats.pausedCount > 0 &&
                  styles.progressBarPaused
              )}
              style={{
                transform: `scaleX(${Math.min(100, Math.max(0, transferStats.percent)) / 100})`,
              }}
            />
          </div>
        )}
      </div>

      {isStaging && hasCommittedQueue && (
        <div role="status" {...stylex.props(styles.queueContextBanner)}>
          <span>
            {activity?.status === 'uploading'
              ? `${activity.completedCount}/${activity.totalCount} uploading in background. New files will join the queue.`
              : activity?.status === 'paused'
                ? `${activity.pausedCount} upload${activity.pausedCount === 1 ? '' : 's'} paused. New files will join the queue.`
                : 'Existing transfers stay intact. New files will join the queue.'}
          </span>
        </div>
      )}

      {isStaging && hasEditableConflicts && (
        <div {...stylex.props(styles.conflictBanner)}>
          <div {...stylex.props(styles.conflictBannerTop)}>
            <IconAlertTriangle size={14} />
            <span>
              {conflictItems.length} {conflictItems.length === 1 ? 'file already exists' : 'files already exist'}
            </span>
          </div>
          <div
            {...stylex.props(styles.actionsRow)}
            role="group"
            aria-label="Apply conflict action to all conflicting files"
          >
            {(
              [
                { value: 'skip', label: 'Skip all' },
                { value: 'replace', label: 'Replace all' },
                { value: 'keep_both', label: 'Keep both' },
              ] as const
            ).map((opt) => {
              const active = batchConflictSelection === opt.value;
              const lacksCapacity =
                opt.value === 'replace'
                  ? !batchCanFitReplace
                  : opt.value === 'keep_both'
                    ? !batchCanFitKeepBoth
                    : false;
              return (
                <DrawerButton
                  key={opt.value}
                  variant={active ? 'primary' : 'secondary'}
                  pressInOnly
                  disabled={lacksCapacity}
                  aria-pressed={active}
                  title={lacksCapacity ? 'Insufficient headroom or 24h quota' : undefined}
                  onClick={() => handleApplyBatchConflictAction(opt.value)}
                >
                  {opt.label}
                </DrawerButton>
              );
            })}
          </div>
        </div>
      )}

      <div {...stylex.props(styles.listViewport)}>
      <div
        ref={fileListRef}
        tabIndex={-1}
        {...stylex.props(styles.fileList, drop.hoverCount !== undefined && styles.fileListDropActive)}
      >
        {isStaging && planError && (
          <div {...stylex.props(styles.planErrorBanner)}>
            <span {...stylex.props(styles.planErrorNotice)}>{planError}</span>
            {!isPlanning && (
              <DrawerButton variant="secondary" onClick={retryPlan}>
                Retry allocation
              </DrawerButton>
            )}
          </div>
        )}

        {shouldVirtualize ? (
          <div
            {...stylex.props(styles.virtualListInner)}
            style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              if (isStaging) {
                const row = stagingRows[virtualRow.index];
                if (!row) return null;
                return (
                  <div
                    key={row.key}
                    data-index={virtualRow.index}
                    ref={rowVirtualizer.measureElement}
                    {...stylex.props(styles.virtualRow)}
                    style={{ transform: `translateY(${virtualRow.start}px)` }}
                  >
                    {renderStagingRow(row)}
                  </div>
                );
              }
              const row = transferRows[virtualRow.index];
              if (!row) return null;
              return (
                <div
                  key={row.key}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  {...stylex.props(styles.virtualRow)}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {renderTransferRow(row)}
                </div>
              );
            })}
          </div>
        ) : isStaging ? (
          stagingRows.map((row) => (
            <div key={row.key} data-upload-row="true">{renderStagingRow(row)}</div>
          ))
        ) : (
          transferRows.map((row) => (
            <React.Fragment key={row.key}>{renderTransferRow(row)}</React.Fragment>
          ))
        )}
      {(drop.hoverCount !== undefined || drop.isExtracting) && (
        <UploadDropTray
          count={drop.hoverCount === undefined ? drop.readingCount : drop.hoverCount}
          isExtracting={drop.isExtracting}
        />
      )}
      </div>
      {drop.error ? (
        <div role="alert" {...stylex.props(styles.planErrorBanner)}>
          <span {...stylex.props(styles.planErrorNotice)}>{drop.error}</span>
        </div>
      ) : drop.notice && (
        <div role="status" {...stylex.props(styles.queueContextBanner)}>
          {drop.notice}
        </div>
      )}
      </div>

      <div {...stylex.props(styles.footer)}>
        {isStaging ? (
          <>
            <button
              type="button"
              {...stylex.props(styles.secondaryBtn)}
              {...tap(handleDiscardDraft)}
            >
              {hasCommittedQueue ? 'Discard' : 'Cancel'}
            </button>

            <button
              type="button"
              {...stylex.props(styles.primaryBtn)}
              {...tap(() => {
                if (drop.isBusy()) return;
                drop.cancelPending();
                commitDraft();
              })}
              disabled={startUploadDisabled || isPlanning || drop.isExtracting}
              title={drop.isExtracting ? undefined : startUploadTitle}
            >
              <IconUpload size={16} strokeWidth={2.5} />
              {hasCommittedQueue ? 'Add to queue' : 'Start upload'}
            </button>
          </>
        ) : transferStats.activeCount > 0 ? (
          <>
            <button
              type="button"
              {...stylex.props(styles.secondaryBtn)}
              {...tap(handleHideDrawer)}
            >
              Close
            </button>
            <button
              type="button"
              {...stylex.props(styles.secondaryBtn)}
              {...tap(pauseAll)}
            >
              <IconPause size={14} />
              Pause all
            </button>
            <button
              type="button"
              {...stylex.props(styles.dangerBtn)}
              {...tap(cancelAll)}
            >
              <IconClose size={14} />
              {cancelBulkLabel}
            </button>
          </>
        ) : transferStats.pausedCount > 0 ? (
          <>
            <button
              type="button"
              {...stylex.props(styles.secondaryBtn)}
              {...tap(handleHideDrawer)}
            >
              Close
            </button>
            <button
              type="button"
              {...stylex.props(styles.primaryBtn)}
              {...tap(resumeAll)}
            >
              <IconPlay size={14} />
              {resumeBulkLabel}
            </button>
            <button
              type="button"
              {...stylex.props(styles.dangerBtn)}
              {...tap(cancelAll)}
            >
              <IconClose size={14} />
              {cancelBulkLabel}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              {...stylex.props(styles.secondaryBtn)}
              {...tap(handleDismissAndClose)}
            >
              {transferStats.isAllComplete ? 'Close' : 'Dismiss'}
            </button>

            {totalFailedRetryable > 0 && (
              <button
                type="button"
                {...stylex.props(styles.primaryBtn)}
                {...tap(retryFailed)}
              >
                <IconRotateCcw size={14} />
                {`Retry failed (${totalFailedRetryable})`}
              </button>
            )}

            {totalFailedRetryable === 0 && totalCancelledRetryable > 0 && (
              <button
                type="button"
                {...stylex.props(styles.primaryBtn)}
                {...tap(retryCancelled)}
              >
                <IconRotateCcw size={14} />
                {`Retry cancelled (${totalCancelledRetryable})`}
              </button>
            )}
          </>
        )}
      </div>
    </DrawerSheet>
  );
}
