import { useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { LeaseTier } from '../../../shared/lanAccess.js';
import { colors, motion, radius, spacing, typography } from '../../tokens.stylex.js';
import type { AccountItem } from '../../types.js';
import { AccountAvatar } from '../../primitives/AccountAvatar.js';
import { AccountTransferGauge } from './AccountTransferGauge.js';
import {
  IconCheck,
  IconFolder,
  IconFunnel,
  IconFunnelX,
  IconRefreshCw,
} from '../../primitives/Icons.js';
import { EmailToggle } from '../../primitives/RedactedEmail.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import { SAFETY_BUFFER_LABEL } from '../../../shared/storageLimits.js';
import { formatStorageRatio, formatStorageSize } from '../../../shared/storageFormat.js';
import type { AccountEvacuationBadge } from './bulkAccountTypes.js';

export interface SidebarAccountCardProps {
  account: AccountItem;
  index: number;
  isFiltered: boolean;
  canMovePool: boolean;
  isSharePool: boolean;
  isSelectionMode?: boolean;
  isSelected?: boolean;
  onToggleSelect?: (accountId: string, shiftKey: boolean) => void;
  evacuationBadge?: AccountEvacuationBadge;
  onResumeEvacuationJob?: (jobId: string, accountId: string) => void;
  isResumingEvacuation?: boolean;
  authUrl?: string;
  hasAuthUrlError?: boolean;
  authUrlDesktopOnly?: boolean;
  clientTier?: LeaseTier;
  isAuthUrlCopied: boolean;
  onCopyAuthUrl?: (accountId: string) => void;
  isAuthorizing?: boolean;
  onAuthorizeDemoAccount?: (accountId: string) => void;
  onToggleAccountFilter?: (accountId: string) => void;
  isSyncingAccount?: boolean;
  isSyncDisabled?: boolean;
  isTransferBusy?: boolean;
  onSyncAccount?: (accountId: string) => void;
  onRefreshStorage?: () => void;
  onOpenExternalChanges?: (accountId: string) => void;
  onOpenMovePool?: (account: AccountItem) => void;
  onEnableAccount?: (accountId: string) => void;
  onDisableAccount?: (account: AccountItem) => void;
  onRemoveAccount?: (account: AccountItem) => void;
}

const styles = stylex.create({
  accountCard: {
    padding: spacing.space3,
    borderRadius: radius.card,
    borderTopWidth: '1px',
    borderRightWidth: '1px',
    borderBottomWidth: '1px',
    borderLeftWidth: '1px',
    borderTopStyle: 'solid',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    borderRightColor: colors.borderSubtle,
    borderBottomColor: colors.borderSubtle,
    borderLeftColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    contentVisibility: 'auto',
    containIntrinsicSize: 'auto 140px',
    contain: {
      default: null,
      '@supports not (content-visibility: auto)': 'layout style paint',
    },
  },
  accountCardFiltered: {
    borderTopColor: colors.accentGold,
    borderRightColor: colors.accentGold,
    borderBottomColor: colors.accentGold,
    borderLeftColor: colors.accentGold,
  },
  accountCardSelectable: {
    width: '100%',
    textAlign: 'left',
    fontFamily: typography.fontFamilyBody,
    color: 'inherit',
    boxSizing: 'border-box',
    appearance: 'none',
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  accountCardSelected: {
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: colors.accentGold,
    backgroundColor: colors.selectionBg,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        borderLeftWidth: '3px',
        borderLeftColor: colors.accentGold,
        backgroundColor: colors.selectionBg,
      },
    },
    ':focus-visible': {
      borderLeftWidth: '3px',
      borderLeftColor: colors.accentGold,
      backgroundColor: colors.selectionBg,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  checkboxSlot: {
    width: '16px',
    height: '16px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  checkbox: {
    width: '16px',
    height: '16px',
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    backgroundColor: colors.surface,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: colors.accentGoldText,
    boxSizing: 'border-box',
    transition: motion.transitionFast,
  },
  checkboxChecked: {
    backgroundColor: colors.accentGold,
    borderColor: colors.accentGold,
    color: colors.accentGoldText,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.accentGold,
        borderColor: colors.accentGold,
        color: colors.accentGoldText,
      },
    },
  },
  evacuationBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
  },
  evacuationRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    flexWrap: 'wrap',
  },
  evacuationPauseReason: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.secondaryText,
    overflowWrap: 'anywhere',
  },
  evacuationPill: {
    display: 'inline-flex',
    alignItems: 'center',
    alignSelf: 'flex-start',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    lineHeight: typography.lineHeightBadge,
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    fontVariantNumeric: 'tabular-nums',
  },
  evacuationPillRunning: {
    backgroundColor: colors.brandAccentSurface,
    borderColor: colors.borderSubtle,
    color: colors.brandAccent,
  },
  evacuationPillPaused: {
    backgroundColor: colors.warningSurface,
    borderColor: colors.warningBorder,
    color: colors.warning,
  },
  emailDescWrap: {
    display: 'flex',
    gridColumn: '2',
    minWidth: 0,
  },
  accountTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  accountNameGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    flex: 1,
  },
  accountTextGroup: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: spacing.space2,
    rowGap: '2px',
    minWidth: 0,
  },
  accountAvatar: {
    gridRow: 'span 2',
    '@media (pointer: coarse)': {
      gridRow: 'auto',
    },
  },
  accountNameRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space1,
    minWidth: 0,
  },
  accountName: {
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  accountIconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '18px',
    padding: '0px',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: radius.compact,
    color: colors.secondaryText,
    cursor: 'pointer',
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surface,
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
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
  accountFilterBtnActive: {
    backgroundColor: colors.brandAccentSurface,
    borderColor: colors.brandAccent,
    color: colors.brandAccent,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentSurface,
        borderColor: colors.brandAccentHover,
        color: colors.brandAccentHover,
      },
    },
  },
  accountStatusGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexShrink: 0,
  },
  disabledPill: {
    fontSize: typography.fontSizeBadge,
    color: colors.danger,
    fontWeight: '600',
  },
  fullPill: {
    fontSize: typography.fontSizeBadge,
    color: colors.danger,
    fontWeight: '600',
  },
  authPill: {
    fontSize: typography.fontSizeBadge,
    color: colors.success,
    fontWeight: '600',
  },
  authLinkContainer: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    marginTop: spacing.space1,
    marginBottom: spacing.space1,
  },
  authLinkLabelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  authLinkLabel: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: '600',
    color: colors.dimText,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
  },
  authLinkHelp: {
    fontSize: '10px',
    color: colors.dimText,
  },
  authLinkBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    paddingTop: '4px',
    paddingBottom: '4px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    cursor: 'pointer',
    textAlign: 'left',
    width: '100%',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.border,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
      transition: motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
    },
  },
  authLinkBoxCopied: {
    borderColor: colors.success,
    backgroundColor: colors.successSurface,
  },
  authLinkText: {
    fontFamily: typography.fontFamilyMono,
    fontSize: '10px',
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    flex: 1,
  },
  authLinkDesktopOnlyNotice: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    fontSize: typography.fontSizeBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.secondaryText,
    margin: 0,
  },
  authLinkCopyTag: {
    fontFamily: typography.fontFamilyBody,
    fontSize: '10px',
    fontWeight: '600',
    color: colors.dimText,
    flexShrink: 0,
    paddingLeft: '4px',
    paddingRight: '4px',
  },
  authLinkCopyTagSuccess: {
    color: colors.success,
  },
  storageSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
  },
  storageHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    fontSize: typography.fontSizeBadge,
  },
  storageLabel: {
    fontFamily: typography.fontFamilyBody,
    fontSize: '10px',
    fontWeight: '600',
    color: colors.secondaryText,
    textTransform: 'uppercase',
    letterSpacing: '0.03em',
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
  },
  storageValueText: {
    fontSize: '10px',
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  progressBarContainer: {
    width: '100%',
    height: '4px',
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
    transition: 'transform 0.3s ease',
  },
  progressBarBreach: {
    backgroundColor: colors.danger,
  },
  progressScale: (scale: number) => ({
    transform: `scaleX(${scale})`,
  }),
  externalDriveRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  externalDriveText: {
    fontSize: '10px',
    color: colors.dimText,
    fontVariantNumeric: 'tabular-nums',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    flex: 1,
  },
  accountActionsRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: spacing.space2,
    marginTop: '2px',
  },
  accountActionsLeft: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.space2,
  },
  accountActionsRight: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: spacing.space2,
    marginLeft: 'auto',
  },
  miniChangesBtnRed: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.danger,
    borderRadius: radius.compact,
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    fontSize: typography.fontSizeBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.danger,
    cursor: 'pointer',
    flexShrink: 0,
    fontWeight: '600',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerSurface,
        borderColor: colors.danger,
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
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
      paddingLeft: spacing.space3,
      paddingRight: spacing.space3,
    },
  },
  miniSyncBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    fontSize: typography.fontSizeBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.secondaryText,
    cursor: 'pointer',
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.surface,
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
      backgroundColor: 'transparent',
      borderColor: colors.borderSubtle,
      color: colors.secondaryText,
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
      paddingLeft: spacing.space3,
      paddingRight: spacing.space3,
    },
  },
  miniEnableBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    fontSize: typography.fontSizeBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.success,
    cursor: 'pointer',
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover:not(:disabled)': {
        backgroundColor: colors.successSurface,
        borderColor: colors.success,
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
      borderColor: colors.borderSubtle,
      color: colors.secondaryText,
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
      paddingLeft: spacing.space3,
      paddingRight: spacing.space3,
    },
  },
  miniDangerBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    paddingTop: '2px',
    paddingBottom: '2px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    fontSize: typography.fontSizeBadge,
    lineHeight: typography.lineHeightBadge,
    color: colors.danger,
    cursor: 'pointer',
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerSurface,
        borderColor: colors.danger,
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
      borderColor: colors.borderSubtle,
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
      paddingLeft: spacing.space3,
      paddingRight: spacing.space3,
    },
  },
  breachNotice: {
    fontSize: '10px',
    color: colors.danger,
    fontWeight: '600',
    lineHeight: '1.2',
  },
});

