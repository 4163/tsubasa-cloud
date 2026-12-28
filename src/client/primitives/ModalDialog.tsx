import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, radius } from '../tokens.stylex.js';
import { useDialogLifecycle } from '../hooks/useDialogLifecycle.js';
import { useBeforeUnload } from '../hooks/useBeforeUnload.js';

export interface ModalDialogProps {
  isOpen: boolean;
  onClose: () => void;
  isBusy?: boolean;
  preventUnloadWhileBusy?: boolean;
  ariaLabelledBy?: string;
  ariaLabel?: string;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  onAfterOpen?: () => void;
  mobileFullscreen?: boolean;
  surfaceStyle?: stylex.StyleXStyles;
  children: React.ReactNode;
}

const styles = stylex.create({
  dialog: {
    margin: 'auto',
    padding: 0,
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    maxWidth: {
      default: 'calc(100vw - 32px)',
      '@media (max-width: 768px)': {
        default: 'calc(100vw - 32px)',
        '@media (pointer: coarse)': 'calc(100vw - 24px)',
      },
    },
    maxHeight: {
      default: 'calc(100dvh - 32px)',
      '@media (max-width: 768px)': {
        default: 'calc(100dvh - 32px)',
        '@media (pointer: coarse)': 'calc(100dvh - 24px)',
      },
    },
    overflow: 'visible',
    boxSizing: 'border-box',
    outline: 'none',
    '::backdrop': {
      backgroundColor: colors.modalBackdrop,
    },
  },
  surface: {
    width: '100%',
    maxWidth: '100%',
    backgroundColor: colors.surface,
    borderStyle: 'solid',
    borderColor: colors.border,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    boxSizing: 'border-box',
  },
  surfaceCompact: {
    maxHeight: {
      default: 'calc(100dvh - 32px)',
      '@media (max-width: 768px)': {
        default: 'calc(100dvh - 32px)',
        '@media (pointer: coarse)': 'calc(100dvh - 24px)',
      },
    },
    borderRadius: radius.card,
    borderWidth: '1px',
  },
  surfaceMobileFullscreen: {
    height: {
      default: null,
      '@media (max-width: 768px)': {
        default: null,
        '@media (pointer: coarse)': '100%',
      },
    },
    maxHeight: {
      default: 'calc(100dvh - 32px)',
      '@media (max-width: 768px)': {
        default: 'calc(100dvh - 32px)',
        '@media (pointer: coarse)': '100dvh',
      },
    },
    borderRadius: {
      default: radius.card,
      '@media (max-width: 768px)': {
        default: radius.card,
        '@media (pointer: coarse)': '0px',
      },
    },
    borderWidth: {
      default: '1px',
      '@media (max-width: 768px)': {
        default: '1px',
        '@media (pointer: coarse)': '0px',
      },
    },
    '@media (max-width: 768px)': {
      '@media (pointer: coarse)': {
        width: '100%',
      },
    },
  },
});

export function ModalDialog({
  isOpen,
  onClose,
  isBusy = false,
  preventUnloadWhileBusy = true,
  ariaLabelledBy,
  ariaLabel,
  initialFocusRef,
  onAfterOpen,
  mobileFullscreen = false,
  surfaceStyle,
  children,
}: ModalDialogProps) {
  useBeforeUnload(isOpen && isBusy && preventUnloadWhileBusy);

  const {
    dialogRef,
    handleCancel,
    handleClose,
    handlePointerDown,
    handlePointerUp,
  } = useDialogLifecycle({
    isOpen,
    isLocked: isBusy,
    onClose,
    onAfterOpen,
    initialFocusRef,
    restoreFocusOnUnmount: true,
    respectDiscreteTransitions: true,
    closingAttributeValue: 'true',
    interceptCancel: false,
  });

  return (
    <dialog
      ref={dialogRef}
      data-tsubasa-dialog="modal"
      data-mobile-fullscreen={mobileFullscreen ? 'true' : undefined}
      aria-labelledby={ariaLabelledBy}
      aria-label={ariaLabel}
      onCancel={handleCancel}
      onClose={handleClose}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      {...stylex.props(styles.dialog)}
    >
      <div
        {...stylex.props(
          styles.surface,
          mobileFullscreen ? styles.surfaceMobileFullscreen : styles.surfaceCompact,
          surfaceStyle
        )}
      >
        {children}
      </div>
    </dialog>
  );
}
