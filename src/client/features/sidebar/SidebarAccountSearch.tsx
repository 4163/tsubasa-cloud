import React, { useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, motion, radius, spacing, typography } from '../../tokens.stylex.js';
import { IconClose } from '../../primitives/Icons.js';

export interface SidebarAccountSearchProps {
  value: string;
  onChange: (nextValue: string) => void;
  onClear: () => void;
  onEscapeKey?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
}

const styles = stylex.create({
  wrapper: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    flexShrink: 0,
    backgroundColor: colors.surface,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.borderSubtle,
    boxSizing: 'border-box',
  },
  input: {
    width: '100%',
    height: '32px',
    borderWidth: '0px',
    borderRadius: radius.none,
    backgroundColor: 'transparent',
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    paddingTop: '0px',
    paddingBottom: '0px',
    paddingLeft: spacing.space4,
    paddingRight: spacing.space4,
    boxSizing: 'border-box',
    outline: 'none',
    minWidth: 0,
    '::placeholder': {
      color: colors.dimText,
    },
    ':focus-visible': {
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
  inputWithClear: {
    paddingRight: '36px',
    '@media (pointer: coarse)': {
      paddingRight: '44px',
    },
  },
  clearBtn: {
    position: 'absolute',
    right: spacing.space1,
    top: '50%',
    transform: 'translateY(-50%)',
    width: '24px',
    height: '24px',
    padding: '0px',
    borderWidth: '0px',
    borderRadius: radius.compact,
    backgroundColor: 'transparent',
    color: colors.secondaryText,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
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
      outlineOffset: '-2px',
    },
    '@media (pointer: coarse)': {
      minWidth: '36px',
      minHeight: '36px',
    },
  },
});

export function SidebarAccountSearch({
  value,
  onChange,
  onClear,
  onEscapeKey,
}: SidebarAccountSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const hasValue = value.length > 0;

  return (
    <div {...stylex.props(styles.wrapper)}>
      <input
        ref={inputRef}
        type="text"
        value={value}
        placeholder="Find accounts..."
        aria-label="Find accounts"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            return;
          }
          if (e.key === 'Escape') {
            if (hasValue) {
              e.preventDefault();
              e.stopPropagation();
              onClear();
              return;
            }
            onEscapeKey?.(e);
          }
        }}
        {...stylex.props(styles.input, hasValue && styles.inputWithClear)}
      />
      {hasValue && (
        <button
          type="button"
          aria-label="Clear account search"
          title="Clear"
          onClick={() => {
            onClear();
            inputRef.current?.focus();
          }}
          {...stylex.props(styles.clearBtn)}
        >
          <IconClose size={12} />
        </button>
      )}
    </div>
  );
}
