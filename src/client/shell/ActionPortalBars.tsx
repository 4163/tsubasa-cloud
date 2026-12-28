import { useEffect } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, typography, motion } from '../tokens.stylex.js';
import {
  IconTrash,
  IconRotateCcw,
  IconEdit,
  IconFolderOpen,
  IconCopy,
  IconScissors,
  IconClipboard,
  IconShare,
  IconLink,
  IconCheck,
  IconDownload,
} from '../primitives/Icons.js';
import { formatBytes } from '../utils/format.js';
import { useCopiedFeedback } from '../hooks/useCopiedFeedback.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
import { syncOverflowTitle } from '../utils/workspaceHelpers.js';
import type {
  ActionPortalClipboard,
  SelectedAccountGroup,
  SelectedShareBatch,
} from '../types.js';

const ACTIVE_SHARE_COPY_KEY = '__active__';

export const actionButtonStyles = stylex.create({
  focusRing: {
    outline: 'none',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  primaryBtn: {
    height: '32px',
    paddingLeft: spacing.space5,
    paddingRight: spacing.space5,
    borderRadius: radius.button,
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
    whiteSpace: 'nowrap',
    flexShrink: 0,
    transitionProperty: 'background-color, transform',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentHover,
      },
    },
    ':active': {
      transform: 'scale(0.98)',
    },
    '@media (pointer: coarse)': {
      height: 'auto',
      minHeight: '44px',
    },
  },
  secondaryBtn: {
    height: '32px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.button,
    backgroundColor: 'transparent',
    color: colors.primaryText,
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
    whiteSpace: 'nowrap',
    flexShrink: 0,
    transitionProperty: 'background-color, border-color, color, opacity',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
        color: colors.brandAccent,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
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
  btnIcon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  iconOnlyBtn: {
    width: '32px',
    paddingLeft: spacing.space0,
    paddingRight: spacing.space0,
    justifyContent: 'center',
    '@media (pointer: coarse)': {
      width: '44px',
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  compactHiddenLabel: {
    display: 'none',
  },
});

const styles = stylex.create({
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
  selectionBadgeSize: {
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
    fontSize: typography.fontSizeMeta,
  },
  selectionBadgeBtnSize: {
    color: colors.accentGoldText,
    fontVariantNumeric: 'tabular-nums',
    fontSize: typography.fontSizeMeta,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  badgeTruncateText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: '3.5ch',
    flexShrink: 1,
  },
  badgeStaticText: {
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  badgeStaticWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  badgeNoShrink: {
    flexShrink: 0,
  },
  shareBatchBtn: {
    flexShrink: 1,
    overflow: 'hidden',
    maxWidth: '100%',
  },
  shareBatchTextWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    minWidth: 0,
    flexShrink: 1,
    overflow: 'hidden',
  },
  selectionBadgeBtn: {
    height: '32px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    fontSize: typography.fontSizeBody,
    fontFamily: typography.fontFamilyBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.accentGoldText,
    backgroundColor: colors.accentGold,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.button,
    borderWidth: '0px',
    userSelect: 'none',
    boxSizing: 'border-box',
    whiteSpace: 'nowrap',
    flexShrink: 1,
    maxWidth: '100%',
    overflow: 'hidden',
    cursor: 'pointer',
    transitionProperty: 'background-color, transform',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.accentGoldHover,
      },
    },
    ':active': {
      transform: 'scale(0.98)',
    },
    ':focus-visible': {
      outlineColor: colors.accentGoldText,
    },
    ':disabled': {
      opacity: 0.5,
      cursor: 'not-allowed',
      backgroundColor: colors.accentGold,
      transform: 'none',
    },
    '@media (pointer: coarse)': {
      height: 'auto',
      minHeight: '44px',
    },
  },
  selectionBadge: {
    height: '32px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.button,
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.primaryText,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    userSelect: 'none',
    boxSizing: 'border-box',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    maxWidth: '100%',
    '@media (pointer: coarse)': {
      height: 'auto',
      minHeight: '44px',
    },
  },
  deleteSelectedBtn: {
    color: colors.dangerTextOnSurface,
    borderColor: colors.border,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerSurface,
        borderColor: colors.danger,
        color: colors.dangerTextOnSurface,
      },
    },
  },
  clearBtn: {
    height: '32px',
    backgroundColor: 'transparent',
    borderWidth: '0px',
    color: colors.secondaryText,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    fontSize: typography.fontSizeBody,
    fontFamily: typography.fontFamilyBody,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.button,
    transitionProperty: 'background-color, color',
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
      height: 'auto',
      minHeight: '44px',
    },
    '@media (min-width: 600px)': {
      gridColumn: '3',
      justifySelf: 'end',
      alignSelf: 'center',
    },
  },
  clipboardBannerLabel: {
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  clusterDivider: {
    width: '1px',
    height: '20px',
    backgroundColor: colors.borderSubtle,
    marginLeft: spacing.space2,
    marginRight: spacing.space2,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
});

