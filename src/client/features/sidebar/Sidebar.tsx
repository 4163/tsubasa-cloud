import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';
import { IconFolder, IconTrash, IconPlus, IconAlertTriangle, IconClose } from '../../primitives/Icons.js';
import { EmailToggle } from '../../primitives/RedactedEmail.js';
import { accountHasFiles, SidebarAccountCard } from './SidebarAccountCard.js';
import { SidebarPoolSection } from './SidebarPoolSection.js';
import { SidebarAccountSearch } from './SidebarAccountSearch.js';
import { BulkAccountBar } from './BulkAccountBar.js';
import { useAccountSelection } from './useAccountSelection.js';
import type {
  AccountEvacuationBadge,
  BulkAccountActionOutcome,
  SidebarBulkActionCallbacks,
} from './bulkAccountTypes.js';
import { useDialogLifecycle } from '../../hooks/useDialogLifecycle.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { sortPools } from '../../utils/format.js';
import { useMediaQuery } from '../../hooks/useBeforeUnload.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import { rejectInvalidInternalDragOver, parseInternalDropItems, markDropHandled } from '../../utils/virtualPath.js';
import type { LeaseTier } from '../../../shared/lanAccess.js';
import { formatStorageRatio, formatStorageSize } from '../../../shared/storageFormat.js';
import { SAFETY_BUFFER_LABEL } from '../../../shared/storageLimits.js';
import brandLogo from '../../assets/svg-r44.svg';
import type {
  ClusterTransferOverview,
  PoolSummary,
  AccountItem,
} from '../../types.js';

export type {
  AccountEvacuationBadge,
  BulkAccountActionOutcome,
  SidebarBulkActionCallbacks,
};

const nextAccountFilter = { All: 'With files', 'With files': 'Empty', Empty: 'All' } as const;

export interface SidebarProps {
  accounts: AccountItem[];
  tsubasaUsedBytes: number;
  poolHeadroomBytes: number;
  clusterTransfer?: ClusterTransferOverview;
  pools?: PoolSummary[];
  activePoolId?: number;
  onSelectPool?: (poolId: number) => void;
  onCreatePool?: () => void;
  onRenamePoolPrompt?: (pool: PoolSummary) => void;
  onDeletePoolPrompt?: (pool: PoolSummary) => void;
  onOpenMovePool?: (account: AccountItem) => void;
  currentNav: 'files' | 'trash';
  onSelectNav: (nav: 'files' | 'trash') => void;
  onOpenExternalChanges?: (id: string) => void;
  onSyncAccount?: (accountId: string) => void;
  syncingAccountIds?: Set<string>;
  isSyncingAll?: boolean;
  busyTransferAccountIds?: ReadonlySet<string>;
  onImportOAuth?: (file: File) => void;
  onRefreshStorage?: () => void;
  onDisableAccount?: (account: AccountItem) => void;
  onEnableAccount?: (accountId: string) => void;
  onRemoveAccount?: (account: AccountItem) => void;
  isImporting?: boolean;
  isMobileOpen?: boolean;
  isDimmed?: boolean;
  onCloseMobile?: () => void;
  onDropItemsToRoot?: (items: Array<{ kind: 'file' | 'folder'; id: string; name?: string; virtualPath?: string; isTrashed?: boolean }>) => void;
  onDropItemsToTrash?: (items: Array<{ kind: 'file' | 'folder'; id: string; name?: string; virtualPath?: string; isTrashed?: boolean }>) => void;
  onDropExternalToRoot?: (dataTransfer: DataTransfer) => void;
  filteredAccountIds?: Set<string>;
  onToggleAccountFilter?: (accountId: string) => void;
  authUrls?: Record<string, string>;
  authUrlErrors?: Record<string, boolean>;
  desktopOnlyAuthIds?: Record<string, boolean>;
  clientTier?: LeaseTier;
  copiedAuthUrlId?: string | null;
  onCopyAuthUrl?: (accountId: string) => void;
  authorizingAccountId?: string | null;
  onAuthorizeDemoAccount?: (accountId: string) => void;
  sidebarError?: string | null;
  onDismissSidebarError?: () => void;
  bulkActions?: SidebarBulkActionCallbacks;
}

