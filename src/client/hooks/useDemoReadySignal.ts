import { useEffect } from 'react';

export function useDemoReadySignal(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || window.parent === window) return;

    const rafId = window.requestAnimationFrame(() => {
      window.parent.postMessage({ type: 'tsubasa:demo-ready' }, window.location.origin);
    });

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);
}