interface ShareCopyButtonProps {
  defaultLabel: string;
  copiedLabel: string;
  title: string;
  onCopy: () => Promise<boolean> | void;
  linksCount: number;
  compact: boolean;
  resetTrigger: string;
  onCopyStateChange?: () => void;
  batchInfo?: { batchFolderName: string; linksCount: number; showBatchName: boolean };
}

function ShareCopyButton({
  defaultLabel,
  copiedLabel,
  title,
  onCopy,
  linksCount,
  compact,
  resetTrigger,
  onCopyStateChange,
  batchInfo,
}: ShareCopyButtonProps) {
  const { isCopied: checkCopied, markCopied, clearCopied } = useCopiedFeedback({
    onChange: onCopyStateChange,
  });
  const isCopied = checkCopied();

  useEffect(() => {
    clearCopied();
  }, [resetTrigger, clearCopied]);

  const isTruncatedBatch = Boolean(batchInfo?.showBatchName);
  const isIconOnly = !isTruncatedBatch && compact && linksCount <= 1;

  return (
    <button
      type="button"
      data-badge-btn={isTruncatedBatch ? 'true' : undefined}
      data-compact-btn={isTruncatedBatch || linksCount > 1 ? undefined : 'secondary'}
      {...stylex.props(
        actionButtonStyles.secondaryBtn,
        actionButtonStyles.focusRing,
        isTruncatedBatch && styles.shareBatchBtn,
        isIconOnly && actionButtonStyles.iconOnlyBtn
      )}
      onClick={async () => {
        try {
          const result = await onCopy();
          if (result !== false) {
            markCopied();
          }
        } catch {
        }
      }}
      title={!isTruncatedBatch && compact ? (isCopied ? copiedLabel : defaultLabel) : undefined}
      aria-label={title}
    >
      {isCopied ? (
        <IconCheck {...stylex.props(actionButtonStyles.btnIcon)} />
      ) : (
        <IconLink {...stylex.props(actionButtonStyles.btnIcon)} />
      )}
      {isTruncatedBatch && batchInfo ? (
        <span {...stylex.props(styles.shareBatchTextWrap)}>
          <span data-badge-static="true" {...stylex.props(styles.badgeStaticText)}>
            {isCopied ? 'Copied\u00A0' : 'Copy\u00A0'}
          </span>
          <span
            data-badge-truncate="true"
            {...stylex.props(styles.badgeTruncateText)}
            onMouseEnter={syncOverflowTitle}
          >
            {batchInfo.batchFolderName}
          </span>
          {!isCopied && batchInfo.linksCount > 1 && (
            <span data-badge-static="true" {...stylex.props(styles.badgeStaticText)}>
              {`\u00A0(${batchInfo.linksCount})`}
            </span>
          )}
        </span>
      ) : (
        <>
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            {isCopied ? copiedLabel : defaultLabel}
          </span>
          {compact && linksCount > 1 && (
            <span data-compact-short="true">{`(${linksCount})`}</span>
          )}
        </>
      )}
    </button>
  );
}

export interface SelectionBatchBarProps {
  selectedCount: number;
  selectedTotalBytes: number;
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
  onShareSelected?: () => void;
  onDownloadSelected?: () => void;
  isPreparingDownload?: boolean;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  selectedShareBatches?: SelectedShareBatch[];
  onCopyShareBatchLinks?: (batchFolderName: string) => Promise<boolean> | void;
  compact: boolean;
  shareResetTrigger: string;
  onCopyStateChange?: () => void;
}

