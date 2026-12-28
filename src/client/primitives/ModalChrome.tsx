import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, layout, spacing, radius, typography, motion } from '../tokens.stylex.js';
import { useTapActivation } from '../hooks/useTapActivation.js';
import { IconClose } from './Icons.js';

export const modalChromeStyles = stylex.create({
  header: {
    minHeight: layout.drawerHeaderHeight,
    paddingTop: {
      default: '0px',
      '@media (max-width: 768px)': {
        default: '0px',
        '@media (pointer: coarse)': 'env(safe-area-inset-top, 0px)',
      },
    },
    paddingLeft: {
      default: spacing.space5,
      '@media (max-width: 768px)': {
        default: spacing.space5,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space5,
      '@media (max-width: 768px)': {
        default: spacing.space5,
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
    backgroundColor: colors.surface,
    flexShrink: 0,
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
  titleEllipsis: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  closeBtn: {
    backgroundColor: 'transparent',
    borderWidth: '0px',
    cursor: 'pointer',
    color: colors.secondaryText,
    padding: spacing.space1,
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
      color: colors.secondaryText,
      backgroundColor: 'transparent',
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minWidth: '44px',
      minHeight: '44px',
    },
  },
  form: {
    display: 'flex',
    flexDirection: 'column',
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  body: {
    padding: {
      default: spacing.space5,
      '@media (max-width: 768px)': {
        default: spacing.space5,
        '@media (pointer: coarse)': '12px max(12px, env(safe-area-inset-right, 0px)) 12px max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space3,
    backgroundColor: colors.surface,
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  bodySpaced: {
    gap: spacing.space4,
  },
  footer: {
    paddingLeft: {
      default: spacing.space5,
      '@media (max-width: 768px)': {
        default: spacing.space5,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-left, 0px))',
      },
    },
    paddingRight: {
      default: spacing.space5,
      '@media (max-width: 768px)': {
        default: spacing.space5,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-right, 0px))',
      },
    },
    paddingTop: spacing.space3,
    paddingBottom: {
      default: spacing.space3,
      '@media (max-width: 768px)': {
        default: spacing.space3,
        '@media (pointer: coarse)': 'max(12px, env(safe-area-inset-bottom, 0px))',
      },
    },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.surface,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.space2,
    flexShrink: 0,
    '@media (max-width: 768px)': {
      flexWrap: 'wrap',
    },
  },
  footerWrap: {
    flexWrap: 'wrap',
  },
  footerGapLg: {
    gap: spacing.space3,
  },
  fieldGroup: {
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space2,
  },
  label: {
    fontSize: typography.fontSizeMeta,
    fontWeight: typography.fontWeightSection,
    color: colors.secondaryText,
  },
  input: {
    height: '34px',
    backgroundColor: colors.surfaceAlt,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    borderRadius: radius.compact,
    paddingLeft: spacing.space3,
    paddingRight: spacing.space3,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    color: colors.primaryText,
    outline: 'none',
    boxSizing: 'border-box',
    transition: motion.transitionFast,
    ':focus': {
      borderColor: colors.accentGold,
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
    '::placeholder': {
      color: colors.dimText,
    },
    ':disabled': {
      opacity: 0.6,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
      fontSize: '16px',
    },
  },
  errorMessage: {
    fontSize: typography.fontSizeMeta,
    color: colors.dangerTextOnSurface,
    fontFamily: typography.fontFamilyMono,
  },
  cancelBtn: {
    height: '32px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    borderRadius: radius.compact,
    backgroundColor: 'transparent',
    color: colors.secondaryText,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: '500',
    cursor: 'pointer',
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.rowHover,
        color: colors.primaryText,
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
      opacity: 0.5,
      backgroundColor: 'transparent',
      color: colors.secondaryText,
      borderColor: colors.border,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  cancelBtnSurface: {
    backgroundColor: colors.surface,
    ':disabled': {
      backgroundColor: colors.surface,
    },
  },
  primaryBtn: {
    height: '32px',
    paddingLeft: spacing.space5,
    paddingRight: spacing.space5,
    borderRadius: radius.compact,
    backgroundColor: colors.brandAccent,
    color: colors.brandAccentText,
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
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
      opacity: 0.5,
      cursor: 'not-allowed',
    },
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
  dangerBtn: {
    height: '32px',
    paddingLeft: spacing.space5,
    paddingRight: spacing.space5,
    borderRadius: radius.compact,
    backgroundColor: colors.danger,
    color: colors.dangerText,
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    fontWeight: typography.fontWeightTitle,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space2,
    outline: 'none',
    transition: motion.transitionFast,
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        backgroundColor: colors.dangerHover,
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
  coarseTallBtn: {
    '@media (pointer: coarse)': {
      minHeight: '44px',
    },
  },
});

export interface ModalHeaderProps {
  titleId: string;
  title: React.ReactNode;
  icon?: React.ReactNode;
  onClose?: () => void;
  isBusy?: boolean;
  closeAriaLabel?: string;
  closeIconSize?: number;
  titleEllipsis?: boolean;
  headerStyle?: stylex.StyleXStyles;
}

export function ModalHeader({
  titleId,
  title,
  icon,
  onClose,
  isBusy = false,
  closeAriaLabel = 'Close dialog',
  closeIconSize = 16,
  titleEllipsis = false,
  headerStyle,
}: ModalHeaderProps) {
  const tap = useTapActivation(titleId);
  return (
    <div {...stylex.props(modalChromeStyles.header, headerStyle)}>
      <div {...stylex.props(modalChromeStyles.titleGroup)}>
        {icon}
        <h2
          id={titleId}
          {...stylex.props(
            modalChromeStyles.title,
            titleEllipsis && modalChromeStyles.titleEllipsis
          )}
        >
          {title}
        </h2>
      </div>
      {onClose && (
        <button
          type="button"
          {...stylex.props(modalChromeStyles.closeBtn)}
          {...tap(onClose)}
          disabled={isBusy}
          aria-label={closeAriaLabel}
          title="Close"
        >
          <IconClose size={closeIconSize} />
        </button>
      )}
    </div>
  );
}
