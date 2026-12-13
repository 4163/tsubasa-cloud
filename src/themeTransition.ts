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
  onReady?: () => void;
}

export interface ThemeTransitionRunner {
  run: (mode: ThemeTransitionMode, commit: () => void, options?: ThemeTransitionOptions) => void;
}

const RADIAL_TRANSITION_CLASS = 'theme-transitioning';
const SYNC_TRANSITION_CLASS = 'theme-sync-transitioning';

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => {
    ready?: Promise<void>;
    finished?: Promise<void>;
  };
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

export function createRadialClipAnimator(origin: TransitionOrigin): () => void {
  const { x, y } = origin;
  const maxRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  return () => {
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
  };
}

export function createThemeTransitionRunner(): ThemeTransitionRunner {
  let activeTransitionId = 0;

  const clearTransitionClasses = (id: number) => {
    if (activeTransitionId !== id) return;
    document.documentElement.classList.remove(RADIAL_TRANSITION_CLASS, SYNC_TRANSITION_CLASS);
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
      commitFallback();
      return;
    }

    const id = ++activeTransitionId;
    const root = document.documentElement;
    const transitionClass = mode === 'radial' ? RADIAL_TRANSITION_CLASS : SYNC_TRANSITION_CLASS;
    const otherClass = mode === 'radial' ? SYNC_TRANSITION_CLASS : RADIAL_TRANSITION_CLASS;
    root.classList.remove(otherClass);
    root.classList.add(transitionClass);

    let transition: { ready?: Promise<void>; finished?: Promise<void> };
    try {
      transition = doc.startViewTransition(commit);
    } catch {
      clearTransitionClasses(id);
      commitFallback();
      return;
    }

    if (onReady) {
      transition?.ready
        ?.then(() => {
          if (activeTransitionId !== id) return;
          onReady();
        })
        .catch(() => undefined);
    } else {
      transition?.ready?.catch(() => undefined);
    }

    if (transition?.finished) {
      transition.finished
        .catch(() => undefined)
        .finally(() => {
          clearTransitionClasses(id);
        });
    } else {
      clearTransitionClasses(id);
    }
  };

  return { run };
}
