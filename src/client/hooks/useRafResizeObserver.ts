import { useEffect, useRef } from 'react';
import type React from 'react';

export interface UseRafResizeObserverOptions {
  targetRef: React.RefObject<HTMLElement | null>;
  onResize: () => void;
  onFontsReady?: (el: HTMLElement) => void;
  enabled?: boolean;
}

export function useRafResizeObserver({
  targetRef,
  onResize,
  onFontsReady,
  enabled = true,
}: UseRafResizeObserverOptions): void {
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const onFontsReadyRef = useRef(onFontsReady);
  onFontsReadyRef.current = onFontsReady;

  useEffect(() => {
    if (!enabled) return;
    const el = targetRef.current;
    if (!el) return;

    let rafId = 0;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (rafId !== 0) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          onResizeRef.current();
        });
      });
      observer.observe(el);
    }

    let cancelled = false;
    if (onFontsReadyRef.current && typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (cancelled) return;
        onFontsReadyRef.current?.(el);
      });
    }

    return () => {
      cancelled = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [targetRef, enabled]);
}
