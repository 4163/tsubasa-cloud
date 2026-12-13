import type { DitherSurfaceCache } from './ditherRenderer';

const activeSurfaces = new Set<DitherSurfaceCache>();
let cursorListenersAttached = false;
let isTextureCursorActive = false;

function setTextureCursor(active: boolean): void {
  if (active === isTextureCursorActive) return;
  isTextureCursorActive = active;
  document.documentElement.style.cursor = active ? 'text' : '';
}

function handlePointerMove(e: PointerEvent): void {
  if (e.pointerType === 'touch') {
    setTextureCursor(false);
    return;
  }

  const target = e.target instanceof Element ? e.target : null;
  if (target?.closest('header, footer, a, button, [data-demo-window]')) {
    setTextureCursor(false);
    return;
  }

  const { pageX, pageY } = e;
  let onTransitionPixel = false;

  for (const surface of activeSurfaces) {
    const { width, height, docLeft, docTop, rectWidth, rectHeight, ditherMap } = surface;
    if (
      width === 0 ||
      height === 0 ||
      rectWidth <= 0 ||
      rectHeight <= 0 ||
      pageX < docLeft ||
      pageX >= docLeft + rectWidth ||
      pageY < docTop ||
      pageY >= docTop + rectHeight
    ) {
      continue;
    }

    const cx = Math.floor(((pageX - docLeft) / rectWidth) * width);
    const cy = Math.floor(((pageY - docTop) / rectHeight) * height);
    if (cx >= 0 && cx < width && cy >= 0 && cy < height && ditherMap[cy * width + cx] !== 0) {
      onTransitionPixel = true;
    }
    break;
  }

  setTextureCursor(onTransitionPixel);
}

function handlePointerClear(): void {
  setTextureCursor(false);
}

function handleDocumentMouseLeave(e: MouseEvent): void {
  if (e.relatedTarget === null) {
    setTextureCursor(false);
  }
}

function attachCursorListeners(): void {
  if (cursorListenersAttached) return;
  cursorListenersAttached = true;
  window.addEventListener('pointermove', handlePointerMove);
  window.addEventListener('pointerleave', handlePointerClear);
  window.addEventListener('blur', handlePointerClear);
  document.addEventListener('mouseleave', handleDocumentMouseLeave);
}

function detachCursorListenersIfEmpty(): void {
  if (!cursorListenersAttached || activeSurfaces.size > 0) return;
  cursorListenersAttached = false;
  window.removeEventListener('pointermove', handlePointerMove);
  window.removeEventListener('pointerleave', handlePointerClear);
  window.removeEventListener('blur', handlePointerClear);
  document.removeEventListener('mouseleave', handleDocumentMouseLeave);
  setTextureCursor(false);
}

export function registerDitherSurface(surface: DitherSurfaceCache): () => void {
  activeSurfaces.add(surface);
  attachCursorListeners();
  return () => {
    activeSurfaces.delete(surface);
    detachCursorListenersIfEmpty();
  };
}
