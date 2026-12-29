import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useMediaQuery } from '../hooks/useBeforeUnload.js';
import { useRafResizeObserver } from '../hooks/useRafResizeObserver.js';
import { spacing } from '../tokens.stylex.js';
import { resolvePortalCompact } from '../utils/actionPortalLayout.js';

export interface SplitPortalLayoutResult {
  splitPortal: boolean;
  primaryCompact: boolean;
  actionsCompact: boolean;
  portalRef: RefObject<HTMLDivElement | null>;
  commandSlotRef: RefObject<HTMLDivElement | null>;
  actionsRef: RefObject<HTMLDivElement | null>;
}

function innerWidth(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

function expandedWidth(group: HTMLElement): number {
  const originals = new Map<HTMLElement, string | null>();
  function override(element: HTMLElement, styles: Partial<CSSStyleDeclaration>) {
    if (!originals.has(element)) originals.set(element, element.getAttribute('style'));
    Object.assign(element.style, styles);
  }

  try {
    override(group, {
      width: 'max-content',
      maxWidth: 'none',
      flexShrink: '0',
      flexWrap: 'nowrap',
      paddingLeft: '0',
      paddingRight: '0',
    });
    for (const label of group.querySelectorAll<HTMLElement>('[data-compact-label="true"]')) {
      override(label, { display: 'inline' });
    }
    for (const short of group.querySelectorAll<HTMLElement>('[data-compact-short="true"]')) {
      override(short, { display: 'none' });
    }
    for (const button of group.querySelectorAll<HTMLElement>('[data-compact-btn]')) {
      const padding = button.dataset.compactBtn === 'primary' ? spacing.space5 : spacing.space4;
      override(button, { width: 'auto', paddingLeft: padding, paddingRight: padding });
    }
    for (const badge of group.querySelectorAll<HTMLElement>('[data-badge-btn="true"]')) {
      override(badge, { maxWidth: 'none', flexShrink: '0' });
    }
    return group.getBoundingClientRect().width;
  } finally {
    for (const [element, original] of originals) {
      if (original === null) element.removeAttribute('style');
      else element.setAttribute('style', original);
    }
  }
}

export function useActionPortalLayout(
  primarySignature: string,
  hasSelectionActions = false,
  selectionSignature = primarySignature,
): SplitPortalLayoutResult {
  const isNarrowViewport = useMediaQuery('(max-width: 768px)');
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const splitPortal = isNarrowViewport || isCoarsePointer;
  const portalRef = useRef<HTMLDivElement>(null);
  const commandSlotRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const lastWidthRef = useRef(0);
  const lastPrimarySignature = useRef<string | null>(null);
  const lastSelectionSignature = useRef<string | null>(null);
  const [compact, setCompact] = useState({ primaryCompact: false, actionsCompact: false });

  const measure = useCallback(() => {
    const portal = portalRef.current;
    const commands = commandSlotRef.current;
    if (!splitPortal || !portal || !commands) return;
    const actions = hasSelectionActions ? actionsRef.current : null;
    const width = innerWidth(portal);
    lastWidthRef.current = width;
    if (width <= 0) return;
    const actionsWidth = actions ? innerWidth(actions) : 0;
    const fullPrimary = expandedWidth(commands);
    const fullActions = actions ? expandedWidth(actions) : 0;
    const samePrimary = lastPrimarySignature.current === primarySignature;
    const sameSelection = lastSelectionSignature.current === selectionSignature;
    lastPrimarySignature.current = primarySignature;
    lastSelectionSignature.current = actions ? selectionSignature : null;
    setCompact(previous => {
      const primaryCompact = resolvePortalCompact(fullPrimary, width, samePrimary && previous.primaryCompact);
      const actionsCompact = actions !== null &&
        resolvePortalCompact(fullActions, actionsWidth, sameSelection && previous.actionsCompact);
      if (primaryCompact === previous.primaryCompact && actionsCompact === previous.actionsCompact) {
        return previous;
      }
      return { primaryCompact, actionsCompact };
    });
  }, [splitPortal, hasSelectionActions, primarySignature, selectionSignature]);

  useLayoutEffect(measure, [measure, isCoarsePointer]);

  useRafResizeObserver({
    targetRef: portalRef,
    enabled: splitPortal,
    onResize: () => {
      const portal = portalRef.current;
      if (portal && innerWidth(portal) !== lastWidthRef.current) measure();
    },
    onFontsReady: measure,
  });

  return { splitPortal, ...compact, portalRef, commandSlotRef, actionsRef };
}
