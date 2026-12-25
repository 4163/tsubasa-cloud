import { useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { DesktopDownloadItem } from '../../shared/desktop.js';
import { colors, layout, motion, radius, spacing, typography } from '../tokens.stylex.js';
import {
  IconAlertTriangle,
  IconCheck,
  IconClose,
  IconDownload,
  IconFolderOpen,
  IconRotateCcw,
  IconUpload,
} from '../primitives/Icons.js';
import { useHorizontalWheelScroll } from '../hooks/useHorizontalWheelScroll.js';
import { formatBytes, maskEmail } from '../utils/format.js';
import type { UploadActivityActions, UploadActivitySummary } from '../utils/uploadQueueModel.js';
import { syncOverflowTitle } from '../utils/workspaceHelpers.js';
import type { AccountMoveJob } from '../types.js';

export interface TransferActivityBarProps {
  moveJobs: readonly AccountMoveJob[];
  accountNameById: ReadonlyMap<string, string>;
  onOpenMoveJob: (jobId: string) => void;
  uploadActivity: UploadActivitySummary | null;
  uploadActions: UploadActivityActions;
  downloads: readonly DesktopDownloadItem[];
  onCancelDownload: (id: string) => void;
  onRetryDownload: (id: string) => void;
  onRevealDownload: (id: string) => void;
  onDismissDownload: (id: string) => void;
}

const styles = stylex.create({
  bar: {
    flexShrink: 0,
    marginLeft: layout.ditherStripHeight,
    minHeight: '44px',
    backgroundColor: colors.surface,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    overflowX: 'auto',
    flexWrap: 'nowrap',
    boxSizing: 'border-box',
    '@media (max-width: 768px)': {
      marginLeft: '0px',
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
    },
    '@media (pointer: coarse)': {
      minHeight: '52px',
    },
  },
  pillBase: {
    position: 'relative',
    minHeight: '32px',
    maxWidth: '340px',
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
    color: colors.primaryText,
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexShrink: 0,
    overflow: 'hidden',
    boxSizing: 'border-box',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontVariantNumeric: 'tabular-nums',
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  pillMoveRunning: {
    backgroundColor: colors.accentGold,
    borderColor: colors.accentGold,
    color: colors.accentGoldText,
    cursor: 'pointer',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    fontWeight: typography.fontWeightTitle,
    transitionProperty: 'background-color, transform',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    outline: 'none',
    ':hover': {
      backgroundColor: colors.accentGoldHover,
    },
    ':active': {
      transform: 'scale(0.98)',
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  pillMoveBtn: {
    cursor: 'pointer',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    fontWeight: typography.fontWeightTitle,
    transitionProperty: 'background-color, border-color, transform',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    outline: 'none',
    ':hover': {
      backgroundColor: colors.rowHover,
    },
    ':active': {
      transform: 'scale(0.98)',
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  pillBrand: {
    backgroundColor: colors.brandAccentSurface,
    borderColor: colors.borderSubtle,
    color: colors.primaryText,
  },
  pillSuccess: {
    backgroundColor: colors.successSurface,
    borderColor: colors.borderSubtle,
    color: colors.success,
  },
  pillWarning: {
    backgroundColor: colors.warningSurface,
    borderColor: colors.warningBorder,
    color: colors.warning,
  },
  pillDanger: {
    backgroundColor: colors.dangerSurface,
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
  },
  pillGroupPadded: {
    paddingLeft: spacing.space3,
    paddingRight: spacing.space2,
  },
  pillGroupFlushLeft: {
    paddingLeft: spacing.space0,
    paddingRight: spacing.space2,
  },
  pillOpenBtn: {
    minHeight: '30px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space2,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    cursor: 'pointer',
    minWidth: 0,
    outline: 'none',
    transitionProperty: 'background-color',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    ':hover': {
      backgroundColor: colors.rowHover,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '42px',
    },
  },
  pillLabelWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    minWidth: 0,
    flex: 1,
  },
  pillIcon: {
    width: '14px',
    height: '14px',
    flexShrink: 0,
  },
  truncateText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
    maxWidth: '160px',
  },
  metaText: {
    whiteSpace: 'nowrap',
    flexShrink: 0,
    fontWeight: typography.fontWeightBody,
    color: 'inherit',
  },
  actionsRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    flexShrink: 0,
  },
  iconActionBtn: {
    width: '24px',
    height: '24px',
    padding: spacing.space0,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'inherit',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    flexShrink: 0,
    outline: 'none',
    transitionProperty: 'background-color, border-color',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
    ':hover': {
      backgroundColor: colors.surface,
      borderColor: colors.border,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      width: '36px',
      height: '36px',
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  progressTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '2px',
    backgroundColor: colors.progressTrack,
    pointerEvents: 'none',
  },
  progressFill: {
    width: '100%',
    height: '100%',
    transformOrigin: 'left center',
    backgroundColor: colors.brandAccent,
    transitionProperty: 'transform',
    transitionDuration: motion.durationFast,
    transitionTimingFunction: motion.easingOut,
  },
  progressFillGold: {
    backgroundColor: colors.accentGoldText,
  },
});

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatUploadPillText(summary: UploadActivitySummary): {
  label: string;
  meta: string;
} {
  if (summary.status === 'uploading') {
    if (summary.isEmptyFoldersOnly) {
      return {
        label: 'Creating folders',
        meta: `${summary.totalCount}`,
      };
    }
    const label =
      summary.totalCount === 1
        ? 'Uploading 1 file'
        : `Uploading ${summary.completedCount}/${summary.totalCount}`;
    const meta =
      summary.totalBytes > 0 ? `${summary.percent}%` : formatBytes(summary.loadedBytes);
    return { label, meta };
  }

  if (summary.status === 'cancelled') {
    return {
      label: 'Upload cancelled',
      meta: `${summary.completedCount}/${summary.totalCount}`,
    };
  }

  if (summary.status === 'partial') {
    const issueCount = summary.failedCount + summary.cancelledCount;
    return {
      label: 'Upload incomplete',
      meta: `${issueCount > 0 ? issueCount : summary.totalCount - summary.completedCount} failed`,
    };
  }

  return {
    label: summary.failedCount > 0 ? `Upload failed (${summary.failedCount})` : 'Upload failed',
    meta: summary.totalBytes > 0 ? `${summary.completedCount}/${summary.totalCount}` : '',
  };
}

function formatDownloadMeta(item: DesktopDownloadItem): string {
  if (item.state === 'preparing') return 'Preparing...';
  if (item.state === 'completed') {
    const size = item.totalBytes > 0 ? item.totalBytes : item.receivedBytes;
    return size > 0 ? `Done · ${formatBytes(size)}` : 'Done';
  }
  if (item.state === 'cancelled') return 'Cancelled';
  if (item.state === 'failed') return 'Failed';
  if (item.totalBytes > 0) {
    const pct = Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100));
    return `${pct}% · ${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes)}`;
  }
  return item.receivedBytes > 0 ? formatBytes(item.receivedBytes) : 'Starting...';
}

interface TransferActivityViewportProps extends Omit<TransferActivityBarProps, 'moveJobs'> {
  visibleMoveJobs: readonly AccountMoveJob[];
}

function TransferActivityViewport({
  visibleMoveJobs,
  accountNameById,
  onOpenMoveJob,
  uploadActivity,
  uploadActions,
  downloads,
  onCancelDownload,
  onRetryDownload,
  onRevealDownload,
  onDismissDownload,
}: TransferActivityViewportProps) {
  const barRef = useRef<HTMLElement | null>(null);
  useHorizontalWheelScroll({ viewportRef: barRef });

  return (
    <section
      ref={barRef}
      role="region"
      aria-label="Transfer activity"
      data-transfer-activity-bar="true"
      {...stylex.props(styles.bar)}
    >
      {visibleMoveJobs.map((job) => {
        const srcName = maskEmail(
          accountNameById.get(job.sourceAccountId) || job.sourceAccountName
        );
        const dstName = maskEmail(
          accountNameById.get(job.targetAccountId) || job.targetAccountName
        );
        const isSingle = job.totalFiles === 1;
        const statusText =
          job.status === 'running'
            ? isSingle
              ? 'Moving...'
              : `Moving ${job.completedFiles}/${job.totalFiles}`
            : `${job.failedFiles} failed`;
        const ariaLabel =
          job.status === 'running'
            ? isSingle
              ? `Moving ${job.items[0]?.name || 'file'} to ${dstName}`
              : `Moving ${job.completedFiles} of ${job.totalFiles} files to ${dstName}`
            : `Inspect failed move to ${dstName}`;
        const moveRatio =
          job.totalFiles > 0
            ? clampRatio((job.completedFiles + job.failedFiles) / job.totalFiles)
            : 0;

        return (
          <button
            key={`move-${job.jobId}`}
            type="button"
            data-transfer-pill="move"
            data-transfer-id={job.jobId}
            aria-label={ariaLabel}
            title={ariaLabel}
            onClick={() => onOpenMoveJob(job.jobId)}
            {...stylex.props(
              styles.pillBase,
              job.status === 'running'
                ? styles.pillMoveRunning
                : job.status === 'partial'
                  ? [styles.pillMoveBtn, styles.pillWarning]
                  : [styles.pillMoveBtn, styles.pillDanger]
            )}
          >
            <span {...stylex.props(styles.truncateText)} onMouseEnter={syncOverflowTitle}>
              {srcName}
            </span>
            <span {...stylex.props(styles.metaText)}>{`· ${statusText}`}</span>
            {job.status === 'running' && job.totalFiles > 1 && (
              <div {...stylex.props(styles.progressTrack)} aria-hidden="true">
                <div
                  {...stylex.props(styles.progressFill, styles.progressFillGold)}
                  style={{ transform: `scaleX(${moveRatio})` }}
                />
              </div>
            )}
          </button>
        );
      })}

      {uploadActivity && (() => {
        const { label, meta } = formatUploadPillText(uploadActivity);
        const ratio = clampRatio(uploadActivity.percent / 100);
        const isUploading = uploadActivity.status === 'uploading';
        const openTitle = uploadActivity.errorMessage
          ? `${label}: ${uploadActivity.errorMessage}`
          : uploadActivity.activeFileName
            ? `${label}: ${uploadActivity.activeFileName}`
            : label;

        return (
          <div
            role="group"
            aria-label="Upload progress"
            data-transfer-pill="upload"
            {...stylex.props(
              styles.pillBase,
              styles.pillGroupFlushLeft,
              uploadActivity.status === 'uploading'
                ? styles.pillBrand
                : uploadActivity.status === 'partial'
                  ? styles.pillWarning
                  : styles.pillDanger
            )}
          >
            <button
              type="button"
              data-transfer-open="upload"
              onClick={uploadActions.onOpen}
              title={openTitle}
              {...stylex.props(styles.pillOpenBtn)}
            >
              {isUploading ? (
                <IconUpload {...stylex.props(styles.pillIcon)} />
              ) : (
                <IconAlertTriangle {...stylex.props(styles.pillIcon)} />
              )}
              <span {...stylex.props(styles.truncateText)} onMouseEnter={syncOverflowTitle}>
                {label}
              </span>
              {meta && <span {...stylex.props(styles.metaText)}>{`· ${meta}`}</span>}
            </button>

            <div {...stylex.props(styles.actionsRow)}>
              {isUploading ? (
                <button
                  type="button"
                  aria-label="Cancel upload"
                  title="Cancel upload"
                  onClick={uploadActions.onCancel}
                  {...stylex.props(styles.iconActionBtn)}
                >
                  <IconClose {...stylex.props(styles.pillIcon)} />
                </button>
              ) : (
                <>
                  {uploadActivity.canRetry && (
                    <button
                      type="button"
                      aria-label="Retry upload"
                      title="Retry upload"
                      onClick={uploadActions.onRetry}
                      {...stylex.props(styles.iconActionBtn)}
                    >
                      <IconRotateCcw {...stylex.props(styles.pillIcon)} />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Dismiss upload"
                    title="Dismiss upload"
                    onClick={uploadActions.onDismiss}
                    {...stylex.props(styles.iconActionBtn)}
                  >
                    <IconClose {...stylex.props(styles.pillIcon)} />
                  </button>
                </>
              )}
            </div>

            {isUploading && uploadActivity.totalBytes > 0 && (
              <div {...stylex.props(styles.progressTrack)} aria-hidden="true">
                <div
                  {...stylex.props(styles.progressFill)}
                  style={{ transform: `scaleX(${ratio})` }}
                />
              </div>
            )}
          </div>
        );
      })()}

      {downloads.map((item) => {
        const isActive = item.state === 'preparing' || item.state === 'progressing';
        const isCompleted = item.state === 'completed';
        const isFailed = item.state === 'failed' || item.state === 'cancelled';
        const meta = formatDownloadMeta(item);
        const ratio = item.totalBytes > 0 ? clampRatio(item.receivedBytes / item.totalBytes) : 0;

        return (
          <div
            key={`download-${item.id}`}
            role="group"
            aria-label={`Download ${item.filename}`}
            data-transfer-pill="download"
            data-transfer-id={item.id}
            {...stylex.props(
              styles.pillBase,
              styles.pillGroupPadded,
              isCompleted
                ? styles.pillSuccess
                : isFailed
                  ? styles.pillDanger
                  : styles.pillBrand
            )}
          >
            <div {...stylex.props(styles.pillLabelWrap)}>
              {isCompleted ? (
                <IconCheck {...stylex.props(styles.pillIcon)} />
              ) : isFailed ? (
                <IconAlertTriangle {...stylex.props(styles.pillIcon)} />
              ) : (
                <IconDownload {...stylex.props(styles.pillIcon)} />
              )}
              <span
                {...stylex.props(styles.truncateText)}
                onMouseEnter={(e) => syncOverflowTitle(e, item.filename)}
              >
                {item.filename}
              </span>
              <span {...stylex.props(styles.metaText)}>{`· ${meta}`}</span>
            </div>

            <div {...stylex.props(styles.actionsRow)}>
              {isActive && (
                <button
                  type="button"
                  aria-label={`Cancel download ${item.filename}`}
                  title={`Cancel download ${item.filename}`}
                  onClick={() => onCancelDownload(item.id)}
                  {...stylex.props(styles.iconActionBtn)}
                >
                  <IconClose {...stylex.props(styles.pillIcon)} />
                </button>
              )}

              {isFailed && (
                <>
                  <button
                    type="button"
                    aria-label={`Retry download ${item.filename}`}
                    title={`Retry download ${item.filename}`}
                    onClick={() => onRetryDownload(item.id)}
                    {...stylex.props(styles.iconActionBtn)}
                  >
                    <IconRotateCcw {...stylex.props(styles.pillIcon)} />
                  </button>
                  <button
                    type="button"
                    aria-label={`Dismiss download ${item.filename}`}
                    title={`Dismiss download ${item.filename}`}
                    onClick={() => onDismissDownload(item.id)}
                    {...stylex.props(styles.iconActionBtn)}
                  >
                    <IconClose {...stylex.props(styles.pillIcon)} />
                  </button>
                </>
              )}

              {isCompleted && (
                <>
                  <button
                    type="button"
                    aria-label={`Show ${item.filename} in folder`}
                    title={`Show ${item.filename} in folder`}
                    onClick={() => onRevealDownload(item.id)}
                    {...stylex.props(styles.iconActionBtn)}
                  >
                    <IconFolderOpen {...stylex.props(styles.pillIcon)} />
                  </button>
                  <button
                    type="button"
                    aria-label={`Dismiss download ${item.filename}`}
                    title={`Dismiss download ${item.filename}`}
                    onClick={() => onDismissDownload(item.id)}
                    {...stylex.props(styles.iconActionBtn)}
                  >
                    <IconClose {...stylex.props(styles.pillIcon)} />
                  </button>
                </>
              )}
            </div>

            {item.state === 'progressing' && item.totalBytes > 0 && (
              <div {...stylex.props(styles.progressTrack)} aria-hidden="true">
                <div
                  {...stylex.props(styles.progressFill)}
                  style={{ transform: `scaleX(${ratio})` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function TransferActivityBar({
  moveJobs,
  accountNameById,
  onOpenMoveJob,
  uploadActivity,
  uploadActions,
  downloads,
  onCancelDownload,
  onRetryDownload,
  onRevealDownload,
  onDismissDownload,
}: TransferActivityBarProps) {
  const visibleMoveJobs = moveJobs.filter(
    (job) => job.status === 'running' || job.status === 'partial' || job.status === 'error'
  );

  if (visibleMoveJobs.length === 0 && !uploadActivity && downloads.length === 0) {
    return null;
  }

  return (
    <TransferActivityViewport
      visibleMoveJobs={visibleMoveJobs}
      accountNameById={accountNameById}
      onOpenMoveJob={onOpenMoveJob}
      uploadActivity={uploadActivity}
      uploadActions={uploadActions}
      downloads={downloads}
      onCancelDownload={onCancelDownload}
      onRetryDownload={onRetryDownload}
      onRevealDownload={onRevealDownload}
      onDismissDownload={onDismissDownload}
    />
  );
}
