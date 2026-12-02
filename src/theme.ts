import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

export const SITE_THEME_STORAGE_KEY = 'tsubasa-site-theme';
export const SITE_THEME_SYNC_MESSAGE_TYPE = 'tsubasa:site-theme-sync';

export type SiteTheme = 'light' | 'dark';
export type SiteCanvasBackdrop = 'home' | 'policy';

const CANVAS_BACKDROP_COLORS: Record<SiteCanvasBackdrop, Record<SiteTheme, string>> = {
  home: { light: '#cedcd3', dark: '#294138' },
  policy: { light: '#f2f6f2', dark: '#142520' },
};

type SiteThemeToggleListener = (theme: SiteTheme) => void;

const themeToggleListeners = new Set<SiteThemeToggleListener>();

export function subscribeSiteThemeToggle(listener: SiteThemeToggleListener): () => void {
  themeToggleListeners.add(listener);
  return () => {
    themeToggleListeners.delete(listener);
  };
}

function notifySiteThemeToggle(theme: SiteTheme): void {
  for (const listener of themeToggleListeners) {
    listener(theme);
  }
}

interface SiteThemeContextValue {
  theme: SiteTheme;
  isDark: boolean;
  toggleTheme: (event?: React.MouseEvent<HTMLButtonElement>) => void;
}

const ThemeContext = createContext<SiteThemeContextValue | null>(null);

const RADIAL_TRANSITION_CLASS = 'theme-transitioning';
const SYNC_TRANSITION_CLASS = 'theme-sync-transitioning';

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => {
    ready?: Promise<void>;
    finished?: Promise<void>;
  };
};

function readSystemTheme(): SiteTheme {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function parseStoredTheme(value: string | null | undefined): SiteTheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

function readStoredTheme(): SiteTheme | null {
  try {
    return parseStoredTheme(localStorage.getItem(SITE_THEME_STORAGE_KEY));
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return null;
}

function resolveThemeValue(value: string | null | undefined): SiteTheme {
  return parseStoredTheme(value) ?? readSystemTheme();
}

export function readInitialSiteTheme(): SiteTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light' || attr === 'dark') {
      return attr;
    }
  }
  return readStoredTheme() ?? readSystemTheme();
}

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

export function applySiteTheme(theme: SiteTheme, backdrop: SiteCanvasBackdrop = 'home'): void {
  if (typeof document === 'undefined') return;
  const isDark = theme === 'dark';
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  root.style.backgroundColor = CANVAS_BACKDROP_COLORS[backdrop][theme];
  root.style.color = isDark ? '#e5f2eb' : '#111d18';
  root.classList.toggle('dark', isDark);
}

