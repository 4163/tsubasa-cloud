import React, { useState, useEffect, useRef, useMemo, useId } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import * as stylex from '@stylexjs/stylex';
import { colors, layout, spacing, radius, typography, motion } from '../../tokens.stylex.js';
import { IconFolder } from '../../primitives/Icons.js';
import { formatBytes } from '../../utils/format.js';
import { evaluateAccountTransferCandidate } from '../../utils/accountTransfer.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { countDistinctParentFolders } from '../../utils/virtualPath.js';
import { ModalDialog } from '../../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../../primitives/ModalChrome.js';
import { SelectField } from '../../primitives/SelectField.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import type { AccountItem, AccountMoveJob, MoveFileItem } from '../../types.js';

export interface MoveFilesModalProps {
  isOpen: boolean;
  onClose: () => void;
  sourceAccount: AccountItem | null;
  files: MoveFileItem[];
  accounts: AccountItem[];
  busyTransferAccountIds?: ReadonlySet<string>;
  onConfirm: (fileIds: string[], targetAccountId: string) => Promise<void | string> | void;
  activeJob?: AccountMoveJob | null;
  jobPoolName?: string | null;
  onRetryFailedJob?: (jobId: string) => void;
  onDismissJob?: (jobId: string) => void;
}

function formatFilePath(file: { virtualPath?: string; name: string }): string {
  const p = file.virtualPath || file.name;
  return p.startsWith('/') ? p : `/${p}`;
}

function splitDisplayPath(displayPath: string): { dir: string; name: string } {
  const slashIdx = displayPath.lastIndexOf('/');
  if (slashIdx <= 0) {
    return { dir: '/', name: displayPath.startsWith('/') ? displayPath.slice(1) : displayPath };
  }
  return {
    dir: displayPath.slice(0, slashIdx + 1),
    name: displayPath.slice(slashIdx + 1),
  };
}

const indeterminateSlide = stylex.keyframes({
  '0%': { transform: 'translateX(-100%)' },
  '100%': { transform: 'translateX(260%)' },
});

