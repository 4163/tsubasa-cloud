import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, layout, spacing, radius, typography, motion } from '../../tokens.stylex.js';
import { IconAlertTriangle, FileTypeIcon, IconFolderFilled } from '../../primitives/Icons.js';
import { DrawerSectionHeader, DrawerButton, drawerStyles } from '../../primitives/DrawerPrimitives.js';
import { formatBytes } from '../../utils/format.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { MAX_SINGLE_FILE_LABEL, SAFETY_BUFFER_LABEL } from '../../../shared/storageLimits.js';
import type {
  ExternalDiscrepancyItem,
  PathConflictItem,
  DiscrepancyReport,
} from '../../types.js';

export type ExternalChangesDisplayRow =
  | { type: 'overCeiling-header'; key: 'overCeiling-header'; count: number }
  | { type: 'overCeiling-subbar'; key: 'overCeiling-subbar' }
  | { type: 'overCeiling-item'; key: string; item: ExternalDiscrepancyItem }
  | { type: 'conflicts-header'; key: 'conflicts-header'; count: number }
  | {
      type: 'conflicts-subbar';
      key: 'conflicts-subbar';
      conflictCount: number;
      exactDuplicateCount: number;
    }
  | { type: 'conflict-item'; key: string; item: PathConflictItem }
  | { type: 'pool-summary-header'; key: 'pool-summary-header'; count: number }
  | { type: 'pool-summary-card'; key: 'pool-summary-card' }
  | { type: 'unindexed-header'; key: 'unindexed-header'; count: number }
  | { type: 'unindexed-item'; key: string; item: ExternalDiscrepancyItem }
  | { type: 'modified-header'; key: 'modified-header'; count: number }
  | { type: 'modified-item'; key: string; item: ExternalDiscrepancyItem }
  | { type: 'missingRemote-header'; key: 'missingRemote-header'; count: number }
  | { type: 'missingRemote-subbar'; key: 'missingRemote-subbar' }
  | {
      type: 'missingRemote-item';
      key: string;
      item: DiscrepancyReport['missingRemote'][number];
    }
  | { type: 'rebalance-banner'; key: 'rebalance-banner' };

const styles = stylex.create({
  sectionSubBar: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    backgroundColor: colors.surface,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  card: {
    position: 'relative',
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    borderRadius: radius.none,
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
  cardOverCeiling: {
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
  cardConflict: {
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
      backgroundColor: colors.warning,
      pointerEvents: 'none',
      display: 'block',
    },
  },
  batchActionsBar: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexWrap: 'wrap',
  },
  fileIconWrap: {
    width: '16px',
    height: '16px',
    marginTop: '2px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  poolFolderIcon: {
    color: colors.poolGold,
  },
  conflictBadgeExact: {
    display: 'inline-flex',
    alignItems: 'center',
    height: spacing.space7,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccentSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    color: colors.brandAccent,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    flexShrink: 0,
  },
  conflictBadgeDiff: {
    display: 'inline-flex',
    alignItems: 'center',
    height: spacing.space7,
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.warningSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.warningBorder,
    color: colors.warning,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    flexShrink: 0,
  },
  conflictCompareBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
  },
  conflictCompareRow: {
    display: 'grid',
    gridTemplateColumns: {
      default: '72px minmax(0, 1fr) auto',
      '@media (max-width: 768px)': 'minmax(0, 1fr) auto',
    },
    alignItems: 'center',
    gap: spacing.space2,
    rowGap: spacing.space1,
    fontVariantNumeric: 'tabular-nums',
  },
  sameAccountRow: {
    gridTemplateColumns: {
      default: '72px minmax(0, 1fr) auto auto',
      '@media (max-width: 768px)': 'minmax(0, 1fr) auto auto',
    },
  },
  crossAccountDetails: {
    gridColumn: {
      default: '2 / -1',
      '@media (max-width: 768px)': '1 / -1',
    },
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space4,
    flexWrap: 'wrap',
  },
  conflictTimestamp: {
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    overflowWrap: 'anywhere',
    lineHeight: typography.lineHeightBody,
  },
  conflictDriveId: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    whiteSpace: 'nowrap',
    color: colors.secondaryText,
  },
  conflictDriveLink: {
    display: 'inline-flex',
    alignItems: 'center',
    color: colors.brandAccent,
    textDecorationLine: 'none',
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        textDecorationLine: 'underline',
      },
    },
    '@media (pointer: coarse)': {
      minHeight: layout.tableRowActionSizeCoarse,
      ':active': {
        textDecorationLine: 'underline',
      },
    },
  },
  conflictOriginTag: {
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    textTransform: 'uppercase',
    color: colors.secondaryText,
    letterSpacing: '0.02em',
    '@media (max-width: 768px)': {
      gridColumn: '1 / -1',
    },
  },
  conflictAccountEmail: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  conflictSizeText: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.primaryText,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
    flexShrink: 0,
  },
  fileHeaderRow: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.space3,
  },
  fileTitleGroup: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: spacing.space4,
    minWidth: 0,
    flex: 1,
  },
  fileName: {
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  fileMeta: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  cardDesc: {
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    lineHeight: typography.lineHeightBody,
    margin: 0,
  },
  confirmPromptText: {
    fontSize: typography.fontSizeMeta,
    fontWeight: '500',
    color: colors.primaryText,
    lineHeight: typography.lineHeightBody,
    margin: 0,
    fontVariantNumeric: 'tabular-nums',
  },
  actionsRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexWrap: 'wrap',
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
  rebalanceTitle: {
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
  },
  rebalanceBanner: {
    position: 'relative',
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    borderRadius: radius.none,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    backgroundColor: 'transparent',
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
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
      backgroundColor: colors.warning,
      pointerEvents: 'none',
      display: 'block',
    },
  },
});

const conflictDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function ConflictCopyRow({
  label, email, id, timestamp, indexed, sizeBytes, sameAccount,
}: {
  label: string;
  email: string;
  id: string;
  timestamp: string | null;
  indexed?: boolean;
  sizeBytes: number;
  sameAccount: boolean;
}) {
  const date = timestamp ? Date.parse(timestamp) : NaN;
  const shortId = `…${id.slice(-6)}`;
  const details = (
    <>
      <span {...stylex.props(styles.conflictTimestamp)}>
        {Number.isFinite(date) ? `${indexed ? 'Indexed ' : ''}${conflictDate.format(date)}` : 'No date'}
      </span>
      {__DEMO_MODE__ ? (
        <span {...stylex.props(styles.conflictDriveId)} title={id}>{shortId}</span>
      ) : (
        <a
          {...stylex.props(styles.conflictDriveId, styles.conflictDriveLink)}
          href={`https://drive.google.com/file/d/${encodeURIComponent(id)}/view?authuser=${encodeURIComponent(email)}`}
          target="_blank"
          rel="noopener noreferrer"
          title={id}
          aria-label={`View ${label} file in Google Drive, ${email}, ID ${id}`}
        >
          {shortId} ↗
        </a>
      )}
    </>
  );
  return (
    <div {...stylex.props(styles.conflictCompareRow, sameAccount && styles.sameAccountRow)}>
      <span {...stylex.props(styles.conflictOriginTag)}>{label}</span>
      {sameAccount ? details : (
        <span {...stylex.props(styles.conflictAccountEmail)} onMouseEnter={syncOverflowTitle}>
          {email}
        </span>
      )}
      <span {...stylex.props(styles.conflictSizeText)}>{formatBytes(sizeBytes)}</span>
      {!sameAccount && <div {...stylex.props(styles.crossAccountDetails)}>{details}</div>}
    </div>
  );
}

export interface DiscrepancyDisplayRowProps {
  row: ExternalChangesDisplayRow;
  report: DiscrepancyReport | null;
  isLocked: boolean;
  activeActionId: string | null;
  exactDuplicates: PathConflictItem[];
  acceptableItems: ExternalDiscrepancyItem[];
  acceptableBytes: number;
  poolSummaryParts: Array<string | null>;
  confirmingEject: boolean;
  setConfirmingEject: React.Dispatch<React.SetStateAction<boolean>>;
  showIndividualFiles: boolean;
  setShowIndividualFiles: React.Dispatch<React.SetStateAction<boolean>>;
  onAccept: (item: ExternalDiscrepancyItem) => void;
  onBulkResolve: (action: 'accept-all' | 'eject-all') => void;
  onMoveToRoot: (item: ExternalDiscrepancyItem) => void;
  onRemoveMissing: (item: DiscrepancyReport['missingRemote'][number]) => void;
  onAutoRebalance: () => void;
  onResolveConflict: (
    item: PathConflictItem,
    resolution: 'keep_both' | 'replace_existing' | 'deduplicate' | 'eject'
  ) => void;
  onBatchResolveConflicts: (
    items: PathConflictItem[],
    resolution: 'deduplicate' | 'keep_both'
  ) => void;
}