function getTransitionOrigin(event?: React.MouseEvent<HTMLButtonElement>): { x: number; y: number } {
  if (event) {
    // Keyboard activation sets detail === 0; use the button's geometric center.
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

export function ThemeProvider({
  backdrop = 'home',
  children,
}: {
  backdrop?: SiteCanvasBackdrop;
  children: React.ReactNode;
}) {
  const [theme, setTheme] = useState<SiteTheme>(() => readInitialSiteTheme());
  const themeRef = useRef<SiteTheme>(theme);
  themeRef.current = theme;
  const backdropRef = useRef<SiteCanvasBackdrop>(backdrop);
  backdropRef.current = backdrop;
  const transitionIdRef = useRef(0);
  const pendingSyncedThemeRef = useRef<SiteTheme | null>(null);
  const visibilityRaf1Ref = useRef<number | null>(null);
  const visibilityRaf2Ref = useRef<number | null>(null);

  const cancelScheduledSync = useCallback(() => {
    if (visibilityRaf1Ref.current !== null) {
      window.cancelAnimationFrame(visibilityRaf1Ref.current);
      visibilityRaf1Ref.current = null;
    }
    if (visibilityRaf2Ref.current !== null) {
      window.cancelAnimationFrame(visibilityRaf2Ref.current);
      visibilityRaf2Ref.current = null;
    }
  }, []);

  const clearTransitionClasses = useCallback((id: number) => {
    if (transitionIdRef.current !== id) return;
    document.documentElement.classList.remove(RADIAL_TRANSITION_CLASS, SYNC_TRANSITION_CLASS);
  }, []);

  const commitThemeImmediate = useCallback((next: SiteTheme) => {
    themeRef.current = next;
    applySiteTheme(next, backdropRef.current);
    setTheme(next);
  }, []);

  const runThemeTransition = useCallback(
    (
      next: SiteTheme,
      transitionClass: typeof RADIAL_TRANSITION_CLASS | typeof SYNC_TRANSITION_CLASS,
      onReady?: () => void,
    ) => {
      const doc = canStartViewTransition();
      if (!doc || !doc.startViewTransition) {
        commitThemeImmediate(next);
        return;
      }

      const id = ++transitionIdRef.current;
      const root = document.documentElement;
      const otherClass =
        transitionClass === RADIAL_TRANSITION_CLASS
          ? SYNC_TRANSITION_CLASS
          : RADIAL_TRANSITION_CLASS;
      root.classList.remove(otherClass);
      root.classList.add(transitionClass);

      let transition: { ready?: Promise<void>; finished?: Promise<void> };
      try {
        transition = doc.startViewTransition(() => {
          flushSync(() => {
            commitThemeImmediate(next);
          });
        });
      } catch {
        clearTransitionClasses(id);
        commitThemeImmediate(next);
        return;
      }

      if (onReady) {
        transition?.ready
          ?.then(() => {
            if (transitionIdRef.current !== id) return;
            onReady();
          })
          .catch(() => {
            // Ignore aborted view transitions.
          });
      } else {
        transition?.ready?.catch(() => {
          // Ignore aborted view transitions.
        });
      }

      if (transition?.finished) {
        transition.finished
          .catch(() => {
            // Ignore aborted view transitions.
          })
          .finally(() => {
            clearTransitionClasses(id);
          });
      } else {
        clearTransitionClasses(id);
      }
    },
    [clearTransitionClasses, commitThemeImmediate],
  );

  const commitSyncedTheme = useCallback(
    (next: SiteTheme) => {
      if (next === themeRef.current) return;
      notifySiteThemeToggle(next);
      runThemeTransition(next, SYNC_TRANSITION_CLASS);
    },
    [runThemeTransition],
  );

  useLayoutEffect(() => {
    applySiteTheme(theme, backdrop);
  }, [theme, backdrop]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = (event: MediaQueryListEvent) => {
      if (readStoredTheme() !== null) return;
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;
      const next: SiteTheme = event.matches ? 'dark' : 'light';
      if (next === themeRef.current) return;
      commitThemeImmediate(next);
    };
    mql.addEventListener('change', onSystemChange);
    return () => mql.removeEventListener('change', onSystemChange);
  }, [cancelScheduledSync, commitThemeImmediate]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const current = resolveThemeValue(readStoredTheme());
    if (current !== themeRef.current) {
      notifySiteThemeToggle(current);
      commitThemeImmediate(current);
    }

    const onStorage = (event: StorageEvent) => {
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) return;
      } catch {
        return;
      }
      if (event.key !== null && event.key !== SITE_THEME_STORAGE_KEY) return;
      const next = event.key === null ? readSystemTheme() : resolveThemeValue(event.newValue);
      if (document.visibilityState !== 'visible') {
        pendingSyncedThemeRef.current = next === themeRef.current ? null : next;
        return;
      }
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;
      commitSyncedTheme(next);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        cancelScheduledSync();
        return;
      }
      if (pendingSyncedThemeRef.current === null) return;
      cancelScheduledSync();
      visibilityRaf1Ref.current = window.requestAnimationFrame(() => {
        visibilityRaf1Ref.current = null;
        if (document.visibilityState !== 'visible' || pendingSyncedThemeRef.current === null) return;
        visibilityRaf2Ref.current = window.requestAnimationFrame(() => {
          visibilityRaf2Ref.current = null;
          if (document.visibilityState !== 'visible') return;
          const pending = pendingSyncedThemeRef.current;
          if (pending === null) return;
          pendingSyncedThemeRef.current = null;
          commitSyncedTheme(pending);
        });
      });
    };

    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelScheduledSync();
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [cancelScheduledSync, commitSyncedTheme, commitThemeImmediate]);

  const toggleTheme = useCallback(
    (event?: React.MouseEvent<HTMLButtonElement>) => {
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;

      const next: SiteTheme = themeRef.current === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(SITE_THEME_STORAGE_KEY, next);
      } catch {
        // Best-effort persistence.
      }
      notifySiteThemeToggle(next);

      const { x, y } = getTransitionOrigin(event);
      const maxRadius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      );

      runThemeTransition(next, RADIAL_TRANSITION_CLASS, () => {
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
      });
    },
    [cancelScheduledSync, runThemeTransition],
  );

  return React.createElement(
    ThemeContext.Provider,
    { value: { theme, isDark: theme === 'dark', toggleTheme } },
    children,
  );
}

export function useSiteTheme(): SiteThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useSiteTheme must be used inside SiteLayout');
  }
  return ctx;
}
