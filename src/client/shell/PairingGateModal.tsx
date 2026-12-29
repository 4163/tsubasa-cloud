import { useCallback, useEffect, useId, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { client } from '../api.js';
import { colors, darkColors, typography } from '../tokens.stylex.js';
import { IconLink } from '../primitives/Icons.js';
import { ModalDialog } from '../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../primitives/ModalChrome.js';
import { useResolvedTheme } from '../hooks/useResolvedTheme.js';
import { readThemeChoice } from '../utils/theme.js';
import { applyWindowTitle, BASE_WINDOW_TITLE } from '../utils/windowTitle.js';
import { readResponseError } from '../utils/workspaceHelpers.js';
import { GhostWorkspaceBackdrop } from './GhostWorkspaceBackdrop.js';

const styles = stylex.create({
  surface: {
    width: '420px',
  },
  iconWrap: {
    color: colors.brandAccent,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  description: {
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    color: colors.secondaryText,
    margin: 0,
  },
  codeInput: {
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeSection,
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: '0.08em',
    '@media (pointer: coarse)': {
      fontSize: '16px',
    },
  },
});

const PAIRING_CODE_LENGTH = 8;

function normalizePairingCode(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, PAIRING_CODE_LENGTH);
}

export interface PairingGateModalProps {
  initialCode?: string | null;
  initialCodeSeq?: number | null;
  onInitialCodeConsumed?: (seq: number) => void;
  onPaired: () => void;
}

export function PairingGateModal({
  initialCode = null,
  initialCodeSeq = null,
  onInitialCodeConsumed,
  onPaired,
}: PairingGateModalProps) {
  const effectiveTheme = useResolvedTheme();
  const titleId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const lastAutoSubmittedKeyRef = useRef<string | null>(null);
  const [code, setCode] = useState(() => normalizePairingCode(initialCode ?? ''));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  useEffect(() => {
    if (error && !isSubmitting) {
      inputRef.current?.focus();
    }
  }, [error, isSubmitting]);

  const submitCode = useCallback(
    async (rawCode: string) => {
      const normalized = normalizePairingCode(rawCode);
      if (normalized.length !== PAIRING_CODE_LENGTH) {
        setError('Enter the 8-digit pairing code shown on desktop.');
        inputRef.current?.focus();
        return;
      }
      setIsSubmitting(true);
      setError(null);
      try {
        const res = await client.api.lan.pair.$post({ json: { code: normalized } });
        if (!res.ok) {
          setError(await readResponseError(res, 'Pairing failed. Check the code and try again.'));
          return;
        }
        onPaired();
      } catch {
        setError('Could not reach the desktop host. Check your network connection.');
      } finally {
        setIsSubmitting(false);
      }
    },
    [onPaired]
  );

  useEffect(() => {
    if (!initialCode || isSubmitting) return;
    const key = initialCodeSeq !== null ? String(initialCodeSeq) : initialCode;
    if (lastAutoSubmittedKeyRef.current === key) return;
    lastAutoSubmittedKeyRef.current = key;
    if (initialCodeSeq !== null) {
      onInitialCodeConsumed?.(initialCodeSeq);
    }
    const normalized = normalizePairingCode(initialCode);
    setCode(normalized);
    void submitCode(normalized);
  }, [initialCode, initialCodeSeq, isSubmitting, onInitialCodeConsumed, submitCode]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;
    void submitCode(code);
  };

  return (
    <div
      {...stylex.props(modalChromeStyles.gateBackdropRoot, effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    >
      <GhostWorkspaceBackdrop effectiveTheme={effectiveTheme} themeChoice={readThemeChoice()} />

      <ModalDialog
        isOpen={true}
        onClose={() => {}}
        isBusy={true}
        preventUnloadWhileBusy={false}
        ariaLabelledBy={titleId}
        initialFocusRef={inputRef}
        surfaceStyle={styles.surface}
      >
        <ModalHeader
          titleId={titleId}
          title="Pair this device"
          icon={
            <span {...stylex.props(styles.iconWrap)} aria-hidden="true">
              <IconLink size={16} />
            </span>
          }
        />

        <form onSubmit={handleSubmit} {...stylex.props(modalChromeStyles.form)}>
          <div {...stylex.props(modalChromeStyles.body, modalChromeStyles.bodySpaced)}>
            <p {...stylex.props(styles.description)}>
              Enter the one-time pairing code from the desktop host to access Tsubasa~ Cloud over your local network.
            </p>

            <div {...stylex.props(modalChromeStyles.fieldGroup)}>
              <label htmlFor={inputId} {...stylex.props(modalChromeStyles.label)}>
                Pairing code
              </label>
              <input
                ref={inputRef}
                id={inputId}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="one-time-code"
                spellCheck={false}
                placeholder="12345678"
                value={code}
                disabled={isSubmitting}
                onChange={(e) => setCode(normalizePairingCode(e.target.value))}
                {...stylex.props(modalChromeStyles.input, styles.codeInput)}
              />
            </div>

            {error && (
              <div role="alert" {...stylex.props(modalChromeStyles.errorBanner)}>
                {error}
              </div>
            )}
          </div>

          <div {...stylex.props(modalChromeStyles.footer)}>
            <button
              type="submit"
              disabled={isSubmitting}
              {...stylex.props(modalChromeStyles.primaryBtn)}
            >
              {isSubmitting ? 'Pairing...' : 'Pair device'}
            </button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}
