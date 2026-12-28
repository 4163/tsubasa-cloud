import React, { useEffect, useId, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';
import { IconCheck, IconAlertTriangle } from '../../primitives/Icons.js';
import { formatBytes } from '../../utils/format.js';
import { useMediaQuery } from '../../hooks/useBeforeUnload.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import { isDriveSelectable, type EmptyShareAccount } from './useShareWizard.js';

function getDriveStatusBadge(
  acc: EmptyShareAccount
): { label: string; tone: 'danger' | 'neutral' } | null {
  if (acc.isDisabled) return { label: 'Disabled', tone: 'danger' };
  if (!acc.authorized) return { label: 'Re-auth needed', tone: 'danger' };
  if (acc.syncState === 'error') return { label: 'Sync error', tone: 'danger' };
  if (acc.currentPoolIsShare) return { label: 'Already in share pool', tone: 'neutral' };
  return null;
}

export function getShareAccountLabel(
  displayName: string | null | undefined,
  email: string,
  fallbackId: string
): string {
  return displayName && displayName !== email ? displayName : fallbackId;
}

const styles = stylex.create({
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  sectionHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  sectionLabel: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.secondaryText,
  },
  allocationPrompt: {
    margin: 0,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    color: colors.primaryText,
    lineHeight: typography.lineHeightBody,
    fontVariantNumeric: 'tabular-nums',
  },
  meterBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    backgroundColor: 'transparent',
  },
  meterTextRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  meterValue: {
    fontFamily: typography.fontFamilyMono,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  meterTrack: {
    width: '100%',
    height: spacing.space2,
    borderRadius: radius.pill,
    backgroundColor: colors.progressTrack,
    overflow: 'hidden',
  },
  meterFill: {
    height: '100%',
    borderRadius: radius.pill,
    backgroundColor: colors.accentGold,
    transition: motion.transitionFast,
  },
  autoSelectBtn: {
    height: '26px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.surface,
    color: colors.primaryText,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    flexShrink: 0,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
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
  driveSelectionArea: {
    height: {
      default: layout.shareDriveListMaxHeight,
      '@media (pointer: coarse)': layout.shareDriveListMaxHeightCoarse,
      '@media (max-width: 768px)': {
        default: layout.shareDriveListMaxHeight,
        '@media (pointer: coarse)': 'min(48dvh, 420px)',
      },
    },
    display: 'flex',
    flexDirection: 'column',
  },
  driveListContainer: {
    flex: 1,
    minHeight: layout.mobileTouchTarget,
    overflowY: 'auto',
    backgroundColor: 'transparent',
    borderRadius: radius.none,
    padding: spacing.space0,
    position: 'relative',
    boxSizing: 'border-box',
    outline: 'none',
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  virtualTrack: {
    width: '100%',
    position: 'relative',
  },
  driveRow: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.none,
    boxSizing: 'border-box',
    cursor: 'pointer',
    backgroundColor: 'transparent',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    textAlign: 'left',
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
      minHeight: layout.mobileTouchTarget,
    },
  },
  driveRowSelected: {
    backgroundColor: colors.selectionBg,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.selectionBg,
      },
    },
  },
  rowLast: {
    borderBottomWidth: '0px',
  },
  driveRowDisabled: {
    opacity: 0.55,
    cursor: 'not-allowed',
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: 'transparent',
      },
    },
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
  },
  driveInfoCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    minWidth: 0,
    flex: 1,
  },
  driveTopLine: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
  },
  driveName: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  driveSubLine: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
      rowGap: '2px',
    },
  },
  driveEmail: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  driveMetaSep: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    flexShrink: 0,
  },
  drivePoolMeta: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flexShrink: 0,
    maxWidth: '140px',
  },
  driveNeutralStatus: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBody,
    color: colors.secondaryText,
    flexShrink: 0,
  },
  driveStatusBadge: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    color: colors.dangerTextOnSurface,
    backgroundColor: colors.dangerSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    borderRadius: radius.compact,
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    flexShrink: 0,
  },
  driveHeadroom: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
    color: colors.primaryText,
    flexShrink: 0,
  },
  emptyDriveNotice: {
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: 'transparent',
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    lineHeight: typography.lineHeightBody,
  },
  dangerBanner: {
    padding: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.dangerSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    flexShrink: 0,
  },
  dangerBannerLiveWrap: {
    flexShrink: 0,
    marginTop: spacing.space2,
  },
  dangerBannerHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    color: colors.dangerTextOnSurface,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    fontFamily: typography.fontFamilyBody,
  },
  dangerBannerText: {
    margin: 0,
    fontSize: typography.fontSizeMeta,
    color: colors.dangerTextOnSurface,
    lineHeight: typography.lineHeightBody,
    fontVariantNumeric: 'tabular-nums',
    overflowWrap: 'anywhere',
  },
});

