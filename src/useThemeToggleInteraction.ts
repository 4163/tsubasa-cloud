import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { getTransitionOrigin, type TransitionOrigin } from './themeTransition';

function isThemeTransitioning(): boolean {
  return document.documentElement.matches('.theme-transitioning, .theme-sync-transitioning');
}

function returnDuration(button: HTMLButtonElement): number {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return 0;
  const style = getComputedStyle(button);
  const properties = style.transitionProperty.split(',').map((value) => value.trim());
  const milliseconds = (value: string) => parseFloat(value) * (value.trim().endsWith('ms') ? 1 : 1000);
  const durations = style.transitionDuration.split(',').map(milliseconds);
  const delays = style.transitionDelay.split(',').map(milliseconds);
  return Math.max(0, ...properties.map((property, index) =>
    ['all', 'transform', 'background-color', 'border-color'].includes(property)
      ? durations[index % durations.length] + delays[index % delays.length]
      : 0));
}

export function useThemeToggleInteraction(activate: (origin: TransitionOrigin) => void) {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activationSequence = useRef(0);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const hoverBlocked = useRef(false);
  const activateRef = useRef(activate);
  activateRef.current = activate;

  const cancel = () => {
    activationSequence.current += 1;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  const resetPointer = () => {
    setHovered(false);
    setPressed(false);
  };

  useEffect(() => {
    const visibility = () => {
      if (document.visibilityState === 'visible') return;
      cancel();
      resetPointer();
    };
    window.addEventListener('blur', resetPointer);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancel();
      window.removeEventListener('blur', resetPointer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const canHover = (event: PointerEvent<HTMLButtonElement>) =>
    event.pointerType === 'mouse' && event.buttons === 0 && timer.current === null &&
    !isThemeTransitioning() &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  return {
    'data-mouse-hover': hovered ? '' : undefined,
    'data-pressed': pressed ? '' : undefined,
    onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => {
      if (canHover(event) && !hoverBlocked.current) setHovered(true);
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const point = lastPoint.current;
      const moved = event.movementX !== 0 || event.movementY !== 0 ||
        !point || point.x !== event.clientX || point.y !== event.clientY;
      if (canHover(event) && moved) {
        hoverBlocked.current = false;
        setHovered(true);
      }
      lastPoint.current = { x: event.clientX, y: event.clientY };
    },
    onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => {
      resetPointer();
      if (event.pointerType === 'mouse' && !isThemeTransitioning()) {
        hoverBlocked.current = false;
        lastPoint.current = null;
      }
    },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button === 0 && timer.current === null) setPressed(true);
    },
    onPointerUp: () => setPressed(false),
    onPointerCancel: resetPointer,
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const button = event.currentTarget;
      const origin = getTransitionOrigin(event);
      if (event.detail === 0) {
        cancel();
        hoverBlocked.current = true;
        resetPointer();
        activateRef.current(origin);
        return;
      }
      button.blur();
      if (timer.current !== null) return;
      hoverBlocked.current = true;
      flushSync(resetPointer);
      lastPoint.current = { x: event.clientX, y: event.clientY };
      const delay = returnDuration(button);
      if (delay <= 0) {
        activateRef.current(origin);
        return;
      }
      const sequence = ++activationSequence.current;
      timer.current = setTimeout(() => {
        const transitions = button.getAnimations().filter((animation) =>
          typeof CSSTransition !== 'undefined' && animation instanceof CSSTransition &&
          (animation.transitionProperty === 'transform' ||
            animation.transitionProperty === 'background-color' ||
            animation.transitionProperty.startsWith('border-')));
        void Promise.allSettled(transitions.map((animation) => animation.finished)).then(() => {
          if (sequence !== activationSequence.current) return;
          timer.current = null;
          if (button.isConnected && document.visibilityState === 'visible') activateRef.current(origin);
        });
      }, delay);
    },
  };
}
