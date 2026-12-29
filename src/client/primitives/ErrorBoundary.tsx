import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors, motion, radius, spacing, typography } from '../tokens.stylex.js';
import { readInitialTheme, type EffectiveTheme } from '../utils/theme.js';

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  onReset?: () => void;
  showStack?: boolean;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
}

const styles = stylex.create({
  shell: {
    position: 'fixed',
    inset: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.space6,
    backgroundColor: colors.canvas,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    boxSizing: 'border-box',
    overflow: 'auto',
  },
  card: {
    width: '100%',
    maxWidth: '560px',
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    borderRadius: radius.modal,
    padding: {
      default: spacing.space8,
      '@media (max-width: 768px)': spacing.space5,
    },
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space5,
    boxSizing: 'border-box',
  },
  heading: {
    margin: 0,
    fontSize: typography.fontSizeTitle,
    lineHeight: typography.lineHeightTitle,
    fontWeight: typography.fontWeightTitle,
    color: colors.headingText,
  },
  messageBox: {
    margin: 0,
    padding: spacing.space5,
    backgroundColor: colors.dangerSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    borderRadius: radius.card,
    color: colors.dangerTextOnSurface,
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    overflowWrap: 'anywhere',
  },
  stackBox: {
    margin: 0,
    padding: spacing.space5,
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    borderRadius: radius.card,
    color: colors.secondaryText,
    fontFamily: typography.fontFamilyMono,
    fontSize: typography.fontSizeMeta,
    lineHeight: typography.lineHeightBody,
    maxHeight: '240px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: spacing.space4,
    alignItems: 'center',
  },
  primaryButton: {
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.brandAccent,
    backgroundColor: colors.brandAccent,
    color: colors.brandAccentText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightSection,
    cursor: 'pointer',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentHover,
        borderColor: colors.brandAccentHover,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  secondaryButton: {
    paddingTop: spacing.space3,
    paddingBottom: spacing.space3,
    paddingLeft: spacing.space6,
    paddingRight: spacing.space6,
    borderRadius: radius.button,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightSection,
    cursor: 'pointer',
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
      outlineOffset: '2px',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
});

function resolveBoundaryTheme(): EffectiveTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') {
      return attr;
    }
  }
  return readInitialTheme();
}

function isDebugStackEnabled(explicit?: boolean): boolean {
  if (typeof explicit === 'boolean') return explicit;
  return typeof __TSUBASA_DEBUG__ !== 'undefined' && __TSUBASA_DEBUG__;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  override componentDidCatch(_error: Error, info: React.ErrorInfo): void {
    this.setState({ componentStack: info.componentStack ?? null });
  }

  private readonly handleReset = (): void => {
    this.setState({ error: null, componentStack: null });
    this.props.onReset?.();
  };

  private readonly handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  override render(): React.ReactNode {
    const { error, componentStack } = this.state;
    if (!error) {
      return this.props.children;
    }

    const theme = resolveBoundaryTheme();
    const message = error.message?.trim() || 'An unexpected error occurred while rendering.';
    const showStack = isDebugStackEnabled(this.props.showStack);
    const stackText = [error.stack, componentStack].filter(Boolean).join('\n');

    return (
      <div
        role="alert"
        data-theme={theme}
        {...stylex.props(styles.shell, theme === 'dark' && darkColors)}
      >
        <div {...stylex.props(styles.card)}>
          <h1 {...stylex.props(styles.heading)}>Something went wrong</h1>
          <p {...stylex.props(styles.messageBox)}>{message}</p>
          {showStack && stackText && (
            <pre {...stylex.props(styles.stackBox)}>{stackText}</pre>
          )}
          <div {...stylex.props(styles.actions)}>
            <button
              type="button"
              onClick={this.handleReload}
              {...stylex.props(styles.primaryButton)}
            >
              Reload
            </button>
            <button
              type="button"
              onClick={this.handleReset}
              {...stylex.props(styles.secondaryButton)}
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    );
  }
}