export interface ShareDrivePickerProps {
  enabled: boolean;
  emptyAccounts: EmptyShareAccount[];
  eligibleCount: number;
  selectedAccountIds: string[];
  activeDriveIndex: number;
  setActiveDriveIndex: React.Dispatch<React.SetStateAction<number>>;
  neededBytes: number;
  selectedHeadroomBytes: number;
  meterPercent: number;
  isSubmitting: boolean;
  selectionInsufficientReason: string | null;
  onToggleAccount: (acc: EmptyShareAccount) => void;
  onAutoSelect: () => void;
}

export function ShareDrivePicker({
  enabled,
  emptyAccounts,
  eligibleCount,
  selectedAccountIds,
  activeDriveIndex,
  setActiveDriveIndex,
  neededBytes,
  selectedHeadroomBytes,
  meterPercent,
  isSubmitting,
  selectionInsufficientReason,
  onToggleAccount,
  onAutoSelect,
}: ShareDrivePickerProps) {
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const isMobileViewport = useMediaQuery('(max-width: 768px)');
  const tap = useTapActivation(enabled ? 'open' : null);
  const driveOptionIdPrefix = useId();
  const driveListRef = useRef<HTMLDivElement | null>(null);
  const driveRowHeight = isMobileViewport && isCoarsePointer ? 72 : isCoarsePointer ? 58 : 50;

  const driveVirtualizer = useVirtualizer({
    count: emptyAccounts.length,
    getScrollElement: () => driveListRef.current,
    estimateSize: () => driveRowHeight,
    overscan: 5,
  });

  useEffect(() => {
    driveVirtualizer.measure();
  }, [driveRowHeight, driveVirtualizer]);

  useScrollableKeyboardNav({
    scrollRef: driveListRef,
    enabled: enabled && emptyAccounts.length > 0,
  });

  const activeDriveAccount = emptyAccounts[activeDriveIndex];
  const activeDescendantId = activeDriveAccount
    ? `${driveOptionIdPrefix}-${activeDriveAccount.id}`
    : undefined;

  const handleDriveListboxKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (emptyAccounts.length === 0) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;

    const pageStep = Math.max(
      1,
      Math.floor((driveListRef.current?.clientHeight ?? 0) / driveRowHeight) || 4
    );

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = Math.min(emptyAccounts.length - 1, activeDriveIndex + 1);
      setActiveDriveIndex(nextIdx);
      driveVirtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const nextIdx = Math.max(0, activeDriveIndex - 1);
      setActiveDriveIndex(nextIdx);
      driveVirtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      const nextIdx = Math.min(emptyAccounts.length - 1, activeDriveIndex + pageStep);
      setActiveDriveIndex(nextIdx);
      driveVirtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      const nextIdx = Math.max(0, activeDriveIndex - pageStep);
      setActiveDriveIndex(nextIdx);
      driveVirtualizer.scrollToIndex(nextIdx, { align: 'auto' });
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveDriveIndex(0);
      driveVirtualizer.scrollToIndex(0, { align: 'auto' });
    } else if (e.key === 'End') {
      e.preventDefault();
      const lastIdx = emptyAccounts.length - 1;
      setActiveDriveIndex(lastIdx);
      driveVirtualizer.scrollToIndex(lastIdx, { align: 'auto' });
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      const acc = emptyAccounts[activeDriveIndex];
      if (acc) {
        onToggleAccount(acc);
      }
    }
  };

  return (
    <div {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.sectionHeaderRow)}>
        <span {...stylex.props(styles.sectionLabel)}>Share Pool allocation</span>
        <button
          type="button"
          {...stylex.props(styles.autoSelectBtn)}
          {...tap(onAutoSelect)}
          disabled={eligibleCount === 0 || isSubmitting}
        >
          Auto-select
        </button>
      </div>

      <p {...stylex.props(styles.allocationPrompt)}>
        Share Pool size of {formatBytes(neededBytes)} is needed. Please select empty
        drive(s) to use for the Share Pool.
      </p>

      <div {...stylex.props(styles.meterBlock)}>
        <div {...stylex.props(styles.meterTextRow)}>
          <span>
            Selected headroom:{' '}
            <span {...stylex.props(styles.meterValue)}>
              {formatBytes(selectedHeadroomBytes)}
            </span>
          </span>
          <span>
            Needed:{' '}
            <span {...stylex.props(styles.meterValue)}>
              {formatBytes(neededBytes)}
            </span>
          </span>
        </div>
        <div {...stylex.props(styles.meterTrack)}>
          <div
            {...stylex.props(styles.meterFill)}
            style={{ width: `${meterPercent}%` }}
          />
        </div>
      </div>

      {emptyAccounts.length === 0 ? (
        <div {...stylex.props(styles.emptyDriveNotice)}>
          No empty drives found across your pools. Remove files from an account or add a
          new Google Drive account to expand the Share Pool.
        </div>
      ) : (
        <div {...stylex.props(styles.driveSelectionArea)}>
          <div
            ref={driveListRef}
            role="listbox"
            aria-multiselectable="true"
            aria-label="Select empty drives for Share Pool"
            aria-activedescendant={activeDescendantId}
            tabIndex={0}
            onKeyDown={handleDriveListboxKeyDown}
            {...stylex.props(styles.driveListContainer)}
          >
            <div
              {...stylex.props(styles.virtualTrack)}
              style={{ height: `${driveVirtualizer.getTotalSize()}px` }}
            >
              {driveVirtualizer.getVirtualItems().map((virtualRow) => {
                const acc = emptyAccounts[virtualRow.index];
                if (!acc) return null;
                const selectable = isDriveSelectable(acc);
                const isSelected = selectedAccountIds.includes(acc.id);
                const statusBadge = getDriveStatusBadge(acc);

                return (
                  <div
                    key={acc.id}
                    id={`${driveOptionIdPrefix}-${acc.id}`}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={!selectable || isSubmitting}
                    {...tap<HTMLDivElement>(() => {
                      setActiveDriveIndex(virtualRow.index);
                      onToggleAccount(acc);
                    })}
                    {...stylex.props(
                      styles.driveRow,
                      isSelected && styles.driveRowSelected,
                      (!selectable || isSubmitting) && styles.driveRowDisabled,
                      virtualRow.index === emptyAccounts.length - 1 && styles.rowLast
                    )}
                    style={{
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <span
                      {...stylex.props(
                        styles.checkbox,
                        isSelected && styles.checkboxChecked
                      )}
                    >
                      {isSelected && <IconCheck size={12} />}
                    </span>
                    <div {...stylex.props(styles.driveInfoCol)}>
                      <div {...stylex.props(styles.driveTopLine)}>
                        <span {...stylex.props(styles.driveName)} onMouseEnter={syncOverflowTitle}>
                          {getShareAccountLabel(acc.displayName, acc.email, acc.id)}
                        </span>
                      </div>
                      <div {...stylex.props(styles.driveSubLine)}>
                        <span {...stylex.props(styles.driveEmail)} onMouseEnter={syncOverflowTitle}>
                          {acc.email}
                        </span>
                        <span {...stylex.props(styles.driveMetaSep)} aria-hidden="true">
                          ·
                        </span>
                        {!acc.currentPoolIsShare && (
                          <span {...stylex.props(styles.drivePoolMeta)} onMouseEnter={syncOverflowTitle}>
                            {acc.currentPoolName}
                          </span>
                        )}
                        {statusBadge && (
                          <span
                            {...stylex.props(
                              statusBadge.tone === 'danger'
                                ? styles.driveStatusBadge
                                : styles.driveNeutralStatus
                            )}
                          >
                            {statusBadge.label}
                          </span>
                        )}
                      </div>
                    </div>
                    <span {...stylex.props(styles.driveHeadroom)}>
                      {formatBytes(acc.headroomBytes)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div
            role="status"
            aria-live="polite"
            {...stylex.props(
              selectionInsufficientReason !== null && styles.dangerBannerLiveWrap
            )}
          >
            {selectionInsufficientReason && (
              <div {...stylex.props(styles.dangerBanner)}>
                <div {...stylex.props(styles.dangerBannerHeader)}>
                  <IconAlertTriangle size={15} />
                  <span>Selection insufficient</span>
                </div>
                <p {...stylex.props(styles.dangerBannerText)}>
                  {selectionInsufficientReason}
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
