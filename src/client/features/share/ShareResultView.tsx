import React, { useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';
import { IconCheck, IconCopy } from '../../primitives/Icons.js';
import { formatBytes } from '../../utils/format.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { modalChromeStyles } from '../../primitives/ModalChrome.js';
import { useScrollableKeyboardNav } from '../../hooks/useScrollableKeyboardNav.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import type { ShareExecuteResult } from '../../types.js';
import { getShareAccountLabel } from './ShareDrivePicker.js';

const styles = stylex.create({
  bodyScroll: {
    overflowY: 'auto',
    scrollPaddingTop: spacing.space2,
    scrollPaddingBottom: spacing.space2,
    flex: 1,
    minHeight: 0,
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
  virtualTrack: {
    width: '100%',
    position: 'relative',
  },
  rowLast: {
    borderBottomWidth: '0px',
  },
  linkRow: {
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    backgroundColor: 'transparent',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  linkRowTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  linkAccountCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    minWidth: 0,
    flex: 1,
  },
  linkAccountName: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  linkAccountEmail: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  coverageText: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryText,
    flexShrink: 0,
  },
  urlRow: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
  },
  urlInput: {
    flex: 1,
    minWidth: 0,
    height: '32px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    outline: 'none',
    boxSizing: 'border-box',
    ':focus-visible': {
      borderColor: colors.focusRing,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      fontSize: '16px',
    },
  },
  copyBtn: {
    height: '32px',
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
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    flexShrink: 0,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.brandAccent,
      },
    },
    ':focus-visible': {
      borderColor: colors.focusRing,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  copyBtnCopied: {
    backgroundColor: colors.successSurface,
    borderColor: colors.success,
    color: colors.success,
  },
  resultListContainer: {
    maxHeight: {
      default: layout.shareResultListMaxHeight,
      '@media (max-width: 768px)': {
        default: layout.shareResultListMaxHeight,
        '@media (pointer: coarse)': '52dvh',
      },
    },
    overflowY: 'auto',
    scrollPaddingTop: spacing.space2,
    scrollPaddingBottom: spacing.space2,
    position: 'relative',
    paddingRight: spacing.space2,
    outline: 'none',
  },
  virtualRowItem: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: '100%',
    boxSizing: 'border-box',
  },
  linkUnavailable: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    lineHeight: typography.lineHeightBody,
  },
  coarseMobileBtn: {
    '@media (pointer: coarse)': {
      minHeight: layout.mobileTouchTarget,
    },
  },
});

export interface ShareResultViewProps {
  effectiveOpen: boolean;
  executeResult: ShareExecuteResult;
  copiedKey: string | null;
  onCopyText: (key: string, text: string) => Promise<void>;
  onDismiss: () => void;
  errorBanner: React.ReactNode;
}