export function DiscrepancyDisplayRow({
  row,
  report,
  isLocked,
  activeActionId,
  exactDuplicates,
  acceptableItems,
  acceptableBytes,
  poolSummaryParts,
  confirmingEject,
  setConfirmingEject,
  showIndividualFiles,
  setShowIndividualFiles,
  onAccept,
  onBulkResolve,
  onMoveToRoot,
  onRemoveMissing,
  onAutoRebalance,
  onResolveConflict,
  onBatchResolveConflicts,
}: DiscrepancyDisplayRowProps) {
  switch (row.type) {
    case 'overCeiling-header':
      return (
        <DrawerSectionHeader
          icon={<IconAlertTriangle size={14} color={colors.danger} />}
          title={`Over-ceiling files (> ${MAX_SINGLE_FILE_LABEL})`}
          count={row.count.toLocaleString()}
        />
      );
    case 'overCeiling-subbar':
      return (
        <div {...stylex.props(styles.sectionSubBar, drawerStyles.insetX)}>
          <p {...stylex.props(styles.cardDesc)}>
            Files over {MAX_SINGLE_FILE_LABEL} exceed the single-file ceiling and cannot be indexed into Tsubasa. Eject them to Drive root to keep them outside the pool folder.
          </p>
        </div>
      );
    case 'overCeiling-item': {
      const { item } = row;
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX, styles.cardOverCeiling)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap)}>
                <FileTypeIcon name={item.name || item.virtualPath} size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {item.name}
                </span>
                <span
                  {...stylex.props(styles.fileVirtualPath)}
                  onMouseEnter={syncOverflowTitle}
                >
                  {item.virtualPath}
                </span>
              </div>
            </div>
            <span {...stylex.props(styles.fileMeta)}>{formatBytes(item.sizeBytes)}</span>
          </div>

          <div {...stylex.props(styles.actionsRow)}>
            <DrawerButton
              variant="danger"
              onClick={() => onMoveToRoot(item)}
              disabled={isLocked}
            >
              Eject to root
            </DrawerButton>
          </div>
        </div>
      );
    }
    case 'conflicts-header':
      return (
        <DrawerSectionHeader
          icon={<IconAlertTriangle size={14} color={colors.warning} />}
          title="Path conflicts"
          count={row.count.toLocaleString()}
        />
      );
    case 'conflicts-subbar': {
      const allUnindexedConflicts =
        (report?.conflicts?.length ?? 0) > 0 &&
        report!.conflicts.every((c) => c.conflictSource === 'unindexed');
      return (
        <div {...stylex.props(styles.sectionSubBar, drawerStyles.insetX)}>
          <p {...stylex.props(styles.cardDesc)}>
            {allUnindexedConflicts
              ? 'Google Drive has separate files sharing the same path in this folder. Trashing a duplicate moves only the extra copy to Google Drive Trash. The other copy stays.'
              : 'These files share a path with another file in this pool or Drive folder. Trashing a duplicate moves only the extra copy to Google Drive Trash. The other copy stays.'}
          </p>
          {row.conflictCount > 1 && report?.conflicts && (
            <div {...stylex.props(styles.batchActionsBar)}>
              {row.exactDuplicateCount > 1 && (
                <DrawerButton
                  variant="primary"
                  onClick={() => onBatchResolveConflicts(exactDuplicates, 'deduplicate')}
                  disabled={isLocked}
                >
                  Trash {row.exactDuplicateCount} duplicates
                </DrawerButton>
              )}
              <DrawerButton
                variant={row.exactDuplicateCount > 1 ? 'secondary' : 'primary'}
                onClick={() => onBatchResolveConflicts(report.conflicts, 'keep_both')}
                disabled={isLocked}
              >
                Keep both for all {row.conflictCount}
              </DrawerButton>
            </div>
          )}
        </div>
      );
    }
    case 'conflict-item': {
      const { item } = row;
      const isUnindexedConflict = item.conflictSource === 'unindexed';
      const existing = item.existingFile;
      const sameAccount = existing.accountEmail === item.accountEmail;
      const indexedTime = existing.updatedAtSource === 'index' ||
        (existing.updatedAtSource === undefined && !isUnindexedConflict);
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX, styles.cardConflict)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap)}>
                <FileTypeIcon name={item.name || item.virtualPath} size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {item.name}
                </span>
                <span {...stylex.props(styles.fileVirtualPath)} onMouseEnter={syncOverflowTitle}>
                  {item.virtualPath}
                </span>
              </div>
            </div>
            <span
              {...stylex.props(
                item.isExactDuplicate ? styles.conflictBadgeExact : styles.conflictBadgeDiff
              )}
            >
              {item.isExactDuplicate ? 'Identical copy' : 'Different version'}
            </span>
          </div>

          <div {...stylex.props(styles.conflictCompareBox)}>
            {sameAccount && (
              <span
                {...stylex.props(styles.conflictAccountEmail, styles.conflictTimestamp)}
                onMouseEnter={syncOverflowTitle}
              >
                Both in {item.accountEmail}
              </span>
            )}
            <ConflictCopyRow
              label={isUnindexedConflict ? (item.isExactDuplicate ? 'Kept' : 'Copy 1') : 'In pool'}
              email={existing.accountEmail}
              id={existing.driveFileId}
              timestamp={existing.updatedAt}
              indexed={indexedTime}
              sizeBytes={existing.sizeBytes}
              sameAccount={sameAccount}
            />
            <ConflictCopyRow
              label={isUnindexedConflict ? (item.isExactDuplicate ? 'Extra' : 'Copy 2') : 'Incoming'}
              email={item.accountEmail}
              id={item.driveFileId}
              timestamp={item.modifiedTime}
              sizeBytes={item.sizeBytes}
              sameAccount={sameAccount}
            />
          </div>

          <div {...stylex.props(styles.actionsRow)}>
            {item.isExactDuplicate ? (
              <>
                <DrawerButton
                  variant="primary"
                  onClick={() => onResolveConflict(item, 'deduplicate')}
                  disabled={isLocked}
                >
                  Trash duplicate
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'keep_both')}
                  disabled={isLocked}
                >
                  Keep both
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'replace_existing')}
                  disabled={isLocked}
                >
                  {isUnindexedConflict ? 'Use extra copy' : 'Use drive copy'}
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'eject')}
                  disabled={isLocked}
                  title="Move to Drive root"
                >
                  Eject
                </DrawerButton>
              </>
            ) : (
              <>
                <DrawerButton
                  variant="primary"
                  onClick={() => onResolveConflict(item, 'keep_both')}
                  disabled={isLocked}
                >
                  Keep both
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'replace_existing')}
                  disabled={isLocked}
                >
                  {isUnindexedConflict ? 'Use copy 2' : 'Replace pool'}
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'deduplicate')}
                  disabled={isLocked}
                >
                  Trash copy
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => onResolveConflict(item, 'eject')}
                  disabled={isLocked}
                  title="Move to Drive root"
                >
                  Eject
                </DrawerButton>
              </>
            )}
          </div>
        </div>
      );
    }
    case 'pool-summary-header':
      return (
        <DrawerSectionHeader
          title="Files added or changed in Google Drive"
          count={row.count.toLocaleString()}
        />
      );
    case 'pool-summary-card':
      if (!report) return null;
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap, styles.poolFolderIcon)}>
                <IconFolderFilled size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {report.poolFolderName}
                </span>
                <span {...stylex.props(styles.fileVirtualPath)}>{poolSummaryParts.join(' · ')}</span>
              </div>
            </div>
            <span {...stylex.props(styles.fileMeta)}>{formatBytes(acceptableBytes)}</span>
          </div>

          {confirmingEject ? (
            <>
              <p {...stylex.props(styles.confirmPromptText)}>
                Move {acceptableItems.length.toLocaleString()} files ({formatBytes(acceptableBytes)}) out of{' '}
                {report.poolFolderName} to Drive root? Files stay in Google Drive.
              </p>
              <div {...stylex.props(styles.actionsRow)}>
                <DrawerButton
                  variant="danger"
                  onClick={() => onBulkResolve('eject-all')}
                  disabled={isLocked}
                >
                  {activeActionId === 'eject-all'
                    ? 'Ejecting...'
                    : `Eject ${acceptableItems.length.toLocaleString()} files`}
                </DrawerButton>
                <DrawerButton
                  variant="secondary"
                  onClick={() => setConfirmingEject(false)}
                  disabled={isLocked}
                >
                  Cancel
                </DrawerButton>
              </div>
            </>
          ) : (
            <div {...stylex.props(styles.actionsRow)}>
              <DrawerButton
                variant="primary"
                onClick={() => onBulkResolve('accept-all')}
                disabled={isLocked}
              >
                {activeActionId === 'accept-all'
                  ? 'Accepting...'
                  : `Accept all ${acceptableItems.length.toLocaleString()} files`}
              </DrawerButton>
              <DrawerButton
                variant="secondary"
                onClick={() => setConfirmingEject(true)}
                disabled={isLocked}
              >
                Eject all to Drive root
              </DrawerButton>
              <DrawerButton
                variant="secondary"
                onClick={() => setShowIndividualFiles((prev) => !prev)}
                disabled={isLocked}
                aria-expanded={showIndividualFiles}
              >
                {showIndividualFiles ? 'Hide individual files' : 'Review individually'}
              </DrawerButton>
            </div>
          )}
        </div>
      );
    case 'unindexed-header':
      return (
        <DrawerSectionHeader
          title="Unindexed files added in Google Drive"
          count={row.count.toLocaleString()}
        />
      );
    case 'unindexed-item': {
      const { item } = row;
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap)}>
                <FileTypeIcon name={item.name || item.virtualPath} size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {item.name}
                </span>
                <span
                  {...stylex.props(styles.fileVirtualPath)}
                  onMouseEnter={syncOverflowTitle}
                >
                  {item.virtualPath}
                </span>
              </div>
            </div>
            <span {...stylex.props(styles.fileMeta)}>{formatBytes(item.sizeBytes)}</span>
          </div>

          <div {...stylex.props(styles.actionsRow)}>
            <DrawerButton
              variant="primary"
              onClick={() => onAccept(item)}
              disabled={isLocked}
            >
              Accept into Tsubasa
            </DrawerButton>
            <DrawerButton
              variant="secondary"
              onClick={() => onMoveToRoot(item)}
              disabled={isLocked}
            >
              Eject to Drive root
            </DrawerButton>
          </div>
        </div>
      );
    }
    case 'modified-header':
      return (
        <DrawerSectionHeader
          title="Modified files"
          count={row.count.toLocaleString()}
        />
      );
    case 'modified-item': {
      const { item } = row;
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap)}>
                <FileTypeIcon name={item.name || item.virtualPath} size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {item.name}
                </span>
                <span
                  {...stylex.props(styles.fileVirtualPath)}
                  onMouseEnter={syncOverflowTitle}
                >
                  {item.virtualPath}
                </span>
              </div>
            </div>
            <span {...stylex.props(styles.fileMeta)}>{formatBytes(item.sizeBytes)}</span>
          </div>

          <div {...stylex.props(styles.actionsRow)}>
            <DrawerButton
              variant="primary"
              onClick={() => onAccept(item)}
              disabled={isLocked}
            >
              Accept update
            </DrawerButton>
          </div>
        </div>
      );
    }
    case 'missingRemote-header':
      return (
        <DrawerSectionHeader
          icon={<IconAlertTriangle size={14} color={colors.warning} />}
          title="Missing or externally moved files"
          count={row.count.toLocaleString()}
        />
      );
    case 'missingRemote-subbar':
      return (
        <div {...stylex.props(styles.sectionSubBar, drawerStyles.insetX)}>
          <p {...stylex.props(styles.cardDesc)}>
            These files were moved outside the Tsubasa folder structure or removed directly in Google Drive.
          </p>
        </div>
      );
    case 'missingRemote-item': {
      const { item } = row;
      const baseName = item.virtualPath.split('/').filter(Boolean).pop() || item.virtualPath;
      return (
        <div {...stylex.props(styles.card, drawerStyles.insetX)}>
          <div {...stylex.props(styles.fileHeaderRow)}>
            <div {...stylex.props(styles.fileTitleGroup)}>
              <span {...stylex.props(styles.fileIconWrap)}>
                <FileTypeIcon name={item.virtualPath} size={16} />
              </span>
              <div {...stylex.props(styles.fileTitleCol)}>
                <span {...stylex.props(styles.fileName)} onMouseEnter={syncOverflowTitle}>
                  {baseName}
                </span>
                <span {...stylex.props(styles.fileVirtualPath)} onMouseEnter={syncOverflowTitle}>
                  {item.virtualPath}
                </span>
              </div>
            </div>
          </div>

          <div {...stylex.props(styles.actionsRow)}>
            <DrawerButton
              variant="danger"
              onClick={() => onRemoveMissing(item)}
              disabled={isLocked}
            >
              Remove from Tsubasa
            </DrawerButton>
          </div>
        </div>
      );
    }
    case 'rebalance-banner':
      return (
        <div {...stylex.props(styles.rebalanceBanner, drawerStyles.insetX)}>
          <div {...stylex.props(styles.rebalanceTitle)}>
            Auto-rebalance files
          </div>
          <p {...stylex.props(styles.cardDesc)}>
            This account breached its {SAFETY_BUFFER_LABEL} safety buffer. Auto-rebalance moves Tsubasa files to an emptier account in your pool to restore safe headroom.
          </p>
          <div>
            <DrawerButton
              variant="secondary"
              onClick={onAutoRebalance}
              disabled={isLocked}
            >
              {activeActionId === 'rebalance' ? 'Rebalancing...' : 'Auto-rebalance'}
            </DrawerButton>
          </div>
        </div>
      );
  }
}
