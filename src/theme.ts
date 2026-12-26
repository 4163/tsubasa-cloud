import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { themeRootColors } from './tokens.stylex';
import {
  createRadialClipAnimator,
  createThemeTransitionRunner,
  getTransitionOrigin,
  type ThemeTransitionMode,
  type ThemeTransitionRunner,
} from './themeTransition';

export const SITE_THEME_STORAGE_KEY = 'tsubasa-site-theme';
export const DEMO_THEME_STORAGE_KEY = 'tsubasa-demo-theme-choice';
export const EMBEDDED_THEME_STORAGE_KEY = 'tsubasa-demo-embedded-theme';
export const SITE_THEME_SYNC_MESSAGE_TYPE = 'tsubasa:site-theme-sync';

export type SiteTheme = 'light' | 'dark';
export type SiteCanvasBackdrop = 'home' | 'policy';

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

function readSystemTheme(): SiteTheme {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

function parseStoredTheme(value: string | null | undefined): SiteTheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

function readStoredTheme(storageKey = SITE_THEME_STORAGE_KEY): SiteTheme | null {
  try {
    return parseStoredTheme(localStorage.getItem(storageKey));
  } catch {
    return null;
  }
}

export function resolveStoredTheme(storageKey: string): SiteTheme {
  return readStoredTheme(storageKey) ?? readSystemTheme();
}

export function readEmbeddedThemeOverride(): SiteTheme | null {
  return readStoredTheme(EMBEDDED_THEME_STORAGE_KEY);
}

export function resolveEmbeddedTheme(): SiteTheme {
  return readEmbeddedThemeOverride() ?? resolveStoredTheme(DEMO_THEME_STORAGE_KEY);
}

function writeStoredTheme(theme: SiteTheme, backdrop: SiteCanvasBackdrop): void {
  try {
    if (backdrop === 'policy') localStorage.setItem(EMBEDDED_THEME_STORAGE_KEY, theme);
    localStorage.setItem(SITE_THEME_STORAGE_KEY, theme);
  } catch {
    return;
  }
}

function resolveThemeValue(value: string | null | undefined): SiteTheme {
  return parseStoredTheme(value) ?? readSystemTheme();
}

function readInitialSiteTheme(): SiteTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light' || attr === 'dark') {
      return attr;
    }
  }
  return resolveStoredTheme(SITE_THEME_STORAGE_KEY);
}

function applySiteTheme(theme: SiteTheme, backdrop: SiteCanvasBackdrop = 'home'): void {
  if (typeof document === 'undefined') return;
  const isDark = theme === 'dark';
  const root = document.documentElement;
  const palette = themeRootColors[theme];
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  root.style.backgroundColor = backdrop === 'home' ? palette.canvasHome : palette.canvasPolicy;
  root.style.color = palette.primaryText;
  root.classList.toggle('dark', isDark);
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
  const backdropRef = useRef<SiteCanvasBackdrop>(backdrop);
  backdropRef.current = backdrop;
  const transitionRunnerRef = useRef<ThemeTransitionRunner | null>(null);
  if (transitionRunnerRef.current === null) {
    transitionRunnerRef.current = createThemeTransitionRunner();
  }
  const pendingSyncedThemeRef = useRef<SiteTheme | null>(null);

  const commitThemeImmediate = useCallback((next: SiteTheme) => {
    themeRef.current = next;
    applySiteTheme(next, backdropRef.current);
    setTheme(next);
  }, []);

  const runThemeTransition = useCallback(
    (next: SiteTheme, mode: ThemeTransitionMode, onReady?: () => Animation | void) => {
      transitionRunnerRef.current?.run(
        mode,
        () => {
          flushSync(() => {
            commitThemeImmediate(next);
          });
        },
        {
          fallback: () => commitThemeImmediate(next),
          onReady,
        },
      );
    },
    [commitThemeImmediate],
  );

  const commitSyncedTheme = useCallback(
    (next: SiteTheme) => {
      if (next === themeRef.current) return;
      themeRef.current = next;
      runThemeTransition(next, 'sync');
    },
    [runThemeTransition],
  );

  useLayoutEffect(() => {
    applySiteTheme(theme, backdrop);
  }, [theme, backdrop]);

  useEffect(() => {
    return () => {
      transitionRunnerRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = (event: MediaQueryListEvent) => {
      if (readStoredTheme() !== null) return;
      pendingSyncedThemeRef.current = null;
      const next: SiteTheme = event.matches ? 'dark' : 'light';
      const cancelled = transitionRunnerRef.current?.cancel() ?? false;
      if (!cancelled && next === themeRef.current) return;
      commitThemeImmediate(next);
    };
    mql.addEventListener('change', onSystemChange);
    return () => mql.removeEventListener('change', onSystemChange);
  }, [commitThemeImmediate]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const current = resolveStoredTheme(SITE_THEME_STORAGE_KEY);
    if (current !== themeRef.current) {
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
      pendingSyncedThemeRef.current = null;
      commitSyncedTheme(next);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const pending = pendingSyncedThemeRef.current;
      if (pending === null) return;
      pendingSyncedThemeRef.current = null;
      commitSyncedTheme(pending);
    };

    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [commitSyncedTheme, commitThemeImmediate]);

  const toggleTheme = useCallback(
    (event?: React.MouseEvent<HTMLButtonElement>) => {
      pendingSyncedThemeRef.current = null;

      const next: SiteTheme = themeRef.current === 'dark' ? 'light' : 'dark';
      themeRef.current = next;
      writeStoredTheme(next, backdropRef.current);
      notifySiteThemeToggle(next);

      const animateRadial = createRadialClipAnimator(getTransitionOrigin(event));
      runThemeTransition(next, 'radial', animateRadial);
    },
    [runThemeTransition],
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
