import { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, motion, typography } from '../tokens.stylex.js';
import { maskEmail } from '../utils/format.js';

function isNodeSelected(el: HTMLElement | null): boolean {
  if (!el || typeof window === 'undefined') return false;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;

  const anchor = selection.anchorNode;
  const focus = selection.focusNode;
  if ((anchor && el.contains(anchor)) || (focus && el.contains(focus))) {
    return true;
  }
  if (typeof selection.containsNode === 'function') {
    return selection.containsNode(el, true);
  }
  return false;
}

const selectionSubscribers = new Set<(isCollapsed: boolean) => void>();

function notifySelectionSubscribers() {
  const selection = typeof window !== 'undefined' ? window.getSelection() : null;
  const isCollapsed = !selection || selection.rangeCount === 0 || selection.isCollapsed;
  for (const listener of selectionSubscribers) {
    listener(isCollapsed);
  }
}

function subscribeSelectionChange(listener: (isCollapsed: boolean) => void): () => void {
  if (selectionSubscribers.size === 0 && typeof document !== 'undefined') {
    document.addEventListener('selectionchange', notifySelectionSubscribers);
  }
  selectionSubscribers.add(listener);
  return () => {
    selectionSubscribers.delete(listener);
    if (selectionSubscribers.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener('selectionchange', notifySelectionSubscribers);
    }
  };
}

function useEmailSelection(spanRef: React.RefObject<HTMLSpanElement | null>, enabled = true) {
  const [isSelected, setIsSelected] = useState(false);

  useEffect(() => {
    if (!enabled && !isSelected) return;
    return subscribeSelectionChange((isCollapsed) => {
      setIsSelected(!isCollapsed && isNodeSelected(spanRef.current));
    });
  }, [enabled, isSelected, spanRef]);

  return [isSelected, setIsSelected] as const;
}

const styles = stylex.create({
  redactedEmail: {
    fontSize: typography.fontSizeBadge,
    fontFamily: typography.fontFamilyMono,
    color: colors.secondaryText,
    userSelect: 'text',
    cursor: 'default',
    transition: motion.transitionFast,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    letterSpacing: '0.02em',
    '@media (hover: hover) and (pointer: fine)': {
      ':hover': {
        color: colors.primaryText,
      },
    },
  },
  redactedEmailRevealed: {
    color: colors.primaryText,
  },
  toggle: {
    backgroundColor: 'transparent',
    borderWidth: 0,
    padding: 0,
    textAlign: 'left',
    maxWidth: '100%',
  },
  selectable: {
    userSelect: 'text',
  },
  clickable: {
    cursor: 'pointer',
  },
});

export function EmailToggle({
  email,
  style,
  selectionMode = false,
}: {
  email: string;
  style?: stylex.StyleXStyles;
  selectionMode?: boolean;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  const [selected, setSelected] = useEmailSelection(spanRef, active);
  const revealed = active || selected;
  const masked = maskEmail(email);
  if (selectionMode || masked === email) {
    return (
      <span {...stylex.props(styles.redactedEmail, style, selectionMode && styles.clickable)}>
        {masked}
      </span>
    );
  }

  return (
    <button
      type="button"
      {...stylex.props(
        styles.redactedEmail,
        styles.toggle,
        styles.clickable,
        style,
        revealed && styles.redactedEmailRevealed
      )}
      aria-label={revealed ? `Hide email ${email}` : `Show email ${masked}`}
      onClick={(event) => {
        if (event.detail && isNodeSelected(event.currentTarget)) return;
        event.currentTarget.focus({ preventScroll: true });
        setActive(!revealed);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse' || !active) return;
        setSelected(isNodeSelected(spanRef.current));
        setActive(false);
      }}
      onBlur={() => setActive(false)}
    >
      <span ref={spanRef} {...stylex.props(styles.selectable)}>{revealed ? email : masked}</span>
    </button>
  );
}

export interface RedactedEmailProps {
  email: string;
  prefix?: string;
  style?: stylex.StyleXStyles;
  stopClickPropagation?: boolean;
}

export function RedactedEmail({
  email,
  prefix,
  style,
  stopClickPropagation = false,
}: RedactedEmailProps) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const masked = useMemo(() => maskEmail(email), [email]);
  const [isSelected, setIsSelected] = useEmailSelection(spanRef);

  const isRevealed = isHovered || isSelected;

  return (
    <span
      ref={spanRef}
      {...stylex.props(styles.redactedEmail, style, isRevealed && styles.redactedEmailRevealed)}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return;
        setIsHovered(true);
        if (spanRef.current) {
          setIsSelected(isNodeSelected(spanRef.current));
        }
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return;
        setIsHovered(false);
        if (spanRef.current) {
          setIsSelected(isNodeSelected(spanRef.current));
        }
      }}
      onPointerCancel={() => {
        setIsHovered(false);
      }}
      onClick={
        stopClickPropagation
          ? (e) => {
              e.stopPropagation();
            }
          : undefined
      }
    >
      {prefix}
      {isRevealed ? email : masked}
    </span>
  );
}