export interface SelectionSummaryContentProps {
  selectedCount: number;
  selectedTotalBytes: number;
  selectedAccountGroups?: SelectedAccountGroup[];
  onOpenMoveFilesModal?: (group: SelectedAccountGroup) => void;
  activeMoveSourceAccountIds?: ReadonlySet<string>;
  busyTransferAccountIds?: ReadonlySet<string>;
  isSharePoolActive: boolean;
  compact: boolean;
  useFullGenericSummary?: boolean;
  shareResetTrigger: string;
}

export function SelectionSummaryContent({
  selectedCount,
  selectedTotalBytes,
  selectedAccountGroups,
  onOpenMoveFilesModal,
  activeMoveSourceAccountIds,
  busyTransferAccountIds,
  isSharePoolActive,
  compact,
  useFullGenericSummary = false,
  shareResetTrigger,
}: SelectionSummaryContentProps) {
  const bindTap = useTapActivation(shareResetTrigger);
  if (selectedCount <= 0) return null;

  const groupedItemsCount = selectedAccountGroups?.reduce((sum, g) => sum + g.itemCount, 0) ?? 0;
  const nonGroupedCount = selectedCount - groupedItemsCount;
  const remainingSelectedGroups =
    selectedAccountGroups?.filter((g) => !activeMoveSourceAccountIds?.has(g.accountId)) ?? [];
  const compactGenericSummary = compact && !useFullGenericSummary;

  if (!isSharePoolActive && selectedAccountGroups && selectedAccountGroups.length > 0) {
    return (
      <>
        {remainingSelectedGroups.map((group) => {
          const canTruncateName = group.accountName.length > 3;
          const isAccountBusy = Boolean(busyTransferAccountIds?.has(group.accountId));
          const action = isAccountBusy
            ? 'Account is busy moving files'
            : 'Move selected files to another account';
          const totalBytes = formatBytes(group.totalBytes);
          return (
            <button
              key={group.accountId}
              type="button"
              disabled={isAccountBusy}
              data-badge-btn={canTruncateName ? 'true' : undefined}
              {...stylex.props(
                actionButtonStyles.focusRing,
                styles.selectionBadgeBtn,
                !canTruncateName && styles.badgeNoShrink
              )}
              {...bindTap(() => onOpenMoveFilesModal?.(group))}
              aria-label={`${group.accountName}, ${group.itemCount} selected, ${totalBytes}, ${action}`}
              title={action}
            >
              {canTruncateName ? (
                <span
                  data-badge-truncate="true"
                  {...stylex.props(styles.badgeTruncateText)}
                  onMouseEnter={syncOverflowTitle}
                >
                  {group.accountName}
                </span>
              ) : (
                <span {...stylex.props(styles.badgeStaticText)}>
                  {group.accountName}
                </span>
              )}
              <span
                data-badge-static={canTruncateName ? 'true' : undefined}
                {...stylex.props(styles.badgeStaticWrap)}
              >
                <span>
                  {'· '}
                  <span
                    data-compact-label="true"
                    {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
                  >
                    {`${group.itemCount} selected`}
                  </span>
                  {compact && (
                    <span data-compact-short="true">{`(${group.itemCount})`}</span>
                  )}
                </span>
                <span {...stylex.props(styles.selectionBadgeBtnSize)}>
                  · {totalBytes}
                </span>
              </span>
            </button>
          );
        })}
        {nonGroupedCount > 0 && (
          <span {...stylex.props(styles.selectionBadge)}>
            <span>
              {nonGroupedCount} folder{nonGroupedCount === 1 ? '' : 's'}
            </span>
          </span>
        )}
      </>
    );
  }

  return (
    <span
      {...stylex.props(styles.selectionBadge)}
      title={compactGenericSummary ? `${selectedCount} selected` : undefined}
    >
      <span>
        <span
          data-compact-label="true"
          {...stylex.props(compactGenericSummary && actionButtonStyles.compactHiddenLabel)}
        >
          {`${selectedCount} selected`}
        </span>
        {compactGenericSummary && (
          <span data-compact-short="true">{`(${selectedCount})`}</span>
        )}
      </span>
      {selectedTotalBytes > 0 && (
        <span {...stylex.props(styles.selectionBadgeSize)}>
          · {formatBytes(selectedTotalBytes)}
        </span>
      )}
    </span>
  );
}

export interface SelectionClearButtonProps {
  onClearSelection?: () => void;
  shareResetTrigger: string;
}

export function SelectionClearButton({
  onClearSelection,
  shareResetTrigger,
}: SelectionClearButtonProps) {
  const bindTap = useTapActivation(shareResetTrigger);
  if (!onClearSelection) return null;

  return (
    <button
      type="button"
      {...stylex.props(styles.clearBtn, actionButtonStyles.focusRing)}
      {...bindTap(onClearSelection)}
      aria-label="Clear selection"
    >
      Clear
    </button>
  );
}

export interface SelectionActionsContentProps {
  selectedCount: number;
  hasTransferringSelection?: boolean;
  onDeleteSelected?: () => void;
  onOpenFileLocation?: () => void;
  onRenamePrompt?: () => void;
  onRestoreSelected?: () => void;
  onCutSelected?: () => void;
  onCopySelected?: () => void;
  onShareSelected?: () => void;
  onDownloadSelected?: () => void;
  isPreparingDownload?: boolean;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  selectedShareBatches?: SelectedShareBatch[];
  onCopyShareBatchLinks?: (batchFolderName: string) => Promise<boolean> | void;
  compact: boolean;
  shareResetTrigger: string;
  onCopyStateChange?: () => void;
}

export function SelectionActionsContent({
  selectedCount,
  hasTransferringSelection = false,
  onDeleteSelected,
  onOpenFileLocation,
  onRenamePrompt,
  onRestoreSelected,
  onCutSelected,
  onCopySelected,
  onShareSelected,
  onDownloadSelected,
  isPreparingDownload = false,
  isTrashView,
  isSharePoolActive,
  selectedShareBatches,
  onCopyShareBatchLinks,
  compact,
  shareResetTrigger,
  onCopyStateChange,
}: SelectionActionsContentProps) {
  const bindTap = useTapActivation(shareResetTrigger);
  if (selectedCount <= 0) return null;

  return (
    <>
      {isTrashView && onRestoreSelected && (
        <button
          type="button"
          data-compact-btn="primary"
          {...stylex.props(actionButtonStyles.primaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onRestoreSelected)}
          aria-label="Restore selected items"
          title={compact ? 'Restore' : undefined}
        >
          <IconRotateCcw {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Restore
          </span>
        </button>
      )}

      {!isTrashView && selectedCount === 1 && onOpenFileLocation && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onOpenFileLocation)}
          aria-label="Open file location"
          title={compact ? 'Open file location' : undefined}
        >
          <IconFolderOpen {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Open file location
          </span>
        </button>
      )}

      {!isTrashView && !isSharePoolActive && selectedCount === 1 && onRenamePrompt && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onRenamePrompt)}
          disabled={hasTransferringSelection}
          aria-label="Rename item"
          title={
            hasTransferringSelection
              ? 'Moving selected files to another account'
              : compact
                ? 'Rename'
                : undefined
          }
        >
          <IconEdit {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Rename
          </span>
        </button>
      )}

      {!isTrashView && !isSharePoolActive && onCutSelected && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onCutSelected)}
          disabled={hasTransferringSelection}
          aria-label="Cut selected items"
          title={
            hasTransferringSelection
              ? 'Moving selected files to another account'
              : compact
                ? 'Cut'
                : undefined
          }
        >
          <IconScissors {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Cut
          </span>
        </button>
      )}

      {!isTrashView && !isSharePoolActive && onCopySelected && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onCopySelected)}
          disabled={hasTransferringSelection}
          aria-label="Copy selected items"
          title={
            hasTransferringSelection
              ? 'Moving selected files to another account'
              : compact
                ? 'Copy'
                : undefined
          }
        >
          <IconCopy {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Copy
          </span>
        </button>
      )}

      {!isTrashView && !isSharePoolActive && onShareSelected && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
          {...bindTap(onShareSelected)}
          disabled={hasTransferringSelection}
          aria-label="Share selected items"
          title={
            hasTransferringSelection
              ? 'Moving selected files to another account'
              : compact
                ? 'Share'
                : undefined
          }
        >
          <IconShare {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Share
          </span>
        </button>
      )}

      {isSharePoolActive &&
        !isTrashView &&
        selectedShareBatches &&
        selectedShareBatches.length > 0 &&
        onCopyShareBatchLinks &&
        selectedShareBatches.map((batch) => {
          const showBatchName = selectedShareBatches.length > 1;
          const defaultLabel = showBatchName
            ? batch.linksCount > 1
              ? `Copy ${batch.batchFolderName} (${batch.linksCount})`
              : `Copy ${batch.batchFolderName}`
            : batch.linksCount > 1
              ? `Copy links (${batch.linksCount})`
              : 'Copy link';
          const copiedLabel = showBatchName ? `Copied ${batch.batchFolderName}` : 'Link copied';
          const title =
            batch.linksCount > 1
              ? `Copy ${batch.linksCount} share links for ${batch.batchFolderName}`
              : `Copy share link for ${batch.batchFolderName}`;

          return (
            <ShareCopyButton
              key={batch.batchFolderName}
              defaultLabel={defaultLabel}
              copiedLabel={copiedLabel}
              title={title}
              onCopy={() => onCopyShareBatchLinks(batch.batchFolderName)}
              linksCount={batch.linksCount}
              compact={compact}
              resetTrigger={shareResetTrigger}
              onCopyStateChange={onCopyStateChange}
              batchInfo={{
                batchFolderName: batch.batchFolderName,
                linksCount: batch.linksCount,
                showBatchName,
              }}
            />
          );
        })}

      {!isTrashView && onDownloadSelected && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(
            actionButtonStyles.secondaryBtn,
            actionButtonStyles.focusRing,
            compact && actionButtonStyles.iconOnlyBtn
          )}
          onClick={onDownloadSelected}
          disabled={isPreparingDownload}
          aria-label={isPreparingDownload ? 'Preparing download' : 'Download selected items'}
          title={compact && !isPreparingDownload ? 'Download' : undefined}
        >
          <IconDownload {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            {isPreparingDownload ? 'Preparing...' : 'Download'}
          </span>
        </button>
      )}

      {onDeleteSelected && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(
            actionButtonStyles.secondaryBtn,
            actionButtonStyles.focusRing,
            styles.deleteSelectedBtn,
            compact && actionButtonStyles.iconOnlyBtn
          )}
          {...bindTap(onDeleteSelected)}
          disabled={!isTrashView && hasTransferringSelection}
          aria-label={isTrashView ? 'Purge selected items' : 'Delete selected items'}
          title={
            !isTrashView && hasTransferringSelection
              ? 'Moving selected files to another account'
              : compact
                ? isTrashView
                  ? 'Purge'
                  : 'Delete'
                : undefined
          }
        >
          <IconTrash {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            {isTrashView ? 'Purge' : 'Delete'}
          </span>
        </button>
      )}
    </>
  );
}

