import * as stylex from '@stylexjs/stylex';
import { colors, motion, radius, spacing, typography } from '../../tokens.stylex.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import type { AccountItem } from '../../types.js';
import type { BulkAccountActionOutcome, SidebarBulkActionCallbacks } from './bulkAccountTypes.js';

export interface BulkAccountBarProps {
  selectedAccounts: AccountItem[];
  hiddenSelectedIds: ReadonlySet<string>;
  visibleCount: number;
  allVisibleSelected: boolean;
  canMovePool: boolean;
  busyTransferAccountIds?: ReadonlySet<string>;
  bulkActions: SidebarBulkActionCallbacks;
  onSelectVisible: () => void;
  onSettled: (outcome: BulkAccountActionOutcome) => void;
  onPreserveFocus?: () => void;
}

const styles = stylex.create({
  bar: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space4,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    backgroundColor: colors.surface,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    flexShrink: 0,
    boxSizing: 'border-box',
    '@media (max-width: 768px)': {
      paddingBottom: spacing.space2,
    },
  },
  topRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    flexWrap: 'nowrap',
    minWidth: 0,
  },
  countText: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    flex: 1,
  },
  linkBtn: {
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.compact,
    paddingTop: spacing.space1,
    paddingBottom: spacing.space1,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.secondaryText,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover:not(:disabled)': {
        backgroundColor: colors.rowHover,
        borderColor: colors.borderSubtle,
        color: colors.primaryText,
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
      backgroundColor: 'transparent',
      borderColor: 'transparent',
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
  },
  actionGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: spacing.space2,
  },
  actionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: spacing.space1,
    paddingBottom: spacing.space1,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    lineHeight: typography.lineHeightBadge,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover:not(:disabled)': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
        color: colors.brandAccent,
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
      backgroundColor: colors.surface,
      borderColor: colors.borderSubtle,
      color: colors.secondaryText,
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
  },
  enableBtn: {
    color: colors.success,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover:not(:disabled)': {
        backgroundColor: colors.successSurface,
        borderColor: colors.success,
        color: colors.success,
      },
    },
  },
  dangerBtn: {
    color: colors.danger,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover:not(:disabled)': {
        backgroundColor: colors.dangerSurface,
        borderColor: colors.danger,
        color: colors.danger,
      },
    },
  },
});

export function BulkAccountBar({
  selectedAccounts,
  hiddenSelectedIds,
  visibleCount,
  allVisibleSelected,
  canMovePool,
  busyTransferAccountIds,
  bulkActions,
  onSelectVisible,
  onSettled,
  onPreserveFocus,
}: BulkAccountBarProps) {
  const bindTap = useTapActivation();
  const isPending = Boolean(bulkActions.isBulkActionPending);
  const selectedCount = selectedAccounts.length;
  const hiddenCount = hiddenSelectedIds.size;

  const nonBusySelected = selectedAccounts.filter((acc) => !busyTransferAccountIds?.has(acc.id));
  const movableTargets = nonBusySelected.filter((acc) => acc.canSwitchPool === true);
  const enableTargets = nonBusySelected.filter((acc) => acc.authorized && Boolean(acc.isDisabled));
  const disableTargets = nonBusySelected.filter((acc) => acc.authorized && !acc.isDisabled);
  const removableCount = nonBusySelected.length;

  const moveDisabled =
    isPending || !canMovePool || movableTargets.length === 0 || !bulkActions.onBulkMovePool;
  const enableDisabled =
    isPending || enableTargets.length === 0 || !bulkActions.onBulkEnableAccounts;
  const disableDisabled =
    isPending || disableTargets.length === 0 || !bulkActions.onBulkDisableAccounts;
  const removeDisabled =
    isPending || removableCount === 0 || !bulkActions.onBulkRemoveAccounts;

  const moveTitle =
    isPending || selectedCount === 0
      ? undefined
      : !canMovePool
        ? 'Create another storage pool first'
        : nonBusySelected.length === 0
          ? 'Selected accounts are busy moving files'
          : movableTargets.length === 0
            ? 'Only empty accounts can move pools'
            : undefined;
  const enableTitle =
    isPending || selectedCount === 0
      ? undefined
      : enableTargets.length === 0
        ? 'No disabled authorized accounts selected'
        : undefined;
  const disableTitle =
    isPending || selectedCount === 0
      ? undefined
      : disableTargets.length === 0
        ? 'No active authorized accounts selected'
        : undefined;
  const removeTitle =
    isPending || selectedCount === 0
      ? undefined
      : removableCount === 0
        ? 'Selected accounts are busy moving files'
        : undefined;

  return (
    <div role="region" aria-label="Bulk account actions" {...stylex.props(styles.bar)}>
      <div {...stylex.props(styles.topRow)}>
        <span role="status" aria-live="polite" {...stylex.props(styles.countText)}>
          {selectedCount} selected{hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ''}
        </span>
        <button
          type="button"
          disabled={visibleCount === 0 || isPending}
          {...bindTap(onSelectVisible)}
          {...stylex.props(styles.linkBtn)}
        >
          {allVisibleSelected ? 'Deselect all' : 'Select all'}
        </button>
      </div>

      <div {...stylex.props(styles.actionGrid)}>
        <button
          type="button"
          disabled={moveDisabled}
          title={moveTitle}
          {...bindTap(() => bulkActions.onBulkMovePool?.(selectedAccounts, hiddenSelectedIds, onSettled))}
          {...stylex.props(styles.actionBtn)}
        >
          Move pool
        </button>
        <button
          type="button"
          disabled={enableDisabled}
          title={enableTitle}
          {...bindTap(() => {
            onPreserveFocus?.();
            bulkActions.onBulkEnableAccounts?.(selectedAccounts, onSettled);
          })}
          {...stylex.props(styles.actionBtn, styles.enableBtn)}
        >
          Enable
        </button>
        <button
          type="button"
          disabled={disableDisabled}
          title={disableTitle}
          {...bindTap(() => {
            onPreserveFocus?.();
            bulkActions.onBulkDisableAccounts?.(selectedAccounts, onSettled);
          })}
          {...stylex.props(styles.actionBtn)}
        >
          Disable
        </button>
        <button
          type="button"
          disabled={removeDisabled}
          title={removeTitle}
          {...bindTap(() =>
            bulkActions.onBulkRemoveAccounts?.(selectedAccounts, hiddenSelectedIds, onSettled)
          )}
          {...stylex.props(styles.actionBtn, styles.dangerBtn)}
        >
          Remove
        </button>
      </div>
    </div>
  );
}
