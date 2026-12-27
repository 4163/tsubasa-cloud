import { useCallback, useEffect, useId, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { LanPairingCode, LanStatus } from '../../shared/lanAccess.js';
import { client } from '../api.js';
import { colors, motion, radius, spacing, typography } from '../tokens.stylex.js';
import { IconCheck, IconCopy, IconLink } from '../primitives/Icons.js';
import { ModalDialog } from '../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../primitives/ModalChrome.js';
import { useCopiedFeedback } from '../hooks/useCopiedFeedback.js';
import { copyTextToClipboard } from '../utils/format.js';
import { readResponseError } from '../utils/workspaceHelpers.js';

const styles = stylex.create({
  surface: {
    width: '480px',
  },
  iconWrap: {
    color: colors.brandAccent,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  rowCard: {
    padding: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
  },
  statusTextCol: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    minWidth: 0,
  },
  statusHeading: {
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    margin: 0,
  },
  metaText: {
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.secondaryText,
    margin: 0,
  },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  sectionHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
  },
  sectionLabel: {
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightSection,
    color: colors.secondaryText,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
  },
  copyBox: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    width: '100%',
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    backgroundColor: colors.surfaceAlt,
    color: colors.primaryText,
    cursor: 'pointer',
    textAlign: 'left',
    boxSizing: 'border-box',
    outline: 'none',
    transition: motion.transitionFast,
    ':hover': {
      backgroundColor: colors.rowHover,
      borderColor: colors.border,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  copyBoxCopied: {
    borderColor: colors.success,
    backgroundColor: colors.surface,
  },
  monoText: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    color: colors.primaryText,
    overflowWrap: 'anywhere',
    wordBreak: 'break-all',
    whiteSpace: 'normal',
    minWidth: 0,
    flex: 1,
  },
  codeValue: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeSection,
    fontWeight: typography.fontWeightTitle,
    letterSpacing: '0.08em',
    color: colors.primaryText,
  },
  copyTag: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    color: colors.secondaryText,
    flexShrink: 0,
  },
  copyTagSuccess: {
    color: colors.success,
  },
  linkList: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  errorBanner: {
    paddingTop: spacing.space2,
    paddingBottom: spacing.space2,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.dangerSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    color: colors.dangerTextOnSurface,
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
  },
  noteText: {
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.secondaryText,
    margin: 0,
  },
  dangerOutlineBtn: {
    height: '32px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    backgroundColor: 'transparent',
    color: colors.dangerTextOnSurface,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightSection,
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    ':hover': {
      backgroundColor: colors.dangerSurface,
      borderColor: colors.danger,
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
  footerSplit: {
    justifyContent: 'space-between',
  },
  toggleBtn: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
});

export interface LanAccessModalProps {
  isOpen: boolean;
  onClose: () => void;
}