export function SelectionBatchBar({
  selectedCount,
  selectedTotalBytes,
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
  onShareSelected,
  onDownloadSelected,
  isPreparingDownload = false,
  isTrashView,
  isSharePoolActive,
  selectedShareBatches,
  onCopyShareBatchLinks,
  compact,
  shareResetTrigger,
  onCopyStateChange,
}: SelectionBatchBarProps) {
  if (selectedCount <= 0) return null;

  return (
    <>
      <SelectionSummaryContent
        selectedCount={selectedCount}
        selectedTotalBytes={selectedTotalBytes}
        selectedAccountGroups={selectedAccountGroups}
        onOpenMoveFilesModal={onOpenMoveFilesModal}
        activeMoveSourceAccountIds={activeMoveSourceAccountIds}
        busyTransferAccountIds={busyTransferAccountIds}
        isSharePoolActive={isSharePoolActive}
        compact={compact}
        shareResetTrigger={shareResetTrigger}
      />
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
        onCopyStateChange={onCopyStateChange}
      />
      <SelectionClearButton
        onClearSelection={onClearSelection}
        shareResetTrigger={shareResetTrigger}
      />
      <div {...stylex.props(styles.clusterDivider)} />
    </>
  );
}

export interface ClipboardBannerContentProps {
  clipboard: ActionPortalClipboard;
  onPaste: () => void;
}