export function accountHasFiles(account: AccountItem): boolean {
  return (account.fileCount ?? 0) > 0 || (account.tsubasaUsedBytes ?? 0) > 0;
}

export function SidebarAccountCard({
  account: acc,
  index,
  isFiltered,
  canMovePool,
  isSharePool,
  isSelectionMode = false,
  isSelected = false,
  onToggleSelect,
  evacuationBadge,
  onResumeEvacuationJob,
  isResumingEvacuation = false,
  authUrl,
  hasAuthUrlError,
  authUrlDesktopOnly = false,
  clientTier = 'desktop-web',
  isAuthUrlCopied,
  onCopyAuthUrl,
  isAuthorizing = false,
  onAuthorizeDemoAccount,
  onToggleAccountFilter,
  isSyncingAccount = false,
  isSyncDisabled = false,
  isTransferBusy = false,
  onSyncAccount,
  onRefreshStorage,
  onOpenExternalChanges,
  onOpenMovePool,
  onEnableAccount,
  onDisableAccount,
  onRemoveAccount,
}: SidebarAccountCardProps) {
  const emailDescId = useId();
  const statusDescId = useId();
  const evacuationDescId = useId();
  const bindTap = useTapActivation(acc.id);
  const tsubasaUsedBytes = acc.tsubasaUsedBytes ?? 0;
  const accountCapacityBytes = tsubasaUsedBytes + acc.headroomBytes;
  const storageRatioDisplay = formatStorageRatio(tsubasaUsedBytes, accountCapacityBytes);
  const headroomDisplay = formatStorageSize(acc.headroomBytes);
  const driveUsedDisplay = formatStorageSize(acc.quotaUsedBytes);
  const nonTsubasaBytes = Math.max(0, acc.quotaUsedBytes - tsubasaUsedBytes);
  const nonTsubasaDisplay = formatStorageSize(nonTsubasaBytes);
  const hasNonTsubasaData = nonTsubasaBytes > 10 * 1024 * 1024;
  const isBreached = acc.quotaUsedBytes > acc.usableLimitBytes;
  const hasPoolFiles = tsubasaUsedBytes > 0;
  const canRebalance = isBreached && hasPoolFiles;
  const hasActionableChanges = Boolean(canRebalance || acc.hasPendingChanges);
  const usedPct = isBreached
    ? 100
    : accountCapacityBytes > 0
      ? Math.min(100, Math.max(0, Math.round((tsubasaUsedBytes / accountCapacityBytes) * 100)))
      : 0;
  const hasFiles = accountHasFiles(acc);
  const hasStatusPill = acc.isDisabled || isBreached || acc.authorized;
  const evacuationLabel = evacuationBadge
    ? evacuationBadge.status === 'paused'
      ? 'Evacuation paused'
      : evacuationBadge.progressPercent !== null
        ? `Moving files ${Math.round(evacuationBadge.progressPercent)}%`
        : 'Evacuating...'
    : null;
  const describedByIds = [
    emailDescId,
    hasStatusPill ? statusDescId : null,
    evacuationBadge && evacuationLabel ? evacuationDescId : null,
  ]
    .filter(Boolean)
    .join(' ');

  const cardContent = (
    <>
      <div {...stylex.props(styles.accountTop)}>
        <div {...stylex.props(styles.accountNameGroup)}>
          {isSelectionMode && (
            <span {...stylex.props(styles.checkboxSlot)} aria-hidden="true">
              <span
                {...stylex.props(styles.checkbox, isSelected && styles.checkboxChecked)}
              >
                {isSelected && <IconCheck size={12} />}
              </span>
            </span>
          )}
          <div {...stylex.props(styles.accountTextGroup)}>
            <AccountAvatar
              style={styles.accountAvatar}
              avatarUrl={acc.avatarUrl}
              displayName={acc.displayName}
              email={acc.email}
              index={index}
            />
            <div {...stylex.props(styles.accountNameRow)}>
              <span
                {...stylex.props(styles.accountName)}
                onMouseEnter={syncOverflowTitle}
              >
                {acc.displayName || acc.id}
              </span>
              {!isSelectionMode && acc.authorized && !isSharePool && onSyncAccount && (
                <button
                  type="button"
                  {...stylex.props(styles.accountIconBtn)}
                  {...bindTap(() => onSyncAccount(acc.id), { stopPropagation: true })}
                  disabled={isSyncingAccount || isSyncDisabled || isTransferBusy}
                  aria-busy={isSyncingAccount}
                  title={
                    isTransferBusy
                      ? 'Account is busy moving files'
                      : isSyncingAccount
                        ? 'Fetching Drive changes'
                        : 'Fetch Drive changes'
                  }
                  aria-label={
                    isSyncingAccount
                      ? `Fetching Drive changes for ${acc.displayName || acc.id}`
                      : `Fetch Drive changes for ${acc.displayName || acc.id}`
                  }
                >
                  <IconRefreshCw size={11} />
                </button>
              )}
              {!isSelectionMode && hasFiles && (
                <button
                  type="button"
                  {...stylex.props(
                    styles.accountIconBtn,
                    isFiltered && styles.accountFilterBtnActive
                  )}
                  {...bindTap(() => onToggleAccountFilter?.(acc.id), {
                    stopPropagation: true,
                    pressInOnly: true,
                  })}
                  title={isFiltered ? 'Clear account filter' : 'Filter by account'}
                  aria-label={
                    isFiltered
                      ? `Remove filter for ${acc.displayName || acc.id}`
                      : `Filter files on ${acc.displayName || acc.id}`
                  }
                  aria-pressed={isFiltered}
                >
                  {isFiltered ? <IconFunnelX size={11} /> : <IconFunnel size={11} />}
                </button>
              )}
            </div>
            <span id={emailDescId} {...stylex.props(styles.emailDescWrap)}>
              <EmailToggle
                email={acc.email || acc.id}
                selectionMode={isSelectionMode}
              />
            </span>
          </div>
        </div>

        <div {...stylex.props(styles.accountStatusGroup)}>
          {acc.isDisabled ? (
            <span id={statusDescId} {...stylex.props(styles.disabledPill)} title="Excluded from storage pool">
              Disabled
            </span>
          ) : isBreached ? (
            <span id={statusDescId} {...stylex.props(styles.fullPill)} title={`${SAFETY_BUFFER_LABEL} buffer breached`}>
              Full
            </span>
          ) : acc.authorized ? (
            <span id={statusDescId} {...stylex.props(styles.authPill)}>Active</span>
          ) : null}
        </div>
      </div>

      {evacuationBadge && evacuationLabel && (
        <div id={evacuationDescId} {...stylex.props(styles.evacuationBlock)}>
          <div {...stylex.props(styles.evacuationRow)}>
            <span
              {...stylex.props(
                styles.evacuationPill,
                evacuationBadge.status === 'paused'
                  ? styles.evacuationPillPaused
                  : styles.evacuationPillRunning
              )}
            >
              {evacuationLabel}
            </span>
            {evacuationBadge.status === 'paused' && !isSelectionMode && onResumeEvacuationJob && (
              <button
                type="button"
                disabled={isResumingEvacuation}
                {...stylex.props(styles.miniEnableBtn)}
                {...bindTap(() => onResumeEvacuationJob(evacuationBadge.jobId, acc.id))}
              >
                {isResumingEvacuation ? 'Resuming...' : 'Resume'}
              </button>
            )}
          </div>
          {evacuationBadge.status === 'paused' && evacuationBadge.pauseReason && (
            <div {...stylex.props(styles.evacuationPauseReason)}>
              {evacuationBadge.pauseReason}
            </div>
          )}
        </div>
      )}

      {!acc.authorized && !isSelectionMode && (
        <>
          <div {...stylex.props(styles.authLinkContainer)}>
            <div {...stylex.props(styles.authLinkLabelRow)}>
              <span {...stylex.props(styles.authLinkLabel)}>Authorize link</span>
              {!__DEMO_MODE__ && clientTier !== 'mobile' && !authUrlDesktopOnly && (
                <span {...stylex.props(styles.authLinkHelp)}>Click to copy</span>
              )}
              {__DEMO_MODE__ && (
                <span {...stylex.props(styles.authLinkHelp)}>Click to authorize</span>
              )}
            </div>
            {__DEMO_MODE__ ? (
              <button
                type="button"
                {...stylex.props(styles.authLinkBox)}
                disabled={isAuthorizing}
                {...bindTap(() => onAuthorizeDemoAccount?.(acc.id))}
                aria-label="Authorize account"
              >
                <span {...stylex.props(styles.authLinkText)}>
                  {authUrl ||
                    (hasAuthUrlError
                      ? 'Authorize link unavailable'
                      : 'Generating authorize link...')}
                </span>
                <span {...stylex.props(styles.authLinkCopyTag)}>
                  {isAuthorizing ? 'Authorizing...' : 'Authorize'}
                </span>
              </button>
            ) : clientTier === 'mobile' || authUrlDesktopOnly ? (
              <p {...stylex.props(styles.authLinkDesktopOnlyNotice)}>
                Complete Google sign-in on desktop, or import an authorized credential JSON.
              </p>
            ) : (
              <button
                type="button"
                {...stylex.props(styles.authLinkBox, isAuthUrlCopied && styles.authLinkBoxCopied)}
                onClick={() => onCopyAuthUrl?.(acc.id)}
                aria-label="Copy authorize link"
              >
                <span {...stylex.props(styles.authLinkText)}>
                  {authUrl ||
                    (hasAuthUrlError
                      ? 'Authorize link unavailable (click to retry)'
                      : 'Generating authorize link...')}
                </span>
                <span
                  {...stylex.props(
                    styles.authLinkCopyTag,
                    isAuthUrlCopied && styles.authLinkCopyTagSuccess
                  )}
                >
                  {isAuthUrlCopied ? 'Copied' : 'Copy'}
                </span>
              </button>
            )}
          </div>

          {(onRemoveAccount || (canMovePool && acc.canSwitchPool !== false)) && (
            <div {...stylex.props(styles.accountActionsRow)}>
              <div {...stylex.props(styles.accountActionsLeft)} />
              <div {...stylex.props(styles.accountActionsRight)}>
                {canMovePool && acc.canSwitchPool !== false && (
                  <button
                    type="button"
                    {...stylex.props(styles.miniSyncBtn)}
                    {...bindTap(() => onOpenMovePool?.(acc))}
                  >
                    Move pool
                  </button>
                )}
                {onRemoveAccount && (
                  <button
                    type="button"
                    {...stylex.props(styles.miniDangerBtn)}
                    {...bindTap(() => onRemoveAccount(acc))}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {acc.authorized && (
        <>
          <div {...stylex.props(styles.storageSection)}>
            <div {...stylex.props(styles.storageHeaderRow)}>
              <span {...stylex.props(styles.storageLabel)}>
                <IconFolder size={11} />
                Storage
              </span>
              <span
                {...stylex.props(styles.storageValueText)}
                title={`${headroomDisplay} free · ${driveUsedDisplay} total in Drive`}
              >
                {storageRatioDisplay} ({usedPct}%)
              </span>
            </div>

            <div {...stylex.props(styles.progressBarContainer)}>
              <div
                {...stylex.props(
                  styles.progressBarFill,
                  isBreached && styles.progressBarBreach,
                  styles.progressScale(Math.min(100, Math.max(0, usedPct)) / 100)
                )}
              />
            </div>

            {hasNonTsubasaData && (
              <div {...stylex.props(styles.externalDriveRow)}>
                <span {...stylex.props(styles.externalDriveText)}>
                  ({nonTsubasaDisplay} already used in Drive)
                </span>
              </div>
            )}
          </div>

          <AccountTransferGauge stats={acc.transferStats} onTimerExpired={onRefreshStorage} />

          {!isSelectionMode && (
          <div {...stylex.props(styles.accountActionsRow)}>
            <div {...stylex.props(styles.accountActionsLeft)}>
              {!isSharePool && hasActionableChanges && onOpenExternalChanges && (
                <button
                  type="button"
                  {...stylex.props(styles.miniChangesBtnRed)}
                  disabled={isTransferBusy}
                  title={isTransferBusy ? 'Account is busy moving files' : undefined}
                  {...bindTap(() => onOpenExternalChanges(acc.id))}
                >
                  Changes
                </button>
              )}
            </div>
            <div {...stylex.props(styles.accountActionsRight)}>
              {canMovePool && acc.canSwitchPool !== false && (
                <button
                  type="button"
                  {...stylex.props(styles.miniSyncBtn)}
                  disabled={isTransferBusy}
                  title={isTransferBusy ? 'Account is busy moving files' : undefined}
                  {...bindTap(() => onOpenMovePool?.(acc))}
                >
                  Move pool
                </button>
              )}
              {acc.isDisabled && onEnableAccount && (
                <button
                  type="button"
                  {...stylex.props(styles.miniEnableBtn)}
                  disabled={isTransferBusy}
                  {...bindTap(() => onEnableAccount(acc.id))}
                  title={isTransferBusy ? 'Account is busy moving files' : 'Include in storage pool'}
                >
                  Enable
                </button>
              )}
              {acc.authorized && !acc.isDisabled && onDisableAccount && (
                <button
                  type="button"
                  {...stylex.props(styles.miniSyncBtn)}
                  disabled={isTransferBusy}
                  title={
                    isTransferBusy ? 'Account is busy moving files' : 'Exclude from storage pool'
                  }
                  {...bindTap(() => onDisableAccount(acc))}
                >
                  Disable
                </button>
              )}
              {onRemoveAccount && (
                <button
                  type="button"
                  {...stylex.props(styles.miniDangerBtn)}
                  disabled={isTransferBusy}
                  title={isTransferBusy ? 'Account is busy moving files' : undefined}
                  {...bindTap(() => onRemoveAccount(acc))}
                >
                  Remove
                </button>
              )}
            </div>
          </div>
          )}

          {isBreached && hasPoolFiles && (
            <div {...stylex.props(styles.breachNotice)}>
              {SAFETY_BUFFER_LABEL} buffer breached ({driveUsedDisplay}).
            </div>
          )}
        </>
      )}
    </>
  );

  if (isSelectionMode) {
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={isSelected}
        aria-label={`Select ${acc.displayName || acc.id}`}
        aria-describedby={describedByIds}
        onMouseDown={(e) => {
          if (e.shiftKey) {
            e.preventDefault();
          }
        }}
        onClick={(e) => {
          const selection = window.getSelection();
          if (
            selection &&
            !selection.isCollapsed &&
            selection.anchorNode &&
            e.currentTarget.contains(selection.anchorNode)
          ) {
            return;
          }
          onToggleSelect?.(acc.id, e.shiftKey);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === 'Tab') {
            return;
          }
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            onToggleSelect?.(acc.id, e.shiftKey);
            return;
          }
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
            e.preventDefault();
          }
          e.stopPropagation();
        }}
        {...stylex.props(
          styles.accountCard,
          styles.accountCardSelectable,
          isFiltered && styles.accountCardFiltered,
          isSelected && styles.accountCardSelected
        )}
      >
        {cardContent}
      </button>
    );
  }

  return (
    <div {...stylex.props(styles.accountCard, isFiltered && styles.accountCardFiltered)}>
      {cardContent}
    </div>
  );
}
