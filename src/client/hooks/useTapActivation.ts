import { useLayoutEffect, useRef, type MouseEventHandler, type PointerEventHandler } from 'react';

export interface TapActivationOptions {
  immediate?: boolean;
  pressInOnly?: boolean;
  stopPropagation?: boolean;
}

export interface TapActivationHandlers<T extends HTMLElement> {
  onPointerDown: PointerEventHandler<T>;
  onPointerCancel: PointerEventHandler<T>;
  onClick: MouseEventHandler<T>;
}

interface Press {
  element: HTMLElement;
  pointerType: string;
  downAt: number;
  duplicate: boolean;
}

interface PressRelease {
  element: HTMLElement;
  transitionElement: HTMLElement;
  downAt: number;
  effectiveMs: number;
  pressInOnly?: boolean;
  signal: AbortSignal;
}

const PRESS_PROPERTY = /^(all|background-color|border(-\w+)?-color|color|transform|filter|opacity)$/;
const RELEASE_GRACE_MS = 250;

function milliseconds(time: string): number {
  return parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
}

export function getPressTransitionMs(element: HTMLElement): number {
  if (shouldSkipMotion()) return 0;
  const style = getComputedStyle(element);
  const durations = style.transitionDuration.split(',').map(milliseconds);
  const delays = style.transitionDelay.split(',').map(milliseconds);
  return style.transitionProperty.split(',').reduce((longest, property, index) => {
    if (!PRESS_PROPERTY.test(property.trim())) return longest;
    const duration = durations[index % durations.length];
    return duration > 0 ? Math.max(longest, duration + delays[index % delays.length]) : longest;
  }, 0);
}

function isDirectClick(
  event: MouseEvent & { pointerType?: string; sourceCapabilities?: { firesTouchEvents: boolean } | null },
  start: Press | null
): boolean {
  const pointerType = event.pointerType || start?.pointerType;
  if (pointerType) return pointerType === 'touch' || pointerType === 'pen';
  return event.sourceCapabilities?.firesTouchEvents ?? window.matchMedia('(pointer: coarse)').matches;
}

export function shouldSkipMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    document.body.classList.contains('resize-animation-stopper');
}

export function getRemainingPressMs(downAt: number, effectiveMs: number): number {
  return shouldSkipMotion() ? 0 : Math.max(0, effectiveMs - (performance.now() - downAt));
}

export function schedulePressRelease(
  { element, transitionElement, downAt, effectiveMs, pressInOnly, signal }: PressRelease,
  activate: () => void
): void {
  let timer: number | undefined;
  let fade: Animation | undefined;
  let frame = 0;
  const control = element === transitionElement;
  signal.addEventListener('abort', () => {
    window.clearTimeout(timer);
    cancelAnimationFrame(frame);
    fade?.cancel();
    delete element.dataset.pressed;
    delete element.dataset.releasing;
  }, { once: true });

  const finishWhenSettled = () => {
    const moving = (control && element.matches(':active')) || transitionElement.getAnimations().some(animation =>
      animation.playState === 'running' &&
      (animation === fade || (animation instanceof CSSTransition && PRESS_PROPERTY.test(animation.transitionProperty)))
    );
    if (moving && !shouldSkipMotion()) frame = requestAnimationFrame(finishWhenSettled);
    else activate();
  };

  const release = () => {
    if (pressInOnly) {
      delete element.dataset.pressed;
      activate();
      return;
    }
    const pressedFilter = control ? getComputedStyle(element).filter : 'none';
    delete element.dataset.pressed;
    if (control) element.dataset.releasing = 'true';
    const outMs = getPressTransitionMs(transitionElement);
    if (outMs <= 0) {
      activate();
      return;
    }
    if (pressedFilter !== 'none') {
      const rest = getComputedStyle(element);
      if (!/\b(all|filter)\b/.test(rest.transitionProperty) && rest.filter !== pressedFilter) {
        fade = element.animate([{ filter: pressedFilter }, { filter: rest.filter }], {
          duration: outMs, easing: 'ease-out',
        });
      }
    }
    timer = window.setTimeout(() => {
      timer = window.setTimeout(activate, RELEASE_GRACE_MS);
      finishWhenSettled();
    }, outMs);
  };
  const remainingMs = getRemainingPressMs(downAt, effectiveMs);
  if (remainingMs <= 0) release();
  else timer = window.setTimeout(release, remainingMs);
}

function isTapDisabled(element: HTMLElement): boolean {
  return Boolean(element.closest('[inert], :disabled, [aria-disabled="true"]'));
}

export function useTapActivation(
  contextKey?: string | number | null
): <T extends HTMLElement = HTMLButtonElement>(
  action: () => void,
  options?: TapActivationOptions
) => TapActivationHandlers<T> {
  const press = useRef<Press | null>(null);
  const pending = useRef<{ element: HTMLElement; cancel: () => void } | null>(null);

  useLayoutEffect(() => () => {
    press.current = null;
    pending.current?.cancel();
  }, [contextKey]);

  return (action, options) => ({
    onPointerDown(event) {
      if (!event.isPrimary || event.button !== 0) return;
      const element = event.currentTarget;
      if (isTapDisabled(element)) {
        press.current = null;
        pending.current?.cancel();
        return;
      }
      press.current = {
        element,
        pointerType: event.pointerType,
        downAt: performance.now(),
        duplicate: pending.current?.element === element,
      };
    },
    onPointerCancel() {
      press.current = null;
    },
    onClick(event) {
      if (options?.stopPropagation) event.stopPropagation();
      const element = event.currentTarget;
      if (isTapDisabled(element)) {
        press.current = null;
        pending.current?.cancel();
        return;
      }
      const start = press.current?.element === element ? press.current : null;
      press.current = null;
      const delay = event.detail !== 0 && !options?.immediate &&
        isDirectClick(event.nativeEvent, start) && !shouldSkipMotion();
      if (delay && (start?.duplicate || pending.current?.element === element)) return;
      pending.current?.cancel();
      if (!delay) {
        action();
        return;
      }

      const dialog = element.closest('dialog');
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => {
        controller.abort();
        pending.current = null;
      };
      const cancelOutside = (next: Event) => {
        if (!next.composedPath().includes(element)) cancel();
      };
      pending.current = { element, cancel };
      window.addEventListener('pointerdown', cancelOutside, { signal, capture: true });
      window.addEventListener('click', cancelOutside, { signal, capture: true });
      window.addEventListener('blur', cancel, { signal });
      element.addEventListener('blur', cancel, { signal });
      dialog?.addEventListener('close', cancel, { signal });
      element.dataset.pressed = 'true';
      schedulePressRelease({
        element,
        transitionElement: element,
        downAt: start?.downAt ?? performance.now(),
        effectiveMs: getPressTransitionMs(element),
        pressInOnly: options?.pressInOnly,
        signal,
      }, () => {
        cancel();
        if (!element.isConnected || isTapDisabled(element)) return;
        if (dialog && (!dialog.open || dialog.hasAttribute('data-closing'))) return;
        if (!dialog && document.querySelector('dialog[open]')) return;
        action();
      });
    },
  });
}
