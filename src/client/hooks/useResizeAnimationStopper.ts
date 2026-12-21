import { useEffect } from 'react';

export function useResizeAnimationStopper(delayMs = 150): void {
  useEffect(() => {
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const handleResize = () => {
      document.body.classList.add('resize-animation-stopper');
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        document.body.classList.remove('resize-animation-stopper');
      }, delayMs);
    };

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
      }
      document.body.classList.remove('resize-animation-stopper');
    };
  }, [delayMs]);
}