const styles = stylex.create({
  surface: {
    width: layout.drawerWidth,
  },
  accountCard: {
    padding: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  accountRouteRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    minWidth: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  poolContextRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    paddingBottom: spacing.space2,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    minWidth: 0,
  },
  poolContextLabel: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    flexShrink: 0,
  },
  poolContextName: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  accountName: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  accountMeta: {
    fontSize: typography.fontSizeMeta,
    fontFamily: typography.fontFamilyMono,
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    '@media (max-width: 768px)': {
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
    },
  },
  accountFilesInfo: {
    fontSize: typography.fontSizeMeta,
    fontFamily: typography.fontFamilyBody,
    color: colors.primaryText,
    fontWeight: typography.fontWeightBody,
    fontVariantNumeric: 'tabular-nums',
    marginTop: spacing.space1,
  },
  progressHeaderRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.space2,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  progressHeadline: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  progressStats: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  progressTrack: {
    width: '100%',
    height: '4px',
    borderRadius: radius.pill,
    backgroundColor: colors.progressTrack,
    overflow: 'hidden',
    position: 'relative',
  },
  progressFill: {
    width: '100%',
    height: '100%',
    borderRadius: radius.pill,
    backgroundColor: colors.brandAccent,
    transformOrigin: 'left center',
    transition: motion.transitionNormal,
  },
  progressFillSuccess: {
    backgroundColor: colors.success,
  },
  progressFillWarning: {
    backgroundColor: colors.warning,
  },
  progressFillDanger: {
    backgroundColor: colors.danger,
  },
  progressFillIndeterminate: {
    width: '42%',
    animationName: indeterminateSlide,
    animationDuration: '1.2s',
    animationTimingFunction: 'ease-in-out',
    animationIterationCount: 'infinite',
    '@media (prefers-reduced-motion: reduce)': {
      width: '100%',
      opacity: 0.65,
      animationName: 'none',
    },
  },
  currentFileLine: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  statusStrip: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
  },
  statusStripSuccess: {
    backgroundColor: colors.successSurface,
    borderColor: colors.borderSubtle,
    color: colors.success,
  },
  statusStripWarning: {
    backgroundColor: colors.warningSurface,
    borderColor: colors.warningBorder,
    color: colors.warning,
  },
  statusStripDanger: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  fileListGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  fileListHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  fileListLabel: {
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  fileListContainer: {
    height: {
      default: '140px',
      '@media (max-width: 768px)': {
        default: '140px',
        '@media (pointer: coarse)': 'min(42dvh, 360px)',
      },
    },
    maxHeight: {
      default: '140px',
      '@media (max-width: 768px)': {
        default: '140px',
        '@media (pointer: coarse)': 'none',
      },
    },
    overflowY: 'auto',
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.compact,
    padding: spacing.space1,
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
  fileListContainerProgress: {
    height: {
      default: '182px',
      '@media (max-width: 768px)': {
        default: '182px',
        '@media (pointer: coarse)': 'min(46dvh, 420px)',
      },
    },
    maxHeight: {
      default: '182px',
      '@media (max-width: 768px)': {
        default: '182px',
        '@media (pointer: coarse)': 'none',
      },
    },
  },
  virtualTrack: {
    width: '100%',
    position: 'relative',
  },
  fileRow: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    boxSizing: 'border-box',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
      },
    },
  },
  fileRowMain: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    width: '100%',
    minWidth: 0,
  },
  filePathWrap: {
    fontSize: typography.fontSizeMeta,
    fontFamily: typography.fontFamilyBody,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flex: 1,
    minWidth: 0,
  },
  filePathDir: {
    color: colors.secondaryText,
  },
  filePathName: {
    color: colors.primaryText,
    fontWeight: '500',
  },
  fileRowRight: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexShrink: 0,
  },
  fileSize: {
    fontSize: typography.fontSizeMeta,
    fontFamily: typography.fontFamilyMono,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
    flexShrink: 0,
  },
  rowStatusTag: {
    fontSize: typography.fontSizeBadge,
    fontFamily: typography.fontFamilyBody,
    fontWeight: typography.fontWeightBadge,
    paddingTop: '1px',
    paddingBottom: '1px',
    paddingLeft: '5px',
    paddingRight: '5px',
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  rowStatusPending: {
    backgroundColor: colors.surface,
    color: colors.secondaryText,
  },
  rowStatusMoving: {
    backgroundColor: colors.brandAccentSurface,
    color: colors.brandAccent,
  },
  rowStatusDone: {
    backgroundColor: colors.successSurface,
    color: colors.success,
  },
  rowStatusFailed: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  rowErrorText: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeBadge,
    color: colors.dangerTextOnSurface,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

export function MoveFilesModal({
  isOpen,
  onClose,
  sourceAccount,
  files,
  accounts,
  busyTransferAccountIds,
  onConfirm,
  activeJob = null,
  jobPoolName = null,
  onRetryFailedJob,
  onDismissJob,
}: MoveFilesModalProps) {
  const effectiveFileIds = useMemo(() => files.map((f) => f.id), [files]);
  const effectiveTotalBytes = useMemo(
    () => files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0),
    [files]
  );
  const configureFolderCount = useMemo(
    () => countDistinctParentFolders(files.map((f) => formatFilePath(f))),
    [files]
  );

  const accountById = useMemo(() => {
    const map = new Map<string, AccountItem>();
    for (const acc of accounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [accounts]);

  const candidateAccounts = useMemo(
    () =>
      accounts.filter(
        (acc) =>
          (!sourceAccount || acc.id !== sourceAccount.id) &&
          (!sourceAccount?.poolId || acc.poolId === sourceAccount.poolId)
      ),
    [accounts, sourceAccount]
  );

  const firstEligibleId = useMemo(() => {
    const eligible = candidateAccounts.find(
      (acc) =>
        evaluateAccountTransferCandidate(acc, effectiveTotalBytes, {
          isBusy: Boolean(busyTransferAccountIds?.has(acc.id)),
        }).canHold
    );
    return eligible?.id ?? candidateAccounts[0]?.id ?? '';
  }, [candidateAccounts, effectiveTotalBytes, busyTransferAccountIds]);

  const [targetAccountId, setTargetAccountId] = useState<string>(firstEligibleId);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const submittingRef = useRef(false);
  const firstEligibleIdRef = useRef(firstEligibleId);
  firstEligibleIdRef.current = firstEligibleId;
  const wasOpenRef = useRef(false);
  const prevSourceAccountIdRef = useRef<string | undefined>(sourceAccount?.id);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const fileListRef = useRef<HTMLDivElement | null>(null);
  const tap = useTapActivation(isOpen ? (activeJob?.jobId ?? sourceAccount?.id ?? 'open') : null);
  const titleId = useId();
  const selectId = useId();

  const isJobView = activeJob !== null;
  const listCount = isJobView ? activeJob.items.length : files.length;

  const virtualizer = useVirtualizer({
    count: listCount,
    getScrollElement: () => fileListRef.current,
    estimateSize: (index) => (isJobView && activeJob.items[index]?.error ? 42 : 26),
    overscan: 5,
  });

  useEffect(() => {
    virtualizer.measure();
  }, [isJobView, activeJob?.jobId, activeJob?.failedFiles, listCount, virtualizer]);

  useScrollableKeyboardNav({
    scrollRef: fileListRef,
    enabled: isOpen && listCount > 0,
  });

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      prevSourceAccountIdRef.current = sourceAccount?.id;
      submittingRef.current = false;
      return;
    }

    if (!wasOpenRef.current || prevSourceAccountIdRef.current !== sourceAccount?.id) {
      setTargetAccountId(firstEligibleIdRef.current);
      setError(null);
      setIsLoading(false);
      submittingRef.current = false;
    }

    wasOpenRef.current = true;
    prevSourceAccountIdRef.current = sourceAccount?.id;
  }, [isOpen, sourceAccount?.id]);

  const isSourceBusy = Boolean(sourceAccount && busyTransferAccountIds?.has(sourceAccount.id));
  const currentTarget = candidateAccounts.find((acc) => acc.id === targetAccountId);
  const currentCanHold = currentTarget
    ? evaluateAccountTransferCandidate(currentTarget, effectiveTotalBytes, {
        isBusy: Boolean(busyTransferAccountIds?.has(currentTarget.id)),
      }).canHold
    : false;

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (
      submittingRef.current ||
      isLoading ||
      isSourceBusy ||
      !targetAccountId ||
      !currentCanHold ||
      effectiveFileIds.length === 0
    ) {
      return;
    }

    submittingRef.current = true;
    setIsLoading(true);
    setError(null);
    try {
      await onConfirm(effectiveFileIds, targetAccountId);
      if (onDismissJob === undefined) {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submittingRef.current = false;
      setIsLoading(false);
    }
  };

  const renderJobView = (job: AccountMoveJob) => {
    const srcAcc = accountById.get(job.sourceAccountId);
    const dstAcc = accountById.get(job.targetAccountId);
    const srcName = srcAcc?.displayName?.trim() || job.sourceAccountName;
    const dstName = dstAcc?.displayName?.trim() || job.targetAccountName;
    const dstEmail = dstAcc?.email || job.targetAccountEmail;
    const isSingle = job.totalFiles === 1;
    const processed = job.completedFiles + job.failedFiles;
    const ratio = Math.max(0, Math.min(1, job.totalFiles > 0 ? processed / job.totalFiles : 0));
    const pct = Math.round(ratio * 100);
    const folderBit =
      job.folderCount > 0 ? ` · ${job.folderCount} folder${job.folderCount === 1 ? '' : 's'}` : '';

    let headline = '';
    let statsRight = '';
    let barTone: 'brand' | 'success' | 'warning' | 'danger' = 'brand';

    if (job.status === 'running') {
      headline = isSingle
        ? `Moving 1 file to ${dstName}`
        : `Moving ${job.completedFiles} of ${job.totalFiles} files`;
      statsRight = isSingle
        ? formatBytes(job.totalBytes)
        : `${pct}% · ${formatBytes(job.movedBytes)} / ${formatBytes(job.totalBytes)}`;
    } else if (job.status === 'done') {
      headline = `Moved ${job.completedFiles} file${job.completedFiles === 1 ? '' : 's'}${folderBit}`;
      statsRight = `100% · ${formatBytes(job.movedBytes)}`;
      barTone = 'success';
    } else if (job.status === 'partial') {
      headline = `Moved ${job.completedFiles} of ${job.totalFiles} files · ${job.failedFiles} failed`;
      statsRight = `${formatBytes(job.movedBytes)} / ${formatBytes(job.totalBytes)}`;
      barTone = 'warning';
    } else {
      headline = `Move failed (${job.failedFiles} file${job.failedFiles === 1 ? '' : 's'})`;
      statsRight = `0 B / ${formatBytes(job.totalBytes)}`;
      barTone = 'danger';
    }

    const isIndeterminate = job.status === 'running' && isSingle;
    const handleDismiss = () => {
      if (onDismissJob) {
        onDismissJob(job.jobId);
      } else {
        onClose();
      }
    };

    return (
      <>
        <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced)}>
          <div {...stylex.props(styles.accountCard)}>
            {jobPoolName && (
              <div {...stylex.props(styles.poolContextRow)}>
                <span {...stylex.props(styles.poolContextLabel)}>Pool</span>
                <span {...stylex.props(styles.poolContextName)} onMouseEnter={syncOverflowTitle}>
                  {jobPoolName}
                </span>
              </div>
            )}
            <div {...stylex.props(styles.accountRouteRow)}>
              <span {...stylex.props(styles.accountName)}>
                {`${srcName} -> ${dstName}`}
              </span>
              {dstEmail && (
                <span {...stylex.props(styles.accountMeta)} onMouseEnter={syncOverflowTitle}>
                  {dstEmail}
                </span>
              )}
            </div>
            <div {...stylex.props(styles.progressHeaderRow)}>
              <span {...stylex.props(styles.progressHeadline)}>{headline}</span>
              <span {...stylex.props(styles.progressStats)}>{statsRight}</span>
            </div>
            <div
              role="progressbar"
              aria-label={headline}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={isIndeterminate ? undefined : pct}
              {...stylex.props(styles.progressTrack)}
            >
              <div
                {...stylex.props(
                  styles.progressFill,
                  barTone === 'success' && styles.progressFillSuccess,
                  barTone === 'warning' && styles.progressFillWarning,
                  barTone === 'danger' && styles.progressFillDanger,
                  isIndeterminate && styles.progressFillIndeterminate
                )}
                style={isIndeterminate ? undefined : { transform: `scaleX(${ratio})` }}
              />
            </div>
            {job.status === 'running' && job.activePath && (
              <div {...stylex.props(styles.currentFileLine)} onMouseEnter={syncOverflowTitle}>
                {`Current: ${job.activePath}`}
              </div>
            )}
          </div>

          {job.status === 'done' && (
            <div role="status" {...stylex.props(styles.statusStrip, styles.statusStripSuccess)}>
              {`Moved ${job.completedFiles} file${job.completedFiles === 1 ? '' : 's'} (${formatBytes(job.movedBytes)}) to ${dstName}.`}
            </div>
          )}
          {job.status === 'partial' && (
            <div role="alert" {...stylex.props(styles.statusStrip, styles.statusStripWarning)}>
              {`Moved ${job.completedFiles} of ${job.totalFiles} files. ${job.failedFiles} failed and stayed on ${srcName}.`}
            </div>
          )}
          {job.status === 'error' && (
            <div role="alert" {...stylex.props(styles.statusStrip, styles.statusStripDanger)}>
              {`All ${job.failedFiles} file${job.failedFiles === 1 ? '' : 's'} failed to move to ${dstName}.`}
            </div>
          )}

          {job.items.length > 0 && (
            <div {...stylex.props(styles.fileListGroup)}>
              <div {...stylex.props(styles.fileListHeaderRow)}>
                <span {...stylex.props(styles.fileListLabel)}>
                  {`Files (${job.totalFiles}${folderBit})`}
                </span>
                <span {...stylex.props(styles.fileListLabel)}>
                  {`${job.completedFiles} moved${job.failedFiles > 0 ? ` · ${job.failedFiles} failed` : ''}`}
                </span>
              </div>
              <div
                ref={fileListRef}
                role="region"
                aria-label="Files being moved"
                tabIndex={0}
                {...stylex.props(styles.fileListContainer, styles.fileListContainerProgress)}
              >
                <div
                  {...stylex.props(styles.virtualTrack)}
                  style={{ height: `${virtualizer.getTotalSize()}px` }}
                >
                  {virtualizer.getVirtualItems().map((virtualRow) => {
                    const item = job.items[virtualRow.index];
                    if (!item) return null;
                    const displayPath = formatFilePath(item);
                    const { dir, name } = splitDisplayPath(displayPath);
                    const statusLabel =
                      item.status === 'pending'
                        ? 'Queued'
                        : item.status === 'moving'
                          ? 'Moving'
                          : item.status === 'done'
                            ? 'Moved'
                            : 'Failed';

                    return (
                      <div
                        key={item.fileId}
                        {...stylex.props(styles.fileRow)}
                        style={{
                          height: `${virtualRow.size}px`,
                          transform: `translateY(${virtualRow.start}px)`,
                        }}
                      >
                        <div {...stylex.props(styles.fileRowMain)}>
                          <span {...stylex.props(styles.filePathWrap)} onMouseEnter={syncOverflowTitle}>
                            <span {...stylex.props(styles.filePathDir)}>{dir}</span>
                            <span {...stylex.props(styles.filePathName)}>{name}</span>
                          </span>
                          <span {...stylex.props(styles.fileRowRight)}>
                            <span {...stylex.props(styles.fileSize)}>
                              {formatBytes(item.sizeBytes)}
                            </span>
                            <span
                              {...stylex.props(
                                styles.rowStatusTag,
                                item.status === 'pending' && styles.rowStatusPending,
                                item.status === 'moving' && styles.rowStatusMoving,
                                item.status === 'done' && styles.rowStatusDone,
                                item.status === 'failed' && styles.rowStatusFailed
                              )}
                            >
                              {statusLabel}
                            </span>
                          </span>
                        </div>
                        {item.error && (
                          <span {...stylex.props(styles.rowErrorText)} onMouseEnter={syncOverflowTitle}>
                            {item.error}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>

        <div {...stylex.props(modalChromeStyles.footer)}>
          {job.status === 'running' ? (
            <button
              type="button"
              {...stylex.props(modalChromeStyles.primaryBtn)}
              {...tap(onClose)}
            >
              Close
            </button>
          ) : job.status === 'done' ? (
            <button
              type="button"
              {...stylex.props(modalChromeStyles.primaryBtn)}
              {...tap(handleDismiss)}
            >
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                {...stylex.props(modalChromeStyles.cancelBtn, modalChromeStyles.cancelBtnSurface)}
                {...tap(handleDismiss)}
              >
                Dismiss
              </button>
              {job.failedFiles > 0 && onRetryFailedJob && (
                <button
                  type="button"
                  {...stylex.props(modalChromeStyles.primaryBtn)}
                  {...tap(() => onRetryFailedJob(job.jobId))}
                >
                  {`Retry failed (${job.failedFiles})`}
                </button>
              )}
            </>
          )}
        </div>
      </>
    );
  };

  const configureFolderBit =
    configureFolderCount > 0
      ? ` · ${configureFolderCount} folder${configureFolderCount === 1 ? '' : 's'}`
      : '';

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={onClose}
      isBusy={isJobView ? false : isLoading}
      ariaLabelledBy={titleId}
      initialFocusRef={isJobView ? undefined : selectRef}
      mobileFullscreen
      surfaceStyle={styles.surface}
    >
      <ModalHeader
        titleId={titleId}
        title={isJobView ? 'Account move progress' : 'Move files to another account'}
        icon={<IconFolder size={16} />}
        onClose={onClose}
        isBusy={isJobView ? false : isLoading}
        closeAriaLabel="Close"
      />

      {isJobView ? (
        renderJobView(activeJob)
      ) : (
        <form onSubmit={handleSubmit} {...stylex.props(modalChromeStyles.form)}>
          <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced)}>
            <div {...stylex.props(styles.accountCard)}>
              <span {...stylex.props(styles.accountName)}>
                {sourceAccount ? sourceAccount.displayName || sourceAccount.id : 'Unknown account'}
              </span>
              <span {...stylex.props(styles.accountMeta)}>
                {sourceAccount?.email || sourceAccount?.id || ''}
              </span>
              <span {...stylex.props(styles.accountFilesInfo)}>
                {`${effectiveFileIds.length} file${effectiveFileIds.length === 1 ? '' : 's'}${configureFolderBit} (${formatBytes(effectiveTotalBytes)})`}
              </span>
            </div>

            {files.length > 0 && (
              <div {...stylex.props(styles.fileListGroup)}>
                <span {...stylex.props(styles.fileListLabel)}>
                  {`Files to move (${files.length})`}
                </span>
                <div
                  ref={fileListRef}
                  role="region"
                  aria-label="Files to move"
                  tabIndex={0}
                  {...stylex.props(styles.fileListContainer)}
                >
                  <div
                    {...stylex.props(styles.virtualTrack)}
                    style={{ height: `${virtualizer.getTotalSize()}px` }}
                  >
                    {virtualizer.getVirtualItems().map((virtualRow) => {
                      const file = files[virtualRow.index];
                      if (!file) return null;
                      const displayPath = formatFilePath(file);
                      const { dir, name } = splitDisplayPath(displayPath);
                      return (
                        <div
                          key={file.id}
                          {...stylex.props(styles.fileRow)}
                          style={{
                            height: `${virtualRow.size}px`,
                            transform: `translateY(${virtualRow.start}px)`,
                          }}
                        >
                          <div {...stylex.props(styles.fileRowMain)}>
                            <span {...stylex.props(styles.filePathWrap)} onMouseEnter={syncOverflowTitle}>
                              <span {...stylex.props(styles.filePathDir)}>{dir}</span>
                              <span {...stylex.props(styles.filePathName)}>{name}</span>
                            </span>
                            <span {...stylex.props(styles.fileSize)}>
                              {formatBytes(file.sizeBytes)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <div {...stylex.props(modalChromeStyles.fieldGroup)}>
              <label htmlFor={selectId} {...stylex.props(modalChromeStyles.label)}>
                Target storage account
              </label>
              <SelectField
                id={selectId}
                selectRef={selectRef}
                autoFocus
                value={targetAccountId}
                onChange={(e) => {
                  setTargetAccountId(e.target.value);
                  if (error) setError(null);
                }}
                disabled={isLoading || isSourceBusy || candidateAccounts.length === 0}
              >
                {candidateAccounts.length === 0 ? (
                  <option value="" disabled>
                    No candidate accounts available
                  </option>
                ) : (
                  candidateAccounts.map((acc) => {
                    const { canHold, optionLabel } = evaluateAccountTransferCandidate(
                      acc,
                      effectiveTotalBytes,
                      { isBusy: Boolean(busyTransferAccountIds?.has(acc.id)) }
                    );
                    return (
                      <option
                        key={acc.id}
                        value={acc.id}
                        disabled={!canHold}
                      >
                        {optionLabel}
                      </option>
                    );
                  })
                )}
              </SelectField>
              <div role="status" aria-live="polite">
                {error && <span {...stylex.props(modalChromeStyles.errorMessage)}>{error}</span>}
              </div>
            </div>
          </div>

          <div {...stylex.props(modalChromeStyles.footer)}>
            <button
              type="button"
              {...stylex.props(modalChromeStyles.cancelBtn, modalChromeStyles.cancelBtnSurface)}
              {...tap(onClose)}
              disabled={isLoading}
            >
              Cancel
            </button>
            <button
              type="submit"
              {...stylex.props(modalChromeStyles.primaryBtn)}
              disabled={
                isLoading ||
                isSourceBusy ||
                !targetAccountId ||
                !currentCanHold ||
                effectiveFileIds.length === 0
              }
            >
              {isLoading ? 'Starting...' : 'Move files'}
            </button>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
