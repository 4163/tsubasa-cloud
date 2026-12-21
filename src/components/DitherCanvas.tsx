import { useLayoutEffect, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { registerDitherSurface } from '../ditherCursor';
import {
  createDitherSurfaceCache,
  renderDither,
  type DitherCanvasVariant,
  type DitherSurfaceCache,
} from '../ditherRenderer';

export type { DitherCanvasVariant };

export interface DitherCanvasProps {
  isDark: boolean;
  variant?: DitherCanvasVariant;
  shiftMobilePalette?: boolean;
}

const styles = stylex.create({
  canvasFull: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    display: 'block',
    pointerEvents: 'none',
    userSelect: 'none',
    imageRendering: 'pixelated',
  },
  canvasHomeTop: {
    position: 'absolute',
    top: '56px',
    left: 0,
    right: 0,
    width: '100%',
    height: '560px',
    display: 'block',
    pointerEvents: 'none',
    userSelect: 'none',
    imageRendering: 'pixelated',
    '@media (max-width: 768px)': {
      height: '480px',
    },
  },
  canvasHomeBottom: {
    position: 'absolute',
    top: '616px',
    left: 0,
    right: 0,
    bottom: 0,
    width: '100%',
    height: 'calc(100% - 616px)',
    display: 'block',
    pointerEvents: 'none',
    userSelect: 'none',
    imageRendering: 'pixelated',
    '@media (max-width: 768px)': {
      top: '536px',
      height: 'calc(100% - 536px)',
    },
  },
});

const MOBILE_MEDIA_QUERY = '(max-width: 768px)';

export function DitherCanvas({
  isDark,
  variant = 'home-top',
  shiftMobilePalette = variant === 'policy',
}: DitherCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cacheRef = useRef<DitherSurfaceCache | null>(null);
  if (cacheRef.current === null) {
    cacheRef.current = createDitherSurfaceCache();
  }

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const surface = cacheRef.current;
    if (!canvas || !surface) return;

    const unregisterCursor = registerDitherSurface(surface);
    const mobileMedia = window.matchMedia(MOBILE_MEDIA_QUERY);
    const draw = () => {
      const capPolicyEdge = variant === 'policy' && shiftMobilePalette && mobileMedia.matches;
      renderDither(canvas, surface, isDark, variant, capPolicyEdge);
    };
    draw();

    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    mobileMedia.addEventListener('change', draw);

    return () => {
      observer.disconnect();
      mobileMedia.removeEventListener('change', draw);
      unregisterCursor();
    };
  }, [isDark, variant, shiftMobilePalette]);

  const canvasStyle =
    variant === 'home-top'
      ? styles.canvasHomeTop
      : variant === 'home-bottom'
        ? styles.canvasHomeBottom
        : styles.canvasFull;

  return <canvas ref={canvasRef} aria-hidden="true" {...stylex.props(canvasStyle)} />;
}
