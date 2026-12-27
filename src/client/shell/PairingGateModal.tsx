import { useCallback, useEffect, useId, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { client } from '../api.js';
import { colors, darkColors, radius, spacing, typography } from '../tokens.stylex.js';
import { IconLink } from '../primitives/Icons.js';
import { ModalDialog } from '../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../primitives/ModalChrome.js';
import { useResolvedTheme } from '../hooks/useResolvedTheme.js';
import { readThemeChoice } from '../utils/theme.js';
import { applyWindowTitle, BASE_WINDOW_TITLE } from '../utils/windowTitle.js';
import { readResponseError } from '../utils/workspaceHelpers.js';
import { GhostWorkspaceBackdrop } from './GhostWorkspaceBackdrop.js';

const styles = stylex.create({
  root: {
    position: 'fixed',
    inset: 0,
    backgroundColor: colors.canvas,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    overflow: 'hidden',
  },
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
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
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
  form: {
    display: 'flex',
    flexDirection: 'column',
  },
});

export interface PairingGateModalProps {
  initialCode?: string | null;
  onPaired: () => void;
}

export function PairingGateModal({ initialCode = null, onPaired }: PairingGateModalProps) {
  const effectiveTheme = useResolvedTheme();
  const titleId = useId();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const autoSubmittedRef = useRef(false);
  const [code, setCode] = useState(initialCode ?? '');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  const submitCode = useCallback(
    async (rawCode: string) => {
      const trimmed = rawCode.trim();
      if (!trimmed) {
        setError('Enter the pairing code shown on desktop.');
        return;
      }
      setIsSubmitting(true);
      setError(null);
      try {
        const res = await client.api.lan.pair.$post({ json: { code: trimmed } });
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
    if (autoSubmittedRef.current || !initialCode) return;
    autoSubmittedRef.current = true;
    setCode(initialCode);
    void submitCode(initialCode);
  }, [initialCode, submitCode]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;
    void submitCode(code);
  };

  return (
    <div
      {...stylex.props(styles.root, effectiveTheme === 'dark' && darkColors)}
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

        <form onSubmit={handleSubmit} {...stylex.props(styles.form)}>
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
                autoComplete="one-time-code"
                spellCheck={false}
                placeholder="ABCD-1234"
                value={code}
                disabled={isSubmitting}
                onChange={(e) => setCode(e.target.value)}
                {...stylex.props(modalChromeStyles.input, styles.codeInput)}
              />
            </div>

            {error && (
              <div role="alert" {...stylex.props(styles.errorBanner)}>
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