export function ShareResultView({
  effectiveOpen,
  executeResult,
  copiedKey,
  onCopyText,
  onDismiss,
  errorBanner,
}: ShareResultViewProps) {
  const linksListRef = useRef<HTMLDivElement | null>(null);
  const tap = useTapActivation(effectiveOpen ? executeResult.batchFolderName : null);
  const linksVirtualizer = useVirtualizer({
    count: executeResult.links.length,
    getScrollElement: () => linksListRef.current,
    estimateSize: () => 96,
    overscan: 4,
  });

  useScrollableKeyboardNav({
    scrollRef: linksListRef,
    enabled: effectiveOpen && executeResult.links.length > 0,
    onScrollToEnd:
      executeResult.links.length > 0
        ? () => linksVirtualizer.scrollToIndex(executeResult.links.length - 1, { align: 'end' })
        : undefined,
  });

  const linksWithUrl = executeResult.links.filter((l) => Boolean(l.webViewLink));

  return (
    <>
      <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced, styles.bodyScroll)}>
        <div {...stylex.props(styles.successStrip)}>
          <IconCheck size={15} />
          <span>
            Shared {executeResult.fileCount} {executeResult.fileCount === 1 ? 'file' : 'files'}
            {executeResult.folderCount > 0
              ? ` and ${executeResult.folderCount} ${executeResult.folderCount === 1 ? 'folder' : 'folders'}`
              : ''}{' '}
            ({formatBytes(executeResult.totalBytes)}) via _Tsubasa~ Pool share/
            {executeResult.batchFolderName}
          </span>
        </div>

        {executeResult.links.length > 0 && (
          <div {...stylex.props(styles.section)}>
            <div {...stylex.props(styles.sectionHeaderRow)}>
              <span {...stylex.props(styles.sectionLabel)}>
                Participating Share Pool drives ({executeResult.links.length})
              </span>
              {linksWithUrl.length > 1 && (
                <button
                  type="button"
                  {...stylex.props(
                    styles.copyBtn,
                    copiedKey === 'all' && styles.copyBtnCopied
                  )}
                  onClick={() =>
                    void onCopyText(
                      'all',
                      linksWithUrl.map((l) => l.webViewLink!).join('\n')
                    )
                  }
                >
                  {copiedKey === 'all' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                  {copiedKey === 'all' ? 'Copied all' : 'Copy all links'}
                </button>
              )}
            </div>

            <div ref={linksListRef} tabIndex={-1} {...stylex.props(styles.resultListContainer)}>
              <div
                {...stylex.props(styles.virtualTrack)}
                style={{ height: `${linksVirtualizer.getTotalSize()}px` }}
              >
                {linksVirtualizer.getVirtualItems().map((virtualRow) => {
                  const link = executeResult.links[virtualRow.index];
                  if (!link) return null;
                  const displayName = getShareAccountLabel(
                    link.accountDisplayName,
                    link.accountEmail,
                    link.accountId
                  );
                  const isCopied = copiedKey === link.accountId;
                  const isLast = virtualRow.index === executeResult.links.length - 1;
                  return (
                    <div
                      key={link.accountId}
                      ref={linksVirtualizer.measureElement}
                      data-index={virtualRow.index}
                      {...stylex.props(styles.virtualRowItem)}
                      style={{ transform: `translateY(${virtualRow.start}px)` }}
                    >
                      <div {...stylex.props(styles.linkRow, isLast && styles.rowLast)}>
                        <div {...stylex.props(styles.linkRowTop)}>
                          <div {...stylex.props(styles.linkAccountCol)}>
                            <span {...stylex.props(styles.linkAccountName)} onMouseEnter={syncOverflowTitle}>
                              {displayName}
                            </span>
                            <span {...stylex.props(styles.linkAccountEmail)} onMouseEnter={syncOverflowTitle}>
                              {link.accountEmail}
                            </span>
                          </div>
                          <span {...stylex.props(styles.coverageText)}>
                            {link.filesCount} {link.filesCount === 1 ? 'file' : 'files'} ·{' '}
                            {formatBytes(link.bytesAllocated)}
                          </span>
                        </div>

                        {link.webViewLink ? (
                          <div {...stylex.props(styles.urlRow)}>
                            <input
                              type="text"
                              readOnly
                              value={link.webViewLink}
                              aria-label={`Share link for ${link.accountEmail}`}
                              onClick={(e) => e.currentTarget.select()}
                              {...stylex.props(styles.urlInput)}
                            />
                            <button
                              type="button"
                              {...stylex.props(styles.copyBtn, isCopied && styles.copyBtnCopied)}
                              onClick={() => void onCopyText(link.accountId, link.webViewLink!)}
                            >
                              {isCopied ? <IconCheck size={13} /> : <IconCopy size={13} />}
                              {isCopied ? 'Copied' : 'Copy link'}
                            </button>
                          </div>
                        ) : (
                          <span {...stylex.props(styles.linkUnavailable)}>
                            Share link unavailable for this drive
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {errorBanner}
      </div>

      <div {...stylex.props(modalChromeStyles.footer)}>
        <button
          type="button"
          {...stylex.props(modalChromeStyles.primaryBtn, styles.coarseMobileBtn)}
          {...tap(onDismiss)}
        >
          Done
        </button>
      </div>
    </>
  );
}