const styles = stylex.create({
  sidebar: {
    width: layout.sidebarWidth,
    height: '100%',
    backgroundColor: colors.surface,
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    overflow: 'hidden',
    flexShrink: 0,
    zIndex: 20,
    contain: 'layout style paint',
  },
  mobileDialog: {
    position: 'fixed',
    inset: {
      default: '0 auto 0 0',
      '@media (pointer: coarse)': 0,
    },
    margin: 0,
    padding: 0,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    width: {
      default: '300px',
      '@media (pointer: coarse)': '100vw',
    },
    maxWidth: {
      default: '85vw',
      '@media (pointer: coarse)': '100vw',
    },
    height: '100dvh',
    maxHeight: '100dvh',
    overflow: 'hidden',
    outline: 'none',
    '::backdrop': {
      backgroundColor: colors.modalBackdrop,
    },
  },
  mobileDialogAside: {
    width: '100%',
    height: '100%',
    backgroundColor: colors.surface,
    borderRightWidth: {
      default: '1px',
      '@media (pointer: coarse)': '0px',
    },
    borderRightStyle: 'solid',
    borderRightColor: colors.border,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    overflow: 'hidden',
  },
  mobileDimScrim: {
    position: 'absolute',
    inset: 0,
    backgroundColor: colors.modalBackdrop,
    pointerEvents: 'none',
    zIndex: 10000,
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: '160ms',
    transitionTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)',
  },
  mobileDimScrimVisible: {
    opacity: 1,
  },
  brandHeader: {
    paddingTop: spacing.space6,
    paddingBottom: spacing.space6,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
      paddingLeft: spacing.space4,
      paddingRight: spacing.space3,
      minHeight: '48px',
      justifyContent: 'center',
      boxSizing: 'border-box',
    },
  },
  brandRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space4,
    '@media (max-width: 768px)': {
      gap: spacing.space3,
    },
  },
  brandLogoContainer: {
    width: '40px',
    height: '40px',
    aspectRatio: '1 / 1',
    borderRadius: radius.pill,
    backgroundColor: colors.accentGold,
    position: 'relative',
    flexShrink: 0,
    '@media (max-width: 768px)': {
      width: '28px',
      height: '28px',
    },
  },
  mobileCloseBtn: {
    marginLeft: 'auto',
    width: '32px',
    height: '32px',
    padding: '0px',
    borderRadius: radius.compact,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    color: colors.secondaryText,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    flexShrink: 0,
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
      transition: motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  brandLogoImage: {
    position: 'absolute',
    bottom: 0,
    left: '50%',
    transform: 'translateX(-50%)',
    width: '100%',
    height: 'auto',
    display: 'block',
    pointerEvents: 'none',
    userSelect: 'none',
  },
  brandTitleGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
  },
  brandTitleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
  },
  brandWordmark: {
    fontFamily: typography.fontFamilyBrand,
    fontSize: typography.fontSizeBrand,
    fontWeight: typography.fontWeightBrand,
    color: colors.primaryText,
    letterSpacing: '0.02em',
    margin: 0,
    lineHeight: '1.2',
  },
  brandVersionBadge: {
    fontFamily: typography.fontFamilyBrand,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightBrand,
    lineHeight: typography.lineHeightBadge,
    letterSpacing: '0.02em',
    color: colors.secondaryText,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    paddingTop: spacing.space1,
    paddingBottom: spacing.space1,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  brandSubtitle: {
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
    lineHeight: '1.3',
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
  navSection: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: '0px',
    paddingRight: '0px',
    display: 'flex',
    flexDirection: 'column',
    gap: '0px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      paddingTop: '0px',
      paddingBottom: '0px',
    },
  },
  navItem: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space4,
    borderRadius: '0px',
    backgroundColor: 'transparent',
    borderTopWidth: '0px',
    borderRightWidth: '0px',
    borderBottomWidth: '0px',
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: '500',
    cursor: 'pointer',
    width: '100%',
    boxSizing: 'border-box',
    textAlign: 'left',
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
      transition: motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (max-width: 768px)': {
      justifyContent: 'center',
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
      paddingLeft: spacing.space3,
      paddingRight: spacing.space3,
      borderLeftWidth: '0px',
      borderBottomWidth: '3px',
      borderBottomStyle: 'solid',
      borderBottomColor: 'transparent',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  navItemActive: {
    backgroundColor: colors.selectionBg,
    color: colors.primaryText,
    fontWeight: typography.fontWeightTitle,
    borderLeftColor: colors.accentGold,
    '@media (max-width: 768px)': {
      borderBottomColor: colors.accentGold,
    },
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.selectionBg,
        color: colors.primaryText,
      },
    },
  },
  navItemDragOver: {
    backgroundColor: colors.brandAccentSurface,
    color: colors.brandAccent,
    borderLeftColor: colors.accentGold,
    '@media (max-width: 768px)': {
      borderBottomColor: colors.accentGold,
    },
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentSurface,
        color: colors.brandAccent,
      },
    },
  },
  navItemDragOverTrash: {
    backgroundColor: colors.dangerSurface,
    color: colors.danger,
    borderLeftColor: colors.danger,
    '@media (max-width: 768px)': {
      borderBottomColor: colors.danger,
    },
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerSurface,
        color: colors.danger,
      },
    },
  },
  navIcon: {
    width: '18px',
    height: '18px',
  },
  sectionHeadingRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    paddingTop: spacing.space4,
    paddingBottom: spacing.space4,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    flexShrink: 0,
    minWidth: 0,
    '@media (max-width: 768px)': {
      position: 'sticky',
      top: 0,
      zIndex: 2,
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
    },
  },
  sectionHeading: {
    flexGrow: 1,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightSection,
    color: colors.dimText,
    textTransform: 'uppercase',
    letterSpacing: '0.02em',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  accountFilterBtn: {
    minWidth: '56px',
    paddingLeft: spacing.space1,
    paddingRight: spacing.space1,
  },
  selectToggleBtn: {
    backgroundColor: 'transparent',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    paddingTop: '1px',
    paddingBottom: '1px',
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
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
        color: colors.primaryText,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minHeight: '36px',
    },
  },
  selectToggleBtnActive: {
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
  addAccountWrapper: {
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    marginBottom: spacing.space2,
  },
  addAccountWrapperMobile: {
    paddingTop: spacing.space3,
  },
  addAccountButton: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    paddingTop: '8px',
    paddingBottom: '8px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.card,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: 'transparent',
    color: colors.primaryText,
    cursor: 'pointer',
    textAlign: 'left',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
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
      outlineOffset: '-2px',
    },
    ':disabled': {
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  addAccountButtonDragOver: {
    backgroundColor: colors.brandAccentSurface,
    borderColor: colors.accentGold,
    borderStyle: 'dashed',
  },
  inlineErrorWrapper: {
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    marginBottom: spacing.space2,
  },
  inlineErrorAlert: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    backgroundColor: colors.dangerSurface,
    color: colors.dangerTextOnSurface,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    boxSizing: 'border-box',
  },
  inlineErrorContent: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    flex: 1,
  },
  inlineErrorIcon: {
    flexShrink: 0,
  },
  inlineErrorText: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.dangerTextOnSurface,
    overflowWrap: 'anywhere',
    minWidth: 0,
    flex: 1,
  },
  inlineErrorEmail: {
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.dangerTextOnSurface,
    whiteSpace: 'normal',
    overflow: 'visible',
    textOverflow: 'clip',
    overflowWrap: 'anywhere',
  },
  inlineErrorDismissBtn: {
    width: '18px',
    height: '18px',
    padding: '0px',
    borderRadius: radius.compact,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    color: colors.dangerTextOnSurface,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
      },
    },
    ':active': {
      backgroundColor: colors.selectionBg,
      color: colors.primaryText,
    },
    cursor: 'pointer',
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    outline: 'none',
    transition: {
      default: motion.transitionFast,
      ':active': motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  addAccountIconCircle: {
    width: '30px',
    height: '30px',
    borderRadius: radius.pill,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: colors.border,
    backgroundColor: 'transparent',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: colors.primaryText,
    transition: motion.transitionFast,
  },
  addAccountIconCircleDragOver: {
    borderColor: colors.accentGold,
    color: colors.accentGold,
  },
  addAccountTextCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flex: 1,
  },
  addAccountLabel: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: '600',
    color: colors.primaryText,
    lineHeight: '1.2',
  },
  addAccountSub: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    color: colors.secondaryText,
    lineHeight: '1.2',
  },
  emptyNotice: {
    fontSize: '11px',
    color: colors.dimText,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    marginBottom: spacing.space2,
  },
  accountsScrollArea: {
    flex: 1,
    overflowY: 'auto',
    paddingTop: spacing.space4,
    scrollPaddingTop: spacing.space4,
    scrollPaddingBottom: spacing.space2,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    outline: 'none',
  },
  mobileUnifiedScrollArea: {
    paddingTop: '0px',
    scrollPaddingTop: spacing.space2,
  },
  mobilePoolNavBlock: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
  },
  accountsList: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    paddingBottom: spacing.space3,
  },
  progressBarContainer: {
    width: '100%',
    height: '4px',
    borderRadius: radius.pill,
    backgroundColor: colors.progressTrack,
    overflow: 'hidden',
  },
  poolProgressBarFill: {
    width: '100%',
    height: '100%',
    backgroundColor: colors.poolGold,
    borderRadius: radius.pill,
    transformOrigin: 'left center',
    transition: 'transform 0.3s ease',
  },
  progressBarBreach: {
    backgroundColor: colors.danger,
  },
  footer: {
    padding: spacing.space4,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
    marginTop: 'auto',
    flexShrink: 0,
    '@media (max-width: 768px)': {
      paddingTop: spacing.space2,
      paddingBottom: spacing.space2,
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
      gap: spacing.space1,
    },
  },
  mobileFooterTopRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    flexWrap: 'wrap',
  },
  footerTitle: {
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightSection,
    color: colors.secondaryText,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
  },
  footerStats: {
    fontSize: typography.fontSizeMeta,
    color: colors.primaryText,
    fontVariantNumeric: 'tabular-nums',
    fontWeight: '600',
  },
  footerHeadroom: {
    fontSize: typography.fontSizeBadge,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  footerTransfer: {
    fontSize: '10px',
    color: colors.dimText,
    fontVariantNumeric: 'tabular-nums',
    paddingTop: '4px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
  },
  hiddenInput: {
    display: 'none',
  },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: '0px',
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: '0px',
  },
  progressScale: (scale: number) => ({
    transform: `scaleX(${scale})`,
  }),
});

