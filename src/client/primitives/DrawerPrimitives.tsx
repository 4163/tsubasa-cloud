import React, { useEffect, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../tokens.stylex.js';
import { useDialogLifecycle } from '../hooks/useDialogLifecycle.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
import { IconClose } from './Icons.js';
import { useBeforeUnload } from '../hooks/useBeforeUnload.js';

const styles = stylex.create({
  dialog: {
    position: 'fixed',
    inset: {
      default: '0 0 0 auto',
      '@media (max-width: 768px)': {
        default: '0 0 auto 0',
        '@media (pointer: coarse)': '0',
      },
    },
    margin: 0,
    padding: 0,
    borderWidth: '0px',
    backgroundColor: 'transparent',
    color: 'inherit',
    outline: 'none',
    overflow: 'hidden',
    width: {
      default: layout.drawerWidth,
      '@media (max-width: 768px)': '100vw',
    },
    maxWidth: '100vw',
    height: {
      default: '100dvh',
      '@media (max-width: 768px)': {
        default: 'auto',
        '@media (pointer: coarse)': '100dvh',
      },
    },
    maxHeight: {
      default: '100dvh',
      '@media (max-width: 768px)': {
        default: '92dvh',
        '@media (pointer: coarse)': '100dvh',
      },
    },
    '::backdrop': {
      backgroundColor: colors.modalBackdrop,
    },
  },
  dialogHideMobileBackdrop: {
    '::backdrop': {
      backgroundColor: {
        default: colors.modalBackdrop,
        '@media (max-width: 768px)': 'transparent',
      },
    },
  },
  drawerSurface: {
    position: 'relative',
    width: '100%',
    height: '100%',
    maxHeight: {
      default: '100%',
      '@media (max-width: 768px)': {
        default: 'inherit',
        '@media (pointer: coarse)': '100%',
      },
    },
    backgroundColor: colors.surface,
    borderLeftWidth: {
      default: '1px',
      '@media (max-width: 768px)': '0px',
    },
    borderLeftStyle: 'solid',
    borderLeftColor: colors.borderSubtle,
    borderBottomWidth: {
      default: '0px',
      '@media (max-width: 768px)': {
        default: '1px',
        '@media (pointer: coarse)': '0px',
      },
    },
    borderBottomStyle: 'solid',
    borderBottomColor: colors.border,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    overflow: 'hidden',
  },
  drawerHeader: {
    minHeight: layout.drawerHeaderHeight,
    paddingTop: {
      default: '0px',
      '@media (max-width: 768px)': {
        default: '0px',
        '@media (pointer: coarse)': 'env(safe-area-inset-top, 0px)',
      },
    },
    paddingLeft: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-right, 0px))',
      },
    },
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space3,
    flexShrink: 0,
    backgroundColor: colors.surface,
    boxSizing: 'border-box',
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space3,
    minWidth: 0,
  },
  title: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeSection,
    fontWeight: typography.fontWeightTitle,
    color: colors.primaryText,
    margin: 0,
  },
  closeBtn: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    cursor: 'pointer',
    color: colors.secondaryText,
    padding: spacing.space2,
    borderRadius: radius.compact,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.35,
      cursor: 'not-allowed',
      backgroundColor: 'transparent',
      color: colors.secondaryText,
    },
    '@media (pointer: coarse)': {
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  sectionHeaderBand: {
    minHeight: '32px',
    paddingTop: spacing.space1,
    paddingBottom: spacing.space1,
    paddingLeft: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space6,
      '@media (max-width: 768px)': {
        default: spacing.space6,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-right, 0px))',
      },
    },
    backgroundColor: colors.surfaceAlt,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.space2,
    boxSizing: 'border-box',
  },
  sectionTitle: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeTableHeader,
    fontWeight: typography.fontWeightSection,
    textTransform: 'uppercase',
    letterSpacing: '0.05em',
    color: colors.secondaryText,
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: spacing.space2,
  },
  sectionCountBadge: {
    height: '18px',
    paddingLeft: spacing.space2,
    paddingRight: spacing.space2,
    borderRadius: radius.compact,
    backgroundColor: colors.surface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBadge,
    fontWeight: typography.fontWeightBadge,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryText,
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
  },
  btnPrimary: {
    height: '26px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccent,
    color: colors.brandAccentText,
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.brandAccentHover,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.45,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
    },
  },
  btnSecondary: {
    height: '26px',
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
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        borderColor: colors.primaryText,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.45,
      backgroundColor: colors.surfaceAlt,
      color: colors.secondaryText,
      borderColor: colors.borderSubtle,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
    },
  },
  btnDanger: {
    height: '26px',
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    borderRadius: radius.compact,
    backgroundColor: colors.dangerSurface,
    color: colors.dangerTextOnSurface,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.dangerBorder,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightTitle,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.danger,
        borderColor: colors.danger,
        color: colors.dangerText,
      },
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '1px',
    },
    ':disabled': {
      opacity: 0.45,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      paddingLeft: spacing.space4,
      paddingRight: spacing.space4,
    },
  },
});

