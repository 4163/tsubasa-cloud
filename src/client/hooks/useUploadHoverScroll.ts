import { useCallback, useEffect, useRef } from 'react';

interface UploadHoverScrollOptions {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  contextKey: string;
  isEligibleTarget: (target: EventTarget | null) => boolean;
}

const HOVER_DURATION_MS = 400;
const HOVER_RADIUS_PX = 8;

export function useUploadHoverScroll(options: UploadHoverScrollOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<{ x: number; y: number } | null>(null);
  const latestPointRef = useRef({ x: 0, y: 0 });
  const consumedRef = useRef(false);

  const cancelHover = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    anchorRef.current = null;
  }, []);

  const resetHover = useCallback(() => {
    cancelHover();
    consumedRef.current = false;
  }, [cancelHover]);

  const updateHover = useCallback((x: number, y: number) => {
    if (!optionsRef.current.enabled || consumedRef.current) return;
    latestPointRef.current.x = x;
    latestPointRef.current.y = y;
    const anchor = anchorRef.current;
    if (anchor && Math.hypot(x - anchor.x, y - anchor.y) <= HOVER_RADIUS_PX) return;
    cancelHover();
    anchorRef.current = { x, y };
    const contextKey = optionsRef.current.contextKey;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      anchorRef.current = null;
      const { enabled, viewportRef, isEligibleTarget } = optionsRef.current;
      const viewport = viewportRef.current;
      const point = latestPointRef.current;
      if (
        !enabled || !viewport || viewport.closest('[inert]') ||
        contextKey !== optionsRef.current.contextKey
      ) return;
      const target = document.elementFromPoint(point.x, point.y);
      if (!target || !viewport.parentElement?.contains(target) || !isEligibleTarget(target)) return;
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      consumedRef.current = true;
      viewport.scrollTo({
        top: viewport.scrollHeight,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }, HOVER_DURATION_MS);
  }, [cancelHover]);

  useEffect(() => {
    resetHover();
    return resetHover;
  }, [options.enabled, options.contextKey, resetHover]);

  return { updateHover, cancelHover, resetHover };
}