function formatExpiry(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function LanAccessModal({ isOpen, onClose }: LanAccessModalProps) {
  const titleId = useId();
  const [status, setStatus] = useState<LanStatus | null>(null);
  const [pairing, setPairing] = useState<LanPairingCode | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { isCopied, markCopied, clearCopied } = useCopiedFeedback<string>();

  const loadStatus = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await client.api.lan.status.$get();
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to read LAN access status.'));
        return;
      }
      setStatus(await res.json());
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    clearCopied();
    setPairing(null);
    void loadStatus();
  }, [isOpen, loadStatus, clearCopied]);

  const handleToggleEnabled = useCallback(async () => {
    if (!status || isMutating) return;
    setIsMutating(true);
    setError(null);
    try {
      const res = await client.api.lan.config.$post({
        json: { enabled: !status.enabled },
      });
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to update LAN access setting.'));
        return;
      }
      const next = await res.json();
      setStatus(next);
      if (!next.enabled) {
        setPairing(null);
      }
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsMutating(false);
    }
  }, [status, isMutating]);

  const handleCreatePairingCode = useCallback(async () => {
    if (isMutating) return;
    setIsMutating(true);
    setError(null);
    try {
      const res = await client.api.lan['pairing-code'].$post();
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to generate pairing code.'));
        return;
      }
      setPairing(await res.json());
      clearCopied();
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsMutating(false);
    }
  }, [isMutating, clearCopied]);

  const handleRevokeSessions = useCallback(async () => {
    if (isMutating) return;
    setIsMutating(true);
    setError(null);
    try {
      const res = await client.api.lan.revoke.$post();
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to revoke mobile sessions.'));
        return;
      }
      setStatus(await res.json());
      setPairing(null);
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsMutating(false);
    }
  }, [isMutating]);

  const handleCopy = useCallback(
    async (key: string, value: string) => {
      const copied = await copyTextToClipboard(value);
      if (copied) {
        markCopied(key);
      }
    },
    [markCopied]
  );

  const toggleLabel = status?.enabled ? 'Turn off' : 'Turn on';
  const sessionLabel = status
    ? status.sessionCount === 1
      ? '1 paired device'
      : `${status.sessionCount} paired devices`
    : '';

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={onClose}
      isBusy={isMutating}
      ariaLabelledBy={titleId}
      surfaceStyle={styles.surface}
    >
      <ModalHeader
        titleId={titleId}
        title="LAN access"
        onClose={onClose}
        isBusy={isMutating}
        icon={
          <span {...stylex.props(styles.iconWrap)} aria-hidden="true">
            <IconLink size={16} />
          </span>
        }
      />

      <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced)}>
        <div {...stylex.props(styles.rowCard)}>
          <div {...stylex.props(styles.statusTextCol)}>
            <p {...stylex.props(styles.statusHeading)}>
              {isLoading && !status
                ? 'Checking LAN status...'
                : status?.enabled
                  ? 'LAN access is on'
                  : 'LAN access is off'}
            </p>
            <p {...stylex.props(styles.metaText)}>
              {status
                ? status.enabled
                  ? `${sessionLabel} · Port ${status.port ?? ''}`
                  : status.lanAvailable
                    ? 'Only this computer can connect.'
                    : 'Build the web frontend before enabling LAN access.'
                : 'Control access from phones and other devices on your network.'}
            </p>
          </div>
          <button
            type="button"
            disabled={isLoading || isMutating || !status || (!status.enabled && !status.lanAvailable)}
            onClick={() => void handleToggleEnabled()}
            {...stylex.props(
              status?.enabled ? modalChromeStyles.cancelBtn : modalChromeStyles.primaryBtn,
              styles.toggleBtn
            )}
          >
            {toggleLabel}
          </button>
        </div>

        {status?.enabled && (
          <>
            <div {...stylex.props(styles.section)}>
              <div {...stylex.props(styles.sectionHeader)}>
                <span {...stylex.props(styles.sectionLabel)}>Pairing code</span>
                <button
                  type="button"
                  disabled={isMutating}
                  onClick={() => void handleCreatePairingCode()}
                  {...stylex.props(modalChromeStyles.primaryBtn)}
                >
                  {pairing ? 'New code' : 'Generate code'}
                </button>
              </div>

              {pairing ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopy('code', pairing.code)}
                    aria-label="Copy pairing code"
                    {...stylex.props(
                      styles.copyBox,
                      isCopied('code') && styles.copyBoxCopied
                    )}
                  >
                    <span {...stylex.props(styles.codeValue)}>{pairing.code}</span>
                    <span
                      {...stylex.props(
                        styles.copyTag,
                        isCopied('code') && styles.copyTagSuccess
                      )}
                    >
                      {isCopied('code') ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      {isCopied('code') ? 'Copied' : 'Copy'}
                    </span>
                  </button>
                  <p {...stylex.props(styles.metaText)}>
                    Single-use code expires at {formatExpiry(pairing.expiresAt)}.
                  </p>
                  {pairing.links.length > 0 && (
                    <div {...stylex.props(styles.linkList)}>
                      {pairing.links.map((link) => {
                        const key = `link:${link}`;
                        return (
                          <button
                            key={link}
                            type="button"
                            onClick={() => void handleCopy(key, link)}
                            aria-label={`Copy pairing link ${link}`}
                            {...stylex.props(
                              styles.copyBox,
                              isCopied(key) && styles.copyBoxCopied
                            )}
                          >
                            <span {...stylex.props(styles.monoText)}>{link}</span>
                            <span
                              {...stylex.props(
                                styles.copyTag,
                                isCopied(key) && styles.copyTagSuccess
                              )}
                            >
                              {isCopied(key) ? <IconCheck size={12} /> : <IconCopy size={12} />}
                              {isCopied(key) ? 'Copied' : 'Copy'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : (
                <p {...stylex.props(styles.noteText)}>
                  Generate a short-lived code to pair a mobile browser.
                </p>
              )}
            </div>

            {!pairing && status.addresses.length > 0 && (
              <div {...stylex.props(styles.section)}>
                <span {...stylex.props(styles.sectionLabel)}>Network addresses</span>
                <div {...stylex.props(styles.linkList)}>
                  {status.addresses.map((address) => {
                    const key = `addr:${address}`;
                    return (
                      <button
                        key={address}
                        type="button"
                        onClick={() => void handleCopy(key, address)}
                        aria-label={`Copy network address ${address}`}
                        {...stylex.props(
                          styles.copyBox,
                          isCopied(key) && styles.copyBoxCopied
                        )}
                      >
                        <span {...stylex.props(styles.monoText)}>{address}</span>
                        <span
                          {...stylex.props(
                            styles.copyTag,
                            isCopied(key) && styles.copyTagSuccess
                          )}
                        >
                          {isCopied(key) ? <IconCheck size={12} /> : <IconCopy size={12} />}
                          {isCopied(key) ? 'Copied' : 'Copy'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <p {...stylex.props(styles.noteText)}>
              Traffic over local HTTP is unencrypted. Use this only on a trusted network. Google sign-in stays on desktop; import pre-authorized credential JSONs from mobile.
            </p>
          </>
        )}

        {error && (
          <div role="alert" {...stylex.props(styles.errorBanner)}>
            {error}
          </div>
        )}
      </div>

      <div {...stylex.props(modalChromeStyles.footer, status?.enabled && status.sessionCount > 0 && styles.footerSplit)}>
        {status?.enabled && status.sessionCount > 0 && (
          <button
            type="button"
            disabled={isMutating}
            onClick={() => void handleRevokeSessions()}
            {...stylex.props(styles.dangerOutlineBtn)}
          >
            Revoke devices
          </button>
        )}
        <button
          type="button"
          disabled={isMutating}
          onClick={onClose}
          {...stylex.props(modalChromeStyles.cancelBtn)}
        >
          Close
        </button>
      </div>
    </ModalDialog>
  );
}