export function ClipboardBannerContent({ clipboard, onPaste }: ClipboardBannerContentProps) {
  const bindTap = useTapActivation();
  const count = clipboard.items.length;
  const itemLabel = count === 1 ? 'item' : 'items';
  const statusText =
    clipboard.mode === 'cut'
      ? `${count} ${itemLabel} ready to move`
      : `${count} ${itemLabel} copied`;

  return (
    <>
      <span {...stylex.props(styles.clipboardBannerLabel)} onMouseEnter={syncOverflowTitle}>
        {statusText}
      </span>
      <button
        type="button"
        {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing)}
        {...bindTap(onPaste)}
        aria-label={`Paste ${count} item(s)`}
      >
        <IconClipboard {...stylex.props(actionButtonStyles.btnIcon)} />
        <span>{`Paste (${count})`}</span>
      </button>
    </>
  );
}

export interface ClipboardPasteBarProps {
  clipboard?: ActionPortalClipboard | null;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  onPaste?: () => void;
  compact: boolean;
}

export function ClipboardPasteBar({
  clipboard,
  isTrashView,
  isSharePoolActive,
  onPaste,
  compact,
}: ClipboardPasteBarProps) {
  const bindTap = useTapActivation();
  if (!clipboard || isTrashView || isSharePoolActive || !onPaste) {
    return null;
  }

  return (
    <>
      <button
        type="button"
        data-compact-btn="secondary"
        {...stylex.props(actionButtonStyles.secondaryBtn, actionButtonStyles.focusRing, compact && actionButtonStyles.iconOnlyBtn)}
        {...bindTap(onPaste)}
        aria-label={`Paste ${clipboard.items.length} item(s)`}
        title={compact ? `Paste (${clipboard.items.length})` : undefined}
      >
        <IconClipboard {...stylex.props(actionButtonStyles.btnIcon)} />
        <span
          data-compact-label="true"
          {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
        >
          {`Paste (${clipboard.items.length})`}
        </span>
      </button>
      <div {...stylex.props(styles.clusterDivider)} />
    </>
  );
}

export interface SharePoolBarProps {
  isSharePoolActive: boolean;
  isTrashView: boolean;
  activeShareLinksCount: number;
  onCopyActiveShareLinks?: () => Promise<boolean> | void;
  sharePoolItemCount: number;
  onClearSharePool?: () => void;
  compact: boolean;
  shareResetTrigger: string;
  onCopyStateChange?: () => void;
}

export function SharePoolBar({
  isSharePoolActive,
  isTrashView,
  activeShareLinksCount,
  onCopyActiveShareLinks,
  sharePoolItemCount,
  onClearSharePool,
  compact,
  shareResetTrigger,
  onCopyStateChange,
}: SharePoolBarProps) {
  const bindTap = useTapActivation(shareResetTrigger);
  if (!isSharePoolActive || isTrashView) {
    return null;
  }

  return (
    <>
      {activeShareLinksCount > 0 && onCopyActiveShareLinks && (
        <ShareCopyButton
          key={ACTIVE_SHARE_COPY_KEY}
          defaultLabel={
            activeShareLinksCount > 1 ? `Copy links (${activeShareLinksCount})` : 'Copy link'
          }
          copiedLabel="Link copied"
          title={
            activeShareLinksCount > 1
              ? `Copy ${activeShareLinksCount} share links for this folder`
              : 'Copy share link for this folder'
          }
          onCopy={onCopyActiveShareLinks}
          linksCount={activeShareLinksCount}
          compact={compact}
          resetTrigger={shareResetTrigger}
          onCopyStateChange={onCopyStateChange}
        />
      )}

      {sharePoolItemCount > 0 && onClearSharePool && (
        <button
          type="button"
          data-compact-btn="secondary"
          {...stylex.props(
            styles.emptyTrashBtn,
            actionButtonStyles.focusRing,
            compact && actionButtonStyles.iconOnlyBtn
          )}
          {...bindTap(onClearSharePool)}
          aria-label="Clear share pool"
          title={compact ? 'Clear share pool' : undefined}
        >
          <IconTrash {...stylex.props(actionButtonStyles.btnIcon)} />
          <span
            data-compact-label="true"
            {...stylex.props(compact && actionButtonStyles.compactHiddenLabel)}
          >
            Clear share pool
          </span>
        </button>
      )}
    </>
  );
}
