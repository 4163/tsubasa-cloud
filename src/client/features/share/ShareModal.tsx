import { useEffect, useId } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography } from '../../tokens.stylex.js';
import {
  IconShare,
  IconLink,
  IconFolderFilled,
  FileTypeIcon,
  IconCheck,
  IconAlertTriangle,
} from '../../primitives/Icons.js';
import { formatBytes, copyTextToClipboard } from '../../utils/format.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { MAX_SINGLE_FILE_LABEL } from '../../../shared/storageLimits.js';
import { ModalDialog } from '../../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../../primitives/ModalChrome.js';
import { useCopiedFeedback } from '../../hooks/useCopiedFeedback.js';
import type { ShareTargetItem, ShareExecuteResult } from '../../types.js';
import { useShareWizard } from './useShareWizard.js';
import { ShareDrivePicker } from './ShareDrivePicker.js';
import { ShareResultView } from './ShareResultView.js';

export interface ShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  items: ShareTargetItem[];
  sourcePoolId: number;
  onComplete: (result: ShareExecuteResult) => Promise<void> | void;
}

const styles = stylex.create({
  surface: {
    width: layout.shareModalWidth,
  },
  bodyScroll: {
    overflowY: 'auto',
    scrollPaddingTop: spacing.space2,
    scrollPaddingBottom: spacing.space2,
    flex: 1,
    minHeight: 0,
  },
  form: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
  },
  summaryRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    paddingBottom: spacing.space3,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
  },
  summaryMain: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    minWidth: 0,
    flex: 1,
  },
  summaryIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    color: colors.secondaryText,
  },
  summaryIconFolder: {
    color: colors.poolGold,
  },
  summaryTextCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    minWidth: 0,
    flex: 1,
  },
  summaryTitle: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  summaryMeta: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  summarySize: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
    color: colors.primaryText,
    flexShrink: 0,
  },
  loadingStrip: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    backgroundColor: 'transparent',
    fontSize: typography.fontSizeBody,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyBody,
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
  successStrip: {
    padding: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.successSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    color: colors.success,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontFamily: typography.fontFamilyBody,
    fontVariantNumeric: 'tabular-nums',
  },
  coarseMobileBtn: {
    '@media (pointer: coarse)': {
      minHeight: layout.mobileTouchTarget,
    },
  },
});

