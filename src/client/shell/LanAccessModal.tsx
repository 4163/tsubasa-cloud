import { useCallback, useEffect, useId, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { LanPairingCode, LanStatus } from '../../shared/lanAccess.js';
import { client } from '../api.js';
import { colors, motion, radius, spacing, typography } from '../tokens.stylex.js';
import { IconCheck, IconCopy, IconLink } from '../primitives/Icons.js';
import { ModalDialog } from '../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../primitives/ModalChrome.js';
import { useCopiedFeedback } from '../hooks/useCopiedFeedback.js';
import { useRollingWindowExpiry } from '../hooks/useRollingWindowExpiry.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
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
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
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
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.border,
      },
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
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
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
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  footerSplit: {
    justifyContent: 'space-between',
    gap: spacing.space3,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  footerActions: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  footerNote: {
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightMeta,
    color: colors.secondaryText,
    margin: 0,
    flex: 1,
    minWidth: 0,
  },
  toggleBtn: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
});

export interface LanAccessModalProps {
  isOpen: boolean;
  onClose?: () => void;
}

function formatExpiry(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function LanAccessModal({ isOpen, onClose }: LanAccessModalProps) {
  const titleId = useId();
  const tap = useTapActivation(isOpen ? 'open' : null);
  const [status, setStatus] = useState<LanStatus | null>(null);
  const [pairing, setPairing] = useState<LanPairingCode | null>(null);
  const [isLoading, setIsLoading] = useState(isOpen);
  const [isMutating, setIsMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { copiedKey, isCopied, markCopied, clearCopied } = useCopiedFeedback<string>();
  const statusRef = useRef<LanStatus | null>(null);
  const statusRequestSeqRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const pendingInitialCountRef = useRef(0);
  const isMutatingRef = useRef(false);
  isMutatingRef.current = isMutating;

  const commitStatus = useCallback((next: LanStatus | null) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const isDismissible = Boolean(onClose);
  const canControl = Boolean(status?.isLoopback);

  const loadStatus = useCallback(async (silent = false) => {
    if (silent && isMutatingRef.current) return;
    const seq = ++statusRequestSeqRef.current;
    const mutationSeq = mutationSeqRef.current;
    if (!silent) {
      pendingInitialCountRef.current += 1;
      setIsLoading(true);
      setError(null);
    }
    let countedInitial = !silent;
    const finishInitial = () => {
      if (!countedInitial) return;
      countedInitial = false;
      pendingInitialCountRef.current = Math.max(0, pendingInitialCountRef.current - 1);
    };
    const showFailure = (message: string) => {
      if (mutationSeq !== mutationSeqRef.current || (silent && isMutatingRef.current)) return;
      if (statusRef.current === null && pendingInitialCountRef.current === 0) {
        setError(message);
        setIsLoading(false);
      } else if (!silent && seq === statusRequestSeqRef.current) {
        setError(message);
        setIsLoading(false);
      }
    };
    try {
      const res = await client.api.lan.status.$get();
      if (!res.ok) {
        const message = await readResponseError(res, 'Failed to read mobile browser access status.');
        finishInitial();
        showFailure(message);
        return;
      }
      const next = await res.json();
      finishInitial();
      if (mutationSeq !== mutationSeqRef.current || (silent && isMutatingRef.current)) return;
      const isLatest = seq === statusRequestSeqRef.current;
      const canHydrateEmpty = !silent && statusRef.current === null;
      if (!isLatest && !canHydrateEmpty) return;
      commitStatus(next);
      setError(null);
      setIsLoading(false);
      if (!next.enabled) {
        setPairing(null);
      } else {
        setPairing((current) => (current && Date.now() >= current.expiresAt ? null : current));
      }
    } catch {
      finishInitial();
      showFailure('Failed to reach the desktop host.');
    } finally {
      finishInitial();
      if (
        mutationSeq === mutationSeqRef.current &&
        pendingInitialCountRef.current === 0 &&
        (seq === statusRequestSeqRef.current || statusRef.current === null)
      ) {
        setIsLoading(false);
      }
    }
  }, [commitStatus]);

  useEffect(() => {
    if (!isOpen) return;
    clearCopied();
    setPairing(null);
    void loadStatus(false);
  }, [isOpen, loadStatus, clearCopied]);

  useRollingWindowExpiry(
    pairing?.expiresAt ?? null,
    isOpen && pairing !== null,
    () => setPairing(null),
    0
  );

  useEffect(() => {
    if (!isOpen) return;
    const refresh = () => {
      void loadStatus(true);
    };
    const unsubscribe = window.tsubasaDesktop?.onLanStatusChanged?.(refresh);
    window.addEventListener('focus', refresh);
    return () => {
      unsubscribe?.();
      window.removeEventListener('focus', refresh);
    };
  }, [isOpen, loadStatus]);

  const handleToggleEnabled = useCallback(async () => {
    if (!status || !status.isLoopback || isMutating) return;
    statusRequestSeqRef.current += 1;
    mutationSeqRef.current += 1;
    setIsMutating(true);
    setError(null);
    try {
      const res = await client.api.lan.config.$post({
        json: { enabled: !status.enabled },
      });
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to update mobile browser access setting.'));
        return;
      }
      const next = await res.json();
      commitStatus(next);
      if (!next.enabled) {
        setPairing(null);
      } else {
        setPairing((current) => (current && Date.now() >= current.expiresAt ? null : current));
      }
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsMutating(false);
    }
  }, [status, isMutating, commitStatus]);

  const handleCreatePairingCode = useCallback(async () => {
    if (!status?.isLoopback || isMutating) return;
    statusRequestSeqRef.current += 1;
    mutationSeqRef.current += 1;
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
  }, [status, isMutating, clearCopied]);

  const handleRevokeSessions = useCallback(async () => {
    if (!status?.isLoopback || isMutating) return;
    statusRequestSeqRef.current += 1;
    mutationSeqRef.current += 1;
    setIsMutating(true);
    setError(null);
    try {
      const res = await client.api.lan.revoke.$post();
      if (!res.ok) {
        setError(await readResponseError(res, 'Failed to revoke mobile sessions.'));
        return;
      }
      commitStatus(await res.json());
      setPairing(null);
    } catch {
      setError('Failed to reach the desktop host.');
    } finally {
      setIsMutating(false);
    }
  }, [status, isMutating, commitStatus]);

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
  const statusMeta: string | null = status
    ? status.enabled
      ? `${sessionLabel} · Port ${status.port ?? ''}`
      : status.lanAvailable
        ? null
        : 'Run npm run dev:lan or npm run build:web before turning on mobile browser access.'
    : isLoading
      ? 'Control access from phones and other devices on your network.'
      : 'Check that Tsubasa~ Cloud is running and try again.';
  const footerNote = status?.enabled
    ? 'Mobile browser access stays on until you turn it off or stop Tsubasa~.'
    : null;
  const hasFooterActions = (canControl && Boolean(status?.enabled && status.sessionCount > 0)) || isDismissible;

  return (
    <ModalDialog
      isOpen={isOpen}
      onClose={isDismissible ? onClose! : () => {}}
      isBusy={isDismissible ? isMutating : true}
      preventUnloadWhileBusy={isDismissible}
      ariaLabelledBy={titleId}
      surfaceStyle={styles.surface}
    >
      <ModalHeader
        titleId={titleId}
        title="Mobile browser access"
        onClose={onClose}
        isBusy={isMutating}
        icon={
          <span {...stylex.props(styles.iconWrap)} aria-hidden="true">
            <IconLink size={16} />
          </span>
        }
      />

      <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced)}>
        {status && !status.isLoopback ? (
          <p {...stylex.props(styles.noteText)}>
            Mobile browser access controls are only available on this computer.
          </p>
        ) : (
          <>
            <div {...stylex.props(styles.rowCard)}>
              <div {...stylex.props(styles.statusTextCol)}>
                <p {...stylex.props(styles.statusHeading)}>
                  {status
                    ? status.enabled
                      ? 'Mobile browser access is on'
                      : 'Mobile browser access is off'
                    : isLoading
                      ? 'Checking status...'
                      : 'Unable to load status'}
                </p>
                {statusMeta && <p {...stylex.props(styles.metaText)}>{statusMeta}</p>}
              </div>
              {!status && !isLoading ? (
                <button
                  type="button"
                  disabled={isMutating}
                  {...tap(() => void loadStatus(false))}
                  {...stylex.props(modalChromeStyles.primaryBtn, styles.toggleBtn)}
                >
                  Retry
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isLoading || isMutating || !status || !canControl || (!status.enabled && !status.lanAvailable)}
                  {...tap(() => void handleToggleEnabled())}
                  {...stylex.props(
                    status?.enabled ? modalChromeStyles.cancelBtn : modalChromeStyles.primaryBtn,
                    styles.toggleBtn
                  )}
                >
                  {toggleLabel}
                </button>
              )}
            </div>

            {status?.enabled && (
              <>
                <div {...stylex.props(styles.section)}>
                  <div {...stylex.props(styles.sectionHeader)}>
                    <span {...stylex.props(styles.sectionLabel)}>Pairing code</span>
                    <button
                      type="button"
                      disabled={isMutating || !canControl}
                      {...tap(() => void handleCreatePairingCode())}
                      {...stylex.props(modalChromeStyles.primaryBtn)}
                    >
                      {pairing ? 'New code' : 'Generate code'}
                    </button>
                  </div>

                  {pairing && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleCopy('code', pairing.code)}
                        aria-label={`Copy pairing code ${pairing.code}`}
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
          </>
        )}

        {error && (
          <div role="alert" {...stylex.props(modalChromeStyles.errorBanner)}>
            {error}
          </div>
        )}
        <span role="status" aria-live="polite" {...stylex.props(styles.srOnly)}>
          {copiedKey !== null ? 'Copied' : ''}
        </span>
      </div>

      {(footerNote !== null || hasFooterActions) && (
        <div
          {...stylex.props(
            modalChromeStyles.footer,
            footerNote !== null && styles.footerSplit
          )}
        >
          {footerNote !== null && (
            <p {...stylex.props(styles.footerNote)}>{footerNote}</p>
          )}
          {hasFooterActions && (
            <div {...stylex.props(styles.footerActions)}>
              {canControl && status?.enabled && status.sessionCount > 0 && (
                <button
                  type="button"
                  disabled={isMutating}
                  {...tap(() => void handleRevokeSessions())}
                  {...stylex.props(styles.dangerOutlineBtn)}
                >
                  Revoke devices
                </button>
              )}
              {isDismissible && (
                <button
                  type="button"
                  disabled={isMutating}
                  {...tap(onClose!)}
                  {...stylex.props(modalChromeStyles.cancelBtn)}
                >
                  Close
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </ModalDialog>
  );
}
