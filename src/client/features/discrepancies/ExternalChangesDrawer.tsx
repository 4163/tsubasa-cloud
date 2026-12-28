import React, { useRef, useMemo } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useVirtualizer } from '@tanstack/react-virtual';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';
import { IconAlertTriangle, IconCheck, IconChevronDown } from '../../primitives/Icons.js';
import { DrawerSheet, DrawerButton } from '../../primitives/DrawerPrimitives.js';
import { useExternalChanges } from './useExternalChanges.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { DiscrepancyDisplayRow, type ExternalChangesDisplayRow } from './DiscrepancySectionLists.js';

interface ExternalChangesDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onCloseStart?: () => void;
  accounts: Array<{
    id: string;
    displayName: string;
    email: string;
    quotaUsedBytes?: number;
    usableLimitBytes?: number;
    tsubasaUsedBytes?: number;
  }>;
  initialAccountId?: string;
  isMobileSidebarOpen?: boolean;
  onResolved: (summary?: { accountId: string; remainingCount: number; refreshFiles?: boolean }) => Promise<void>;
}

const VIRTUALIZE_THRESHOLD = 30;

const styles = stylex.create({
  accountSelectorBar: {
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
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  selectWrapper: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    flex: 1,
  },
  select: {
    appearance: 'none',
    WebkitAppearance: 'none',
    MozAppearance: 'none',
    width: '100%',
    height: layout.tableRowHeightCompact,
    lineHeight: '26px',
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space3,
    paddingRight: '28px',
    borderRadius: radius.compact,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: '500',
    outline: 'none',
    cursor: 'pointer',
    boxSizing: 'border-box',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    transitionProperty: 'background-color, border-color, opacity',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        borderColor: colors.accentGold,
      },
    },
    ':focus-visible': {
      borderColor: colors.focusRing,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    ':disabled': {
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      fontSize: '16px',
    },
  },
  selectChevron: {
    position: 'absolute',
    right: spacing.space4,
    top: '50%',
    transform: 'translateY(-50%)',
    pointerEvents: 'none',
    color: colors.dimText,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  rescanBtn: {
    height: {
      default: layout.tableRowHeightCompact,
      '@media (pointer: coarse)': 'auto',
    },
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.compact,
    fontSize: typography.fontSizeBody,
    flexShrink: 0,
  },
  contentScroll: {
    flex: 1,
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
  cardDesc: {
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    lineHeight: typography.lineHeightBody,
    margin: 0,
  },
  statusNoticeBanner: {
    position: 'relative',
    flexShrink: 0,
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.none,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.dangerSurface,
    color: colors.danger,
    fontSize: typography.fontSizeMeta,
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
  virtualListInner: {
    position: 'relative',
    width: '100%',
  },
  virtualRow: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
  },
  scanningNoticeText: {
    fontSize: typography.fontSizeBody,
    color: colors.dimText,
  },
  emptyNoticeTitle: {
    fontSize: typography.fontSizeSection,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
  },
  emptyNotice: {
    textAlign: 'center',
    padding: spacing.space10,
    color: colors.secondaryText,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: spacing.space2,
  },
  scanningNotice: {
    textAlign: 'center',
    padding: spacing.space10,
    color: colors.dimText,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: spacing.space2,
  },
});

export function ExternalChangesDrawer({
  isOpen,
  onClose,
  onCloseStart,
  accounts,
  initialAccountId,
  isMobileSidebarOpen = false,
  onResolved,
}: ExternalChangesDrawerProps) {
  const {
    selectedAccount,
    setSelectedAccount,
    report,
    isScanning,
    activeActionId,
    statusNotice,
    showIndividualFiles,
    setShowIndividualFiles,
    confirmingEject,
    setConfirmingEject,
    showRebalance,
    isLocked,
    exactDuplicates,
    acceptableItems,
    showPoolSummary,
    showIndividualAcceptable,
    acceptableBytes,
    poolSummaryParts,
    totalDiscrepancies,
    scanAccount,
    handleAccept,
    handleBulkResolve,
    handleMoveToRoot,
    handleRemoveMissing,
    handleAutoRebalance,
    handleResolveConflict,
    handleBatchResolveConflicts,
  } = useExternalChanges({
    isOpen,
    accounts,
    initialAccountId,
    onResolved,
  });

  const contentScrollRef = useRef<HTMLDivElement>(null);

  const displayRows = useMemo<ExternalChangesDisplayRow[]>(() => {
    const rows: ExternalChangesDisplayRow[] = [];

    if (report?.overCeiling && report.overCeiling.length > 0) {
      rows.push({
        type: 'overCeiling-header',
        key: 'overCeiling-header',
        count: report.overCeiling.length,
      });
      rows.push({ type: 'overCeiling-subbar', key: 'overCeiling-subbar' });
      for (const item of report.overCeiling) {
        rows.push({
          type: 'overCeiling-item',
          key: `overCeiling-${item.driveFileId}`,
          item,
        });
      }
    }

    if (report?.conflicts && report.conflicts.length > 0) {
      rows.push({
        type: 'conflicts-header',
        key: 'conflicts-header',
        count: report.conflicts.length,
      });
      rows.push({
        type: 'conflicts-subbar',
        key: 'conflicts-subbar',
        conflictCount: report.conflicts.length,
        exactDuplicateCount: exactDuplicates.length,
      });
      for (const item of report.conflicts) {
        rows.push({
          type: 'conflict-item',
          key: `conflict-${item.driveFileId}`,
          item,
        });
      }
    }

    if (report && showPoolSummary) {
      rows.push({
        type: 'pool-summary-header',
        key: 'pool-summary-header',
        count: acceptableItems.length,
      });
      rows.push({ type: 'pool-summary-card', key: 'pool-summary-card' });
    }

    if (showIndividualAcceptable && report?.unindexed && report.unindexed.length > 0) {
      rows.push({
        type: 'unindexed-header',
        key: 'unindexed-header',
        count: report.unindexed.length,
      });
      for (const item of report.unindexed) {
        rows.push({
          type: 'unindexed-item',
          key: `unindexed-${item.driveFileId}`,
          item,
        });
      }
    }

    if (showIndividualAcceptable && report?.modified && report.modified.length > 0) {
      rows.push({
        type: 'modified-header',
        key: 'modified-header',
        count: report.modified.length,
      });
      for (const item of report.modified) {
        rows.push({
          type: 'modified-item',
          key: `modified-${item.driveFileId}`,
          item,
        });
      }
    }

    if (report?.missingRemote && report.missingRemote.length > 0) {
      rows.push({
        type: 'missingRemote-header',
        key: 'missingRemote-header',
        count: report.missingRemote.length,
      });
      rows.push({ type: 'missingRemote-subbar', key: 'missingRemote-subbar' });
      for (const item of report.missingRemote) {
        rows.push({
          type: 'missingRemote-item',
          key: `missingRemote-${item.driveFileId}`,
          item,
        });
      }
    }

    if (showRebalance) {
      rows.push({ type: 'rebalance-banner', key: 'rebalance-banner' });
    }

    return rows;
  }, [report, exactDuplicates.length, showPoolSummary, acceptableItems.length, showIndividualAcceptable, showRebalance]);

  const shouldVirtualize = displayRows.length > VIRTUALIZE_THRESHOLD;

  const rowVirtualizer = useVirtualizer({
    count: shouldVirtualize ? displayRows.length : 0,
    getScrollElement: () => contentScrollRef.current,
    estimateSize: () => 96,
    getItemKey: (index) => displayRows[index]?.key ?? index,
    overscan: 6,
  });

  useScrollableKeyboardNav({
    scrollRef: contentScrollRef,
    enabled: isOpen,
    onScrollToEnd:
      shouldVirtualize && displayRows.length > 0
        ? () => rowVirtualizer.scrollToIndex(displayRows.length - 1, { align: 'end' })
        : undefined,
  });

  const renderRow = (row: ExternalChangesDisplayRow) => (
    <DiscrepancyDisplayRow
      row={row}
      report={report}
      isLocked={isLocked}
      activeActionId={activeActionId}
      exactDuplicates={exactDuplicates}
      acceptableItems={acceptableItems}
      acceptableBytes={acceptableBytes}
      poolSummaryParts={poolSummaryParts}
      confirmingEject={confirmingEject}
      setConfirmingEject={setConfirmingEject}
      showIndividualFiles={showIndividualFiles}
      setShowIndividualFiles={setShowIndividualFiles}
      onAccept={handleAccept}
      onBulkResolve={handleBulkResolve}
      onMoveToRoot={handleMoveToRoot}
      onRemoveMissing={handleRemoveMissing}
      onAutoRebalance={handleAutoRebalance}
      onResolveConflict={handleResolveConflict}
      onBatchResolveConflicts={handleBatchResolveConflicts}
    />
  );

  if (!isOpen) return null;

  return (
    <DrawerSheet
      isOpen={isOpen}
      isLocked={isLocked}
      onClose={onClose}
      onCloseStart={onCloseStart}
      ariaLabel="External modifications"
      title="External changes"
      icon={<IconAlertTriangle size={16} />}
      closeAriaLabel="Close drawer"
      hideMobileBackdrop={isMobileSidebarOpen}
    >
      <div {...stylex.props(styles.accountSelectorBar)}>
        <div {...stylex.props(styles.selectWrapper)}>
          <select
            aria-label="Select connected account"
            {...stylex.props(styles.select)}
            value={selectedAccount}
            onChange={(e) => setSelectedAccount(e.target.value)}
            disabled={accounts.length === 0 || isLocked}
          >
            {accounts.length === 0 ? (
              <option value="" disabled>
                No accounts with external changes
              </option>
            ) : (
              accounts.map((acc) => (
                <option
                  key={acc.id}
                  value={acc.id}
                >
                  {acc.displayName || acc.id} ({acc.email || acc.id})
                </option>
              ))
            )}
          </select>
          <div {...stylex.props(styles.selectChevron)}>
            <IconChevronDown size={11} strokeWidth={2.5} />
          </div>
        </div>
        <DrawerButton
          variant="secondary"
          style={styles.rescanBtn}
          onClick={() => void scanAccount(selectedAccount, true)}
          disabled={isScanning || isLocked || !selectedAccount}
        >
          {isScanning ? 'Scanning...' : 'Rescan'}
        </DrawerButton>
      </div>

      {statusNotice && (
        <div {...stylex.props(styles.statusNoticeBanner)}>
          {statusNotice}
        </div>
      )}

      <div ref={contentScrollRef} tabIndex={-1} {...stylex.props(styles.contentScroll)}>
        {shouldVirtualize ? (
          <div
            {...stylex.props(styles.virtualListInner)}
            style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = displayRows[virtualRow.index];
              if (!row) return null;

              return (
                <div
                  key={row.key}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  {...stylex.props(styles.virtualRow)}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {renderRow(row)}
                </div>
              );
            })}
          </div>
        ) : (
          displayRows.map((row) => (
            <React.Fragment key={row.key}>
              {renderRow(row)}
            </React.Fragment>
          ))
        )}

        {isScanning && !report && (
          <div {...stylex.props(styles.scanningNotice)}>
            <div {...stylex.props(styles.scanningNoticeText)}>
              Scanning Drive for external changes...
            </div>
          </div>
        )}

        {!isScanning && accounts.length === 0 && (
          <div {...stylex.props(styles.emptyNotice)}>
            <IconCheck size={28} color={colors.success} />
            <div {...stylex.props(styles.emptyNoticeTitle)}>
              All accounts in sync
            </div>
            <p {...stylex.props(styles.cardDesc)}>
              No external modifications or over-ceiling files detected across any connected drives.
            </p>
          </div>
        )}

        {report !== null && accounts.length > 0 && totalDiscrepancies === 0 && !showRebalance && (
          <div {...stylex.props(styles.emptyNotice)}>
            <IconCheck size={28} color={colors.success} />
            <div {...stylex.props(styles.emptyNoticeTitle)}>
              Account in sync
            </div>
            <p {...stylex.props(styles.cardDesc)}>
              No external modifications or over-ceiling files detected on {selectedAccount}.
            </p>
          </div>
        )}
      </div>
    </DrawerSheet>
  );
}