const EMAIL_TOKEN_PATTERN = /([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;

function renderSidebarErrorMessage(message: string): React.ReactNode {
  const parts = message.split(EMAIL_TOKEN_PATTERN);
  if (parts.length === 1) return message;
  return parts.map((part, index) => {
    if (!part) return null;
    if (index % 2 === 1) {
      return <EmailToggle key={`${index}-${part}`} email={part} style={styles.inlineErrorEmail} />;
    }
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

export function Sidebar({
  accounts,
  tsubasaUsedBytes,
  poolHeadroomBytes,
  clusterTransfer,
  pools,
  activePoolId = 1,
  onSelectPool,
  onCreatePool,
  onRenamePoolPrompt,
  onDeletePoolPrompt,
  onOpenMovePool,
  currentNav,
  onSelectNav,
  onOpenExternalChanges,
  onSyncAccount,
  syncingAccountIds,
  isSyncingAll = false,
  busyTransferAccountIds,
  onImportOAuth,
  onRefreshStorage,
  onDisableAccount,
  onEnableAccount,
  onRemoveAccount,
  isImporting = false,
  isMobileOpen = false,
  isDimmed = false,
  onCloseMobile,
  onDropItemsToRoot,
  onDropItemsToTrash,
  onDropExternalToRoot,
  filteredAccountIds,
  onToggleAccountFilter,
  authUrls,
  authUrlErrors,
  desktopOnlyAuthIds,
  clientTier = 'desktop-web',
  copiedAuthUrlId,
  onCopyAuthUrl,
  authorizingAccountId,
  onAuthorizeDemoAccount,
  sidebarError,
  onDismissSidebarError,
  bulkActions,
}: SidebarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const accountsScrollRef = useRef<HTMLDivElement>(null);
  const mobilePoolNavRef = useRef<HTMLDivElement>(null);
  const selectToggleRef = useRef<HTMLButtonElement>(null);
  const [dragOverNav, setDragOverNav] = useState<'files' | 'trash' | null>(null);
  const [isDragOverOAuth, setIsDragOverOAuth] = useState(false);
  const [accountSearchQuery, setAccountSearchQuery] = useState('');
  const [accountFilter, setAccountFilter] = useState<keyof typeof nextAccountFilter>('All');
  const operationAnnouncement = bulkActions?.operationAnnouncement ?? null;
  const acknowledgeOperationAnnouncement = bulkActions?.acknowledgeOperationAnnouncement;
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [mobileFallbackAnnouncement, setMobileFallbackAnnouncement] = useState('');
  const lastAnnouncementSeqRef = useRef<number | null>(null);
  const isMobileViewport = useMediaQuery('(max-width: 768px)');
  const bindTap = useTapActivation(activePoolId);

  useEffect(() => {
    setAccountSearchQuery('');
    setAccountFilter('All');
  }, [activePoolId]);

  useEffect(() => {
    if (accounts.length === 0) {
      setAccountSearchQuery('');
      setAccountFilter('All');
    }
  }, [accounts.length]);

  useEffect(() => {
    const scroller = accountsScrollRef.current;
    if (!scroller) return;
    if (isMobileViewport && accountSearchQuery.trim().length > 0) {
      scroller.scrollTop = mobilePoolNavRef.current?.offsetHeight ?? 0;
      return;
    }
    scroller.scrollTop = 0;
  }, [accountSearchQuery, accountFilter, isMobileViewport]);

  const indexedAccounts = useMemo(
    () => accounts.map((account, originalIndex) => ({ account, originalIndex })),
    [accounts]
  );

  const normalizedSearchQuery = accountSearchQuery.trim().toLowerCase();
  const filteredIndexedAccounts = useMemo(() => {
    if (!normalizedSearchQuery && accountFilter === 'All') return indexedAccounts;
    return indexedAccounts.filter(({ account }) => {
      if (accountFilter !== 'All' && accountHasFiles(account) !== (accountFilter === 'With files')) return false;
      if (!normalizedSearchQuery) return true;
      const displayName = account.displayName?.toLowerCase() ?? '';
      const email = account.email?.toLowerCase() ?? '';
      if (displayName.includes(normalizedSearchQuery) || email.includes(normalizedSearchQuery)) {
        return true;
      }
      const isFallbackId =
        !account.displayName ||
        account.displayName === account.id ||
        !account.email ||
        account.email === account.id;
      return isFallbackId && account.id.toLowerCase().includes(normalizedSearchQuery);
    });
  }, [indexedAccounts, normalizedSearchQuery, accountFilter]);

  const visibleAccountIds = useMemo(
    () => filteredIndexedAccounts.map(({ account }) => account.id),
    [filteredIndexedAccounts]
  );

  const {
    isSelectionMode,
    selectedIds: selectedAccountIds,
    selectedAccounts,
    hiddenSelectedIds,
    allVisibleSelected,
    exitSelectionMode,
    toggleSelectionMode,
    toggleAccount,
    selectVisible,
    handleBulkSettled,
  } = useAccountSelection({
    accounts,
    activePoolId,
    visibleAccountIds,
  });

  const handlePreserveSidebarFocus = useCallback(() => {
    selectToggleRef.current?.focus();
  }, []);

  const handleExitSelectionMode = useCallback(() => {
    exitSelectionMode();
    selectToggleRef.current?.focus();
  }, [exitSelectionMode]);

  const handleClearAccountSearch = useCallback(() => {
    setAccountSearchQuery('');
  }, []);

  const handleSidebarKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.nativeEvent.isComposing || e.key !== 'Escape') return;
      if (accountSearchQuery.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setAccountSearchQuery('');
        return;
      }
      if (isSelectionMode) {
        e.preventDefault();
        e.stopPropagation();
        handleExitSelectionMode();
      }
    },
    [accountSearchQuery, isSelectionMode, handleExitSelectionMode]
  );

  const handleSearchEscapeKey = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (isSelectionMode) {
        e.preventDefault();
        e.stopPropagation();
        handleExitSelectionMode();
      }
    },
    [isSelectionMode, handleExitSelectionMode]
  );

  useScrollableKeyboardNav({
    scrollRef: accountsScrollRef,
    enabled: !isMobileViewport || isMobileOpen,
    scope: isMobileViewport ? 'dialog' : 'container',
  });
  const handleMobileDialogCloseCallback = useCallback(() => {
    onCloseMobile?.();
  }, [onCloseMobile]);

  const {
    dialogRef: mobileDialogRef,
    requestClose: requestMobileClose,
    handleCancel: handleMobileDialogCancel,
    handleClose: handleMobileDialogClose,
    handlePointerDown: handleMobileDialogPointerDown,
    handlePointerUp: handleMobileDialogPointerUp,
  } = useDialogLifecycle({
    isOpen: isMobileViewport && isMobileOpen,
    onClose: handleMobileDialogCloseCallback,
    skipExitAnimation: !isMobileViewport,
    requireTargetSelfForBackdrop: false,
  });

  useEffect(() => {
    if (!operationAnnouncement) return;
    if (operationAnnouncement.sequence === lastAnnouncementSeqRef.current) return;

    const deliver = () => {
      if (lastAnnouncementSeqRef.current === operationAnnouncement.sequence) return;
      lastAnnouncementSeqRef.current = operationAnnouncement.sequence;
      if (isMobileViewport && !mobileDialogRef.current?.open) {
        setMobileFallbackAnnouncement(operationAnnouncement.text);
        setLiveAnnouncement('');
      } else {
        setLiveAnnouncement(operationAnnouncement.text);
        setMobileFallbackAnnouncement('');
      }
      acknowledgeOperationAnnouncement?.(operationAnnouncement.sequence);
    };

    const hasBlockingDialog = () =>
      Boolean(
        document.querySelector(
          'dialog[data-tsubasa-dialog="modal"][open], dialog[data-tsubasa-dialog="drawer-sheet"][open]'
        )
      );

    if (!hasBlockingDialog()) {
      deliver();
      return;
    }

    const observer = new MutationObserver(() => {
      if (hasBlockingDialog()) return;
      observer.disconnect();
      deliver();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => observer.disconnect();
  }, [operationAnnouncement, acknowledgeOperationAnnouncement, isMobileViewport, mobileDialogRef]);

  useEffect(() => {
    const handleDragEnd = () => {
      setDragOverNav(null);
      setIsDragOverOAuth(false);
    };
    const handleWindowDragLeave = (e: DragEvent) => {
      if (
        !e.relatedTarget ||
        e.clientX <= 0 ||
        e.clientY <= 0 ||
        e.clientX >= window.innerWidth ||
        e.clientY >= window.innerHeight
      ) {
        setDragOverNav(null);
        setIsDragOverOAuth(false);
      }
    };
    window.addEventListener('dragend', handleDragEnd);
    window.addEventListener('dragleave', handleWindowDragLeave);
    return () => {
      window.removeEventListener('dragend', handleDragEnd);
      window.removeEventListener('dragleave', handleWindowDragLeave);
    };
  }, []);

  const handleSidebarDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!onImportOAuth) return;
    if (e.dataTransfer?.types?.includes('application/x-tsubasa-items')) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = isImporting ? 'none' : 'copy';
    if (isImporting || isDragOverOAuth) return;
    setIsDragOverOAuth(true);
    accountsScrollRef.current?.scrollTo({
      top: 0,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  };

  const handleSidebarDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOverOAuth(false);
    }
  };

  const handleSidebarDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!onImportOAuth) return;
    if (e.dataTransfer?.types?.includes('application/x-tsubasa-items')) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.stopPropagation();
    markDropHandled(e);
    setIsDragOverOAuth(false);
    if (isImporting) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onDismissSidebarError?.();
      onImportOAuth(file);
    }
  };

  const handleImportClick = () => {
    if (isImporting) return;
    onDismissSidebarError?.();
    if (__DEMO_MODE__ && onImportOAuth) {
      onImportOAuth(new File([], 'demo-oauth.json', { type: 'application/json' }));
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && onImportOAuth) {
      onImportOAuth(file);
    }
    e.target.value = '';
  };

  const authorizedAccounts = accounts.filter((a) => a.authorized);
  const authorizedCount = authorizedAccounts.length;

  const poolCapacityBytes = tsubasaUsedBytes + poolHeadroomBytes;
  const tsubasaUsedDisplay = formatStorageSize(tsubasaUsedBytes);
  const poolCapacityDisplay = formatStorageSize(poolCapacityBytes);
  const poolHeadroomDisplay = formatStorageSize(poolHeadroomBytes);

  const poolPercentage = poolCapacityBytes > 0
    ? Math.min(100, Math.round((tsubasaUsedBytes / poolCapacityBytes) * 100))
    : 0;

  const sortedPools = useMemo(() => (pools ? sortPools(pools) : []), [pools]);
  const activePool = sortedPools.find((p) => p.id === activePoolId) || sortedPools[0];

  const poolSectionNode = (
    <SidebarPoolSection
      sortedPools={sortedPools}
      activePool={activePool}
      activePoolId={activePoolId}
      onSelectPool={onSelectPool}
      onCreatePool={onCreatePool}
      onRenamePoolPrompt={onRenamePoolPrompt}
      onDeletePoolPrompt={onDeletePoolPrompt}
    />
  );

  const navSectionNode = (
    <nav aria-label="Main Navigation" {...stylex.props(styles.navSection)}>
      <button
        type="button"
        data-drop-path={!activePool?.isSharePool ? '/' : undefined}
        {...stylex.props(
          styles.navItem,
          currentNav === 'files' && styles.navItemActive,
          dragOverNav === 'files' && styles.navItemDragOver
        )}
        {...bindTap(() => onSelectNav('files'), { pressInOnly: true })}
        onDragOver={(e) => {
          if (activePool?.isSharePool) return;
          if (rejectInvalidInternalDragOver(e, '/', () => setDragOverNav((prev) => (prev === 'files' ? null : prev)))) return;
          const hasItems = e.dataTransfer?.types?.includes('application/x-tsubasa-items');
          const hasFiles = e.dataTransfer?.types?.includes('Files');
          if (hasItems || hasFiles) {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = hasItems ? 'move' : 'copy';
            setDragOverNav('files');
            setIsDragOverOAuth(false);
          }
        }}
        onDragLeave={(e) => {
          if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOverNav((prev) => (prev === 'files' ? null : prev));
          }
        }}
        onDrop={(e) => {
          if (activePool?.isSharePool) return;
          e.preventDefault();
          e.stopPropagation();
          markDropHandled(e);
          setDragOverNav(null);
          if (e.dataTransfer.types.includes('application/x-tsubasa-items')) {
            const parsed = parseInternalDropItems(e, '/');
            if (parsed) {
              onDropItemsToRoot?.(parsed);
            }
            return;
          } else if (e.dataTransfer.types.includes('Files') && e.dataTransfer.files.length > 0) {
            onDropExternalToRoot?.(e.dataTransfer);
          }
        }}
      >
        <IconFolder {...stylex.props(styles.navIcon)} />
        All files
      </button>

      <button
        type="button"
        data-drop-trash={currentNav !== 'trash' ? 'true' : undefined}
        {...stylex.props(
          styles.navItem,
          currentNav === 'trash' && styles.navItemActive,
          dragOverNav === 'trash' && styles.navItemDragOverTrash
        )}
        {...bindTap(() => onSelectNav('trash'), { pressInOnly: true })}
        onDragOver={(e) => {
          if (currentNav !== 'trash' && e.dataTransfer?.types?.includes('application/x-tsubasa-items')) {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            setDragOverNav('trash');
          }
        }}
        onDragLeave={(e) => {
          if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOverNav((prev) => (prev === 'trash' ? null : prev));
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          markDropHandled(e);
          setDragOverNav(null);
          if (currentNav !== 'trash' && e.dataTransfer.types.includes('application/x-tsubasa-items')) {
            try {
              const raw = e.dataTransfer.getData('application/x-tsubasa-items');
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed) && parsed.length > 0) {
                onDropItemsToTrash?.(parsed);
              }
            } catch {}
          }
        }}
      >
        <IconTrash {...stylex.props(styles.navIcon)} />
        Trash
      </button>
    </nav>
  );

  const sectionHeadingNode = (
    <div {...stylex.props(styles.sectionHeadingRow)}>
      <div {...stylex.props(styles.sectionHeading)}>
        Connected accounts ({authorizedCount})
      </div>
      {accounts.length > 0 && (
        <button
          type="button"
          aria-label={`Filter accounts by Tsubasa files: ${accountFilter}`}
          {...bindTap(() => setAccountFilter(current => nextAccountFilter[current]), { pressInOnly: true })}
          {...stylex.props(
            styles.selectToggleBtn,
            styles.accountFilterBtn,
            accountFilter !== 'All' && styles.selectToggleBtnActive
          )}
        >
          {accountFilter}
        </button>
      )}
      {bulkActions && accounts.length > 0 && (
        <button
          ref={selectToggleRef}
          type="button"
          {...bindTap(toggleSelectionMode, { pressInOnly: true })}
          {...stylex.props(
            styles.selectToggleBtn,
            isSelectionMode && styles.selectToggleBtnActive
          )}
        >
          {isSelectionMode ? 'Done' : 'Select'}
        </button>
      )}
    </div>
  );

  const accountsBodyNode = (
    <>
      {onImportOAuth && (
        <div
          {...stylex.props(
            styles.addAccountWrapper,
            isMobileViewport && styles.addAccountWrapperMobile
          )}
        >
          <button
            type="button"
            {...stylex.props(
              styles.addAccountButton,
              isDragOverOAuth && styles.addAccountButtonDragOver
            )}
            onClick={handleImportClick}
            disabled={!__DEMO_MODE__ && isImporting}
          >
            <div
              {...stylex.props(
                styles.addAccountIconCircle,
                isDragOverOAuth && styles.addAccountIconCircleDragOver
              )}
            >
              <IconPlus size={14} strokeWidth={2.5} />
            </div>
            <div {...stylex.props(styles.addAccountTextCol)}>
              <span {...stylex.props(styles.addAccountLabel)}>
                {!__DEMO_MODE__ && isImporting ? 'Inspecting credential...' : 'Add account'}
              </span>
              <span {...stylex.props(styles.addAccountSub)}>
                {isDragOverOAuth
                  ? 'Drop OAuth credentials to import'
                  : __DEMO_MODE__
                    ? 'Click or drop any .json file'
                    : 'Import OAuth credentials'}
              </span>
            </div>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            {...stylex.props(styles.hiddenInput)}
            onChange={handleFileChange}
          />
        </div>
      )}

      {sidebarError && (
        <div {...stylex.props(styles.inlineErrorWrapper)}>
          <div role="alert" {...stylex.props(styles.inlineErrorAlert)}>
            <div {...stylex.props(styles.inlineErrorContent)}>
              <IconAlertTriangle size={13} {...stylex.props(styles.inlineErrorIcon)} />
              <span {...stylex.props(styles.inlineErrorText)}>
                {renderSidebarErrorMessage(sidebarError)}
              </span>
            </div>
            {onDismissSidebarError && (
              <button
                type="button"
                aria-label="Dismiss sidebar error"
                title="Dismiss"
                {...bindTap(onDismissSidebarError)}
                {...stylex.props(styles.inlineErrorDismissBtn)}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {accounts.length === 0 && (
        <div {...stylex.props(styles.emptyNotice)}>
          No accounts connected yet. Add an account to begin pooling storage.
        </div>
      )}

      {accounts.length > 0 && filteredIndexedAccounts.length === 0 && (
        <div role="status" {...stylex.props(styles.emptyNotice)}>
          No matching accounts
        </div>
      )}

      <div {...stylex.props(styles.accountsList)}>
        {filteredIndexedAccounts.map(({ account: acc, originalIndex }) => {
          const evacuationBadge = bulkActions?.evacuationBadgesByAccountId?.get(acc.id);
          return (
            <SidebarAccountCard
              key={acc.id}
              account={acc}
              index={originalIndex}
              isFiltered={Boolean(filteredAccountIds?.has(acc.id))}
              canMovePool={Boolean(pools && pools.length > 1)}
              isSharePool={Boolean(activePool?.isSharePool)}
              isSelectionMode={isSelectionMode && Boolean(bulkActions)}
              isSelected={selectedAccountIds.has(acc.id)}
              onToggleSelect={toggleAccount}
              evacuationBadge={evacuationBadge}
              onResumeEvacuationJob={bulkActions?.onResumeEvacuationJob}
              isResumingEvacuation={Boolean(
                evacuationBadge && bulkActions?.resumingJobIds?.has(evacuationBadge.jobId)
              )}
              authUrl={authUrls?.[acc.id]}
              hasAuthUrlError={authUrlErrors?.[acc.id]}
              authUrlDesktopOnly={Boolean(desktopOnlyAuthIds?.[acc.id])}
              clientTier={clientTier}
              isAuthUrlCopied={copiedAuthUrlId === acc.id}
              onCopyAuthUrl={onCopyAuthUrl}
              isAuthorizing={authorizingAccountId === acc.id}
              onAuthorizeDemoAccount={onAuthorizeDemoAccount}
              onToggleAccountFilter={onToggleAccountFilter}
              onRefreshStorage={onRefreshStorage}
              onSyncAccount={onSyncAccount}
              isSyncingAccount={Boolean(syncingAccountIds?.has(acc.id))}
              isSyncDisabled={Boolean(isSyncingAll)}
              isTransferBusy={Boolean(busyTransferAccountIds?.has(acc.id))}
              onOpenExternalChanges={onOpenExternalChanges}
              onOpenMovePool={onOpenMovePool}
              onEnableAccount={onEnableAccount}
              onDisableAccount={onDisableAccount}
              onRemoveAccount={onRemoveAccount}
            />
          );
        })}
      </div>
    </>
  );

  const transferPct =
    clusterTransfer && clusterTransfer.totalUploadedBytes24h > 0
      ? Math.round((clusterTransfer.totalUploadedBytes24h / clusterTransfer.dailyUploadLimitBytes) * 100)
      : 0;

  const footerNode = (
    <div {...stylex.props(styles.footer)}>
      {isMobileViewport ? (
        <>
          <div {...stylex.props(styles.mobileFooterTopRow)}>
            <div {...stylex.props(styles.footerTitle)}>Pooled storage</div>
            <div {...stylex.props(styles.footerStats)}>
              {tsubasaUsedDisplay} / {poolCapacityDisplay} ({poolPercentage}%)
            </div>
          </div>
          <div {...stylex.props(styles.progressBarContainer)}>
            <div
              {...stylex.props(
                styles.poolProgressBarFill,
                poolPercentage >= 100 && styles.progressBarBreach,
                styles.progressScale(Math.min(100, Math.max(0, poolPercentage)) / 100)
              )}
            />
          </div>
          <div {...stylex.props(styles.footerHeadroom)}>
            {poolHeadroomDisplay} free · {authorizedCount}{' '}
            {authorizedCount === 1 ? 'account' : 'accounts'} · {SAFETY_BUFFER_LABEL} reserve
            {clusterTransfer && clusterTransfer.totalUploadedBytes24h > 0
              ? ` · 24h ${transferPct}%`
              : ''}
          </div>
        </>
      ) : (
        <>
          <div {...stylex.props(styles.footerTitle)}>Pooled storage</div>
          <div {...stylex.props(styles.progressBarContainer)}>
            <div
              {...stylex.props(
                styles.poolProgressBarFill,
                poolPercentage >= 100 && styles.progressBarBreach,
                styles.progressScale(Math.min(100, Math.max(0, poolPercentage)) / 100)
              )}
            />
          </div>
          <div {...stylex.props(styles.footerStats)}>
            {tsubasaUsedDisplay} used of {poolCapacityDisplay} ({poolPercentage}%)
          </div>
          <div {...stylex.props(styles.footerHeadroom)}>
            {poolHeadroomDisplay} free across {authorizedCount} {authorizedCount === 1 ? 'account' : 'accounts'} (each account has a safety buffer of {SAFETY_BUFFER_LABEL})
          </div>
          {clusterTransfer && clusterTransfer.totalUploadedBytes24h > 0 && (
            <div {...stylex.props(styles.footerTransfer)}>
              24h cluster transfers: {formatStorageRatio(clusterTransfer.totalUploadedBytes24h, clusterTransfer.dailyUploadLimitBytes, { usedDecimals: 1, totalDecimals: 1, totalGbDecimals: 0 })} ({transferPct}%)
            </div>
          )}
        </>
      )}
    </div>
  );

  const sidebarContent = (
    <>
      <div {...stylex.props(styles.brandHeader)}>
        <div {...stylex.props(styles.brandRow)}>
          <div {...stylex.props(styles.brandLogoContainer)}>
            <img src={brandLogo} alt="Tsubasa" draggable={false} {...stylex.props(styles.brandLogoImage)} />
          </div>
          <div {...stylex.props(styles.brandTitleGroup)}>
            <div {...stylex.props(styles.brandTitleRow)}>
              <h1 {...stylex.props(styles.brandWordmark)}>Tsubasa~</h1>
              <span {...stylex.props(styles.brandVersionBadge)}>v{__APP_VERSION__}</span>
            </div>
            <div {...stylex.props(styles.brandSubtitle)}>Pooled Google Drive Cluster</div>
          </div>
          {isMobileViewport && (
            <button
              type="button"
              {...stylex.props(styles.mobileCloseBtn)}
              {...bindTap(() => requestMobileClose())}
              aria-label="Close navigation drawer"
              title="Close"
            >
              <IconClose size={16} />
            </button>
          )}
        </div>
      </div>

      {isMobileViewport ? (
        <div
          ref={accountsScrollRef}
          tabIndex={-1}
          {...stylex.props(styles.accountsScrollArea, styles.mobileUnifiedScrollArea)}
        >
          <div ref={mobilePoolNavRef} {...stylex.props(styles.mobilePoolNavBlock)}>
            {poolSectionNode}
            {navSectionNode}
          </div>
          {sectionHeadingNode}
          {accountsBodyNode}
        </div>
      ) : (
        <>
          {poolSectionNode}
          {navSectionNode}
          {sectionHeadingNode}
          <div ref={accountsScrollRef} tabIndex={-1} {...stylex.props(styles.accountsScrollArea)}>
            {accountsBodyNode}
          </div>
        </>
      )}

      {isSelectionMode && bulkActions && (
        <BulkAccountBar
          selectedAccounts={selectedAccounts}
          hiddenSelectedIds={hiddenSelectedIds}
          visibleCount={filteredIndexedAccounts.length}
          allVisibleSelected={allVisibleSelected}
          canMovePool={Boolean(pools && pools.length > 1)}
          busyTransferAccountIds={busyTransferAccountIds}
          bulkActions={bulkActions}
          onSelectVisible={selectVisible}
          onSettled={handleBulkSettled}
          onPreserveFocus={handlePreserveSidebarFocus}
        />
      )}

      {accounts.length > 0 && (
        <SidebarAccountSearch
          value={accountSearchQuery}
          onChange={setAccountSearchQuery}
          onClear={handleClearAccountSearch}
          onEscapeKey={handleSearchEscapeKey}
        />
      )}

      {footerNode}

      <div role="status" aria-live="polite" aria-atomic="true" {...stylex.props(styles.srOnly)}>
        {liveAnnouncement}
      </div>
    </>
  );

  if (isMobileViewport) {
    return (
      <>
        <div role="status" aria-live="polite" aria-atomic="true" {...stylex.props(styles.srOnly)}>
          {mobileFallbackAnnouncement}
        </div>
        <dialog
          ref={mobileDialogRef}
          id="mobile-sidebar-dialog"
          data-tsubasa-dialog="drawer-left"
          aria-label="Navigation sidebar"
          onCancel={handleMobileDialogCancel}
          onClose={handleMobileDialogClose}
          onPointerDown={handleMobileDialogPointerDown}
          onPointerUp={handleMobileDialogPointerUp}
          {...stylex.props(styles.mobileDialog)}
        >
          <aside
            onKeyDown={handleSidebarKeyDown}
            onDragOver={handleSidebarDragOver}
            onDragLeave={handleSidebarDragLeave}
            onDrop={handleSidebarDrop}
            {...stylex.props(styles.mobileDialogAside)}
          >
            {sidebarContent}
          </aside>
          <div
            aria-hidden="true"
            {...stylex.props(styles.mobileDimScrim, isDimmed && styles.mobileDimScrimVisible)}
          />
        </dialog>
      </>
    );
  }

  return (
    <aside
      onKeyDown={handleSidebarKeyDown}
      onDragOver={handleSidebarDragOver}
      onDragLeave={handleSidebarDragLeave}
      onDrop={handleSidebarDrop}
      {...stylex.props(styles.sidebar)}
    >
      {sidebarContent}
    </aside>
  );
}