const BUTTON_VARIANT_STYLES = {
  primary: styles.btnPrimary,
  secondary: styles.btnSecondary,
  danger: styles.btnDanger,
} as const;

export interface DrawerSectionHeaderProps {
  icon?: React.ReactNode;
  title: string;
  count: number | string;
}

export function DrawerSectionHeader({ icon, title, count }: DrawerSectionHeaderProps) {
  return (
    <div {...stylex.props(styles.sectionHeaderBand)}>
      <h3 {...stylex.props(styles.sectionTitle)}>
        {icon}
        <span>{title}</span>
      </h3>
      <span {...stylex.props(styles.sectionCountBadge)}>{count}</span>
    </div>
  );
}

export interface DrawerButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'style'> {
  variant: 'primary' | 'secondary' | 'danger';
  immediate?: boolean;
  pressInOnly?: boolean;
  style?: stylex.StyleXStyles;
}

export function DrawerButton({
  variant,
  immediate = false,
  pressInOnly,
  style,
  type = 'button',
  onClick,
  onPointerDown,
  onPointerCancel,
  children,
  ...rest
}: DrawerButtonProps) {
  const tap = useTapActivation();
  const pendingEventRef = useRef<React.MouseEvent<HTMLButtonElement> | null>(null);
  const tapHandlers = tap<HTMLButtonElement>(
    () => {
      const event = pendingEventRef.current;
      pendingEventRef.current = null;
      if (event) onClick?.(event);
    },
    { immediate: immediate || type === 'submit', pressInOnly }
  );

  return (
    <button
      type={type}
      {...rest}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (!event.defaultPrevented) tapHandlers.onPointerDown(event);
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        tapHandlers.onPointerCancel(event);
      }}
      onClick={(event) => {
        if (!onClick) return;
        pendingEventRef.current = event;
        tapHandlers.onClick(event);
      }}
      {...stylex.props(BUTTON_VARIANT_STYLES[variant], style)}
    >
      {children}
    </button>
  );
}

export type DrawerSheetDragProps = Pick<
  React.DOMAttributes<HTMLDialogElement>,
  'onDragEnter' | 'onDragOver' | 'onDragLeave' | 'onDrop'
>;

export interface DrawerSheetProps extends DrawerSheetDragProps {
  isOpen: boolean;
  isLocked?: boolean;
  onClose: () => void;
  onCloseStart?: () => void;
  ariaLabel: string;
  title: string;
  icon: React.ReactNode;
  closeAriaLabel?: string;
  hideMobileBackdrop?: boolean;
  requestCloseRef?: React.MutableRefObject<((afterClose?: () => void) => void) | null>;
  children: React.ReactNode;
}

export function DrawerSheet({
  isOpen,
  isLocked = false,
  onClose,
  onCloseStart,
  ariaLabel,
  title,
  icon,
  closeAriaLabel = 'Close drawer',
  hideMobileBackdrop = false,
  requestCloseRef,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  children,
}: DrawerSheetProps) {
  useBeforeUnload(isLocked);
  const tap = useTapActivation(ariaLabel);

  const {
    dialogRef,
    requestClose,
    handleCancel,
    handleClose,
    handlePointerDown,
    handlePointerUp,
  } = useDialogLifecycle({
    isOpen,
    isLocked,
    onClose,
    onCloseStart,
  });

  useEffect(() => {
    if (!requestCloseRef) return;
    requestCloseRef.current = requestClose;
    return () => {
      requestCloseRef.current = null;
    };
  }, [requestCloseRef, requestClose]);

  if (!isOpen) return null;

  return (
    <dialog
      ref={dialogRef}
      data-tsubasa-dialog="drawer-sheet"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      aria-label={ariaLabel}
      onCancel={handleCancel}
      onClose={handleClose}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      {...stylex.props(styles.dialog, hideMobileBackdrop && styles.dialogHideMobileBackdrop)}
    >
      <div {...stylex.props(styles.drawerSurface)}>
        <div {...stylex.props(styles.drawerHeader)}>
          <div {...stylex.props(styles.titleGroup)}>
            {icon}
            <h2 {...stylex.props(styles.title)}>{title}</h2>
          </div>
          <button
            type="button"
            {...stylex.props(styles.closeBtn)}
            {...tap(() => requestClose())}
            disabled={isLocked}
            aria-label={closeAriaLabel}
            title="Close"
          >
            <IconClose size={16} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