export function ShareModal({
  isOpen,
  onClose,
  items,
  sourcePoolId,
  onComplete,
}: ShareModalProps) {
  const {
    inspectData,
    isInspecting,
    selectedAccountIds,
    validationData,
    isSubmitting,
    error,
    setError,
    executeResult,
    activeDriveIndex,
    setActiveDriveIndex,
    emptyAccounts,
    neededBytes,
    selectedHeadroomBytes,
    eligibleEmptyAccounts,
    hasOverCeiling,
    canSubmit,
    meterPercent,
    handleToggleAccount,
    handleAutoSelect,
    handleDismiss,
    handleSubmit,
  } = useShareWizard({
    isOpen,
    items,
    sourcePoolId,
    onComplete,
    onClose,
  });

  const { copiedKey, markCopied, clearCopied } = useCopiedFeedback<string>();
  const titleId = useId();

  useEffect(() => {
    clearCopied();
  }, [isOpen, items, sourcePoolId, clearCopied]);

  const handleCopyText = async (key: string, text: string) => {
    try {
      const ok = await copyTextToClipboard(text);
      if (!ok) {
        setError('Failed to copy link to clipboard');
        return;
      }
      setError(null);
      markCopied(key);
    } catch {
      setError('Failed to copy link to clipboard');
    }
  };

  const effectiveOpen = isOpen && items.length > 0;
  const showDriveSelectionList =
    effectiveOpen &&
    !executeResult &&
    Boolean(
      inspectData &&
        !hasOverCeiling &&
        !inspectData.sharePoolFitsWithoutExpansion &&
        emptyAccounts.length > 0
    );
  const selectionInsufficientReason =
    selectedAccountIds.length > 0 && validationData && !validationData.valid && validationData.reason
      ? validationData.reason
      : null;

  const firstItem = items[0];
  const summaryTitle = !firstItem
    ? ''
    : items.length === 1
      ? firstItem.name
      : `${firstItem.name} + ${items.length - 1} ${items.length - 1 === 1 ? 'other' : 'others'}`;

  const summaryHasFolder = items.some((i) => i.kind === 'folder');

  const errorBanner = (
    <div role="status" aria-live="polite">
      {error && (
        <div {...stylex.props(styles.dangerBanner)}>
          <div {...stylex.props(styles.dangerBannerHeader)}>
            <IconAlertTriangle size={15} />
            <span>Unable to share</span>
          </div>
          <p {...stylex.props(styles.dangerBannerText)}>{error}</p>
        </div>
      )}
    </div>
  );

  return (
    <ModalDialog
      isOpen={effectiveOpen}
      onClose={onClose}
      isBusy={isSubmitting}
      ariaLabelledBy={titleId}
      surfaceStyle={styles.surface}
    >
      <ModalHeader
        titleId={titleId}
        title={executeResult ? 'Share links ready' : 'Share via Drive'}
        icon={executeResult ? <IconLink size={16} /> : <IconShare size={16} />}
        onClose={handleDismiss}
        isBusy={isSubmitting}
        closeAriaLabel="Close"
        titleEllipsis
      />

      {executeResult ? (
        <ShareResultView
          effectiveOpen={effectiveOpen}
          executeResult={executeResult}
          copiedKey={copiedKey}
          onCopyText={handleCopyText}
          onDismiss={handleDismiss}
          errorBanner={errorBanner}
        />
      ) : (
        <form onSubmit={handleSubmit} {...stylex.props(styles.form)}>
          <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced, styles.bodyScroll)}>
            <div {...stylex.props(styles.summaryRow)}>
              <div {...stylex.props(styles.summaryMain)}>
                <span
                  {...stylex.props(
                    styles.summaryIcon,
                    summaryHasFolder && styles.summaryIconFolder
                  )}
                >
                  {summaryHasFolder ? (
                    <IconFolderFilled size={18} />
                  ) : firstItem ? (
                    <FileTypeIcon name={firstItem.name || firstItem.virtualPath} size={16} />
                  ) : null}
                </span>
                <div {...stylex.props(styles.summaryTextCol)}>
                  <span {...stylex.props(styles.summaryTitle)} onMouseEnter={syncOverflowTitle}>
                    {summaryTitle}
                  </span>
                  <span {...stylex.props(styles.summaryMeta)}>
                    {inspectData
                      ? `${inspectData.folderCount} ${inspectData.folderCount === 1 ? 'folder' : 'folders'} · ${inspectData.fileCount} ${inspectData.fileCount === 1 ? 'file' : 'files'}`
                      : `${items.length} selected ${items.length === 1 ? 'item' : 'items'}`}
                  </span>
                </div>
              </div>
              <span {...stylex.props(styles.summarySize)}>
                {inspectData ? formatBytes(inspectData.totalBytes) : '—'}
              </span>
            </div>

            {isInspecting && (
              <div {...stylex.props(styles.loadingStrip)}>
                Inspecting Share Pool capacity and target files...
              </div>
            )}

            {inspectData && hasOverCeiling && (
              <div {...stylex.props(styles.dangerBanner)}>
                <div {...stylex.props(styles.dangerBannerHeader)}>
                  <IconAlertTriangle size={15} />
                  <span>Exceeds {MAX_SINGLE_FILE_LABEL} single-drive limit</span>
                </div>
                <p {...stylex.props(styles.dangerBannerText)}>
                  {inspectData.overCeilingFiles
                    .map((f) => `${f.name} (${formatBytes(f.sizeBytes)})`)
                    .join(', ')}{' '}
                  cannot be placed on a single Google Drive account.
                </p>
              </div>
            )}

            {inspectData && !hasOverCeiling && inspectData.sharePoolFitsWithoutExpansion && (
              <div {...stylex.props(styles.successStrip)}>
                <IconCheck size={15} />
                <span>
                  Using Share Pool free space ·{' '}
                  {formatBytes(inspectData.existingSharePoolHeadroomBytes)} available of{' '}
                  {formatBytes(inspectData.totalBytes)} needed
                </span>
              </div>
            )}

            {inspectData && !hasOverCeiling && !inspectData.sharePoolFitsWithoutExpansion && (
              <ShareDrivePicker
                enabled={showDriveSelectionList}
                emptyAccounts={emptyAccounts}
                eligibleCount={eligibleEmptyAccounts.length}
                selectedAccountIds={selectedAccountIds}
                activeDriveIndex={activeDriveIndex}
                setActiveDriveIndex={setActiveDriveIndex}
                neededBytes={neededBytes}
                selectedHeadroomBytes={selectedHeadroomBytes}
                meterPercent={meterPercent}
                isSubmitting={isSubmitting}
                selectionInsufficientReason={selectionInsufficientReason}
                onToggleAccount={handleToggleAccount}
                onAutoSelect={handleAutoSelect}
              />
            )}

            {errorBanner}
          </div>

          <div {...stylex.props(modalChromeStyles.footer)}>
            <button
              type="button"
              {...stylex.props(
                modalChromeStyles.cancelBtn,
                modalChromeStyles.cancelBtnSurface,
                styles.coarseMobileBtn
              )}
              onClick={handleDismiss}
              disabled={isSubmitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              {...stylex.props(modalChromeStyles.primaryBtn, styles.coarseMobileBtn)}
              disabled={!canSubmit}
            >
              <IconShare size={14} />
              {isSubmitting ? 'Sharing...' : 'Share'}
            </button>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
