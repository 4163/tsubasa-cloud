export type ThemeTransitionMode = 'radial' | 'sync';

export interface TransitionOrigin {
  x: number;
  y: number;
}

export interface TransitionEventLike {
  detail: number;
  clientX: number;
  clientY: number;
  currentTarget: {
    getBoundingClientRect(): DOMRect;
  };
}

export interface ThemeTransitionOptions {
  fallback?: () => void;
  onReady?: () => Animation | void;
}

export interface ThemeTransitionRunner {
  run: (mode: ThemeTransitionMode, commit: () => void, options?: ThemeTransitionOptions) => void;
  cancel: () => boolean;
}

const RADIAL_TRANSITION_CLASS = 'theme-transitioning';
const SYNC_TRANSITION_CLASS = 'theme-sync-transitioning';

type ViewTransitionLike = {
  ready?: Promise<void>;
  finished?: Promise<void>;
  skipTransition?: () => void;
};

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

function canStartViewTransition(): DocumentWithViewTransition | null {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
    return null;
  }
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReducedMotion) {
    return null;
  }
  const doc = document as DocumentWithViewTransition;
  return typeof doc.startViewTransition === 'function' ? doc : null;
}

export function getTransitionOrigin(event?: TransitionEventLike): TransitionOrigin {
  if (event) {
    if (event.detail !== 0 && (event.clientX !== 0 || event.clientY !== 0)) {
      return { x: event.clientX, y: event.clientY };
    }
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  }
  return {
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
  };
}

export function createRadialClipAnimator(origin: TransitionOrigin): () => Animation {
  const { x, y } = origin;
  const maxRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  return () =>
    document.documentElement.animate(
      {
        clipPath: [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${maxRadius}px at ${x}px ${y}px)`,
        ],
      },
      {
        duration: 420,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        pseudoElement: '::view-transition-new(root)',
      },
    );
}

export function createThemeTransitionRunner(): ThemeTransitionRunner {
  let activeTransitionId = 0;
  let activeTransition: ViewTransitionLike | null = null;
  let activeAnimation: Animation | null = null;

  const clearActive = (id: number) => {
    if (activeTransitionId !== id) return;
    activeTransition = null;
    activeAnimation = null;
    document.documentElement.classList.remove(RADIAL_TRANSITION_CLASS, SYNC_TRANSITION_CLASS);
  };

  const cancel = (): boolean => {
    if (typeof document === 'undefined') return false;
    const transition = activeTransition;
    const animation = activeAnimation;
    const root = document.documentElement;
    const hadTransitionClass =
      root.classList.contains(RADIAL_TRANSITION_CLASS) ||
      root.classList.contains(SYNC_TRANSITION_CLASS);
    activeTransitionId += 1;
    activeTransition = null;
    activeAnimation = null;
    animation?.cancel();
    transition?.skipTransition?.();
    root.classList.remove(RADIAL_TRANSITION_CLASS, SYNC_TRANSITION_CLASS);
    return transition !== null || animation !== null || hadTransitionClass;
  };

  const run = (
    mode: ThemeTransitionMode,
    commit: () => void,
    options?: ThemeTransitionOptions,
  ): void => {
    const commitFallback = options?.fallback ?? commit;
    const onReady = options?.onReady;
    const doc = canStartViewTransition();
    if (!doc || !doc.startViewTransition) {
      cancel();
      commitFallback();
      return;
    }

    cancel();
    const id = activeTransitionId;
    const root = document.documentElement;
    const transitionClass = mode === 'radial' ? RADIAL_TRANSITION_CLASS : SYNC_TRANSITION_CLASS;
    const otherClass = mode === 'radial' ? SYNC_TRANSITION_CLASS : RADIAL_TRANSITION_CLASS;
    root.classList.remove(otherClass);
    root.classList.add(transitionClass);

    let transition: ViewTransitionLike;
    try {
      transition = doc.startViewTransition(() => {
        if (activeTransitionId !== id) return;
        commit();
      });
    } catch {
      clearActive(id);
      commitFallback();
      return;
    }

    activeTransition = transition;

    if (onReady) {
      transition.ready
        ?.then(() => {
          if (activeTransitionId !== id) return;
          const animation = onReady();
          if (animation) {
            activeAnimation = animation;
          }
        })
        .catch(() => undefined);
    } else {
      transition.ready?.catch(() => undefined);
    }

    if (transition.finished) {
      transition.finished
        .catch(() => undefined)
        .finally(() => {
          clearActive(id);
        });
    } else {
      clearActive(id);
    }
  };

  return { run, cancel };
}
