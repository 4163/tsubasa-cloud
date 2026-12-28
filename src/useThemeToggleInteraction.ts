import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { getTransitionOrigin, type TransitionOrigin } from './themeTransition';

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

  useEffect(() => {
    const reset = () => {
      cancel();
      setHovered(false);
      setPressed(false);
    };
    const visibility = () => {
      if (document.visibilityState !== 'visible') reset();
    };
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancel();
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  const canHover = (event: PointerEvent<HTMLButtonElement>) =>
    event.pointerType === 'mouse' && event.buttons === 0 && timer.current === null &&
    !document.documentElement.matches('.theme-transitioning, .theme-sync-transitioning') &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  return {
    'data-mouse-hover': hovered ? '' : undefined,
    'data-pressed': pressed ? '' : undefined,
    onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => {
      if (canHover(event) && !hoverBlocked.current) setHovered(true);
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const point = lastPoint.current;
      if (canHover(event) && (!point || point.x !== event.clientX || point.y !== event.clientY)) {
        hoverBlocked.current = false;
        setHovered(true);
      }
      lastPoint.current = { x: event.clientX, y: event.clientY };
    },
    onPointerLeave: () => {
      setHovered(false);
      setPressed(false);
    },
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button === 0 && timer.current === null) setPressed(true);
    },
    onPointerUp: () => setPressed(false),
    onPointerCancel: () => {
      cancel();
      setHovered(false);
      setPressed(false);
    },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const button = event.currentTarget;
      const origin = getTransitionOrigin(event);
      if (event.detail === 0) {
        cancel();
        hoverBlocked.current = true;
        setHovered(false);
        setPressed(false);
        activateRef.current(origin);
        return;
      }
      button.blur();
      if (timer.current !== null) return;
      hoverBlocked.current = true;
      flushSync(() => {
        setHovered(false);
        setPressed(false);
      });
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
