import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  type EffectiveTheme,
  type ThemeChoice,
  THEME_STORAGE_KEY,
  parseThemeChoice,
  resolveEffectiveTheme,
  readInitialTheme,
  readThemeChoice,
  saveThemeChoice,
  applyDocumentTheme,
} from '../utils/theme.js';
import { runWithViewTransition } from '../utils/workspaceHelpers.js';

export function useThemeChoice() {
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const [effectiveTheme, setEffectiveTheme] = useState<EffectiveTheme>(() => readInitialTheme());
  const themeChoiceRef = useRef<ThemeChoice>(themeChoice);
  themeChoiceRef.current = themeChoice;
  const effectiveThemeRef = useRef<EffectiveTheme>(effectiveTheme);
  effectiveThemeRef.current = effectiveTheme;
  const pendingSyncedThemeRef = useRef<ThemeChoice | null>(null);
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

  const commitThemeWithTransition = useCallback((nextChoice: ThemeChoice) => {
    if (nextChoice === themeChoiceRef.current) return;
    const nextEffective = resolveEffectiveTheme(nextChoice);
    runWithViewTransition(
      () => {
        flushSync(() => {
          themeChoiceRef.current = nextChoice;
          effectiveThemeRef.current = nextEffective;
          applyDocumentTheme(nextEffective);
          setThemeChoice(nextChoice);
          setEffectiveTheme((prev) => (prev === nextEffective ? prev : nextEffective));
        });
      },
      { rootClassName: 'theme-transitioning' }
    );
  }, []);

  const handleThemeChange = useCallback(
    (newTheme: ThemeChoice) => {
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;
      saveThemeChoice(newTheme);
      window.tsubasaDesktop?.setThemeChoice(newTheme);
      commitThemeWithTransition(newTheme);
    },
    [cancelScheduledSync, commitThemeWithTransition]
  );

  useLayoutEffect(() => {
    let active: EffectiveTheme = 'dark';
    if (themeChoice === 'auto') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      active = mql.matches ? 'dark' : 'light';
      effectiveThemeRef.current = active;
      setEffectiveTheme((prev) => (prev === active ? prev : active));
      applyDocumentTheme(active);
      const listener = (e: MediaQueryListEvent) => {
        const next: EffectiveTheme = e.matches ? 'dark' : 'light';
        effectiveThemeRef.current = next;
        setEffectiveTheme((prev) => (prev === next ? prev : next));
        applyDocumentTheme(next);
      };
      mql.addEventListener('change', listener);
      return () => mql.removeEventListener('change', listener);
    }
    active = themeChoice;
    effectiveThemeRef.current = active;
    setEffectiveTheme((prev) => (prev === active ? prev : active));
    applyDocumentTheme(active);
  }, [themeChoice]);

  useEffect(() => {
    if (!__DEMO_MODE__) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (window.parent === window || event.source !== window.parent) return;
      const data = event.data as { type?: unknown; theme?: unknown } | null;
      if (!data || data.type !== 'tsubasa:site-theme-sync') return;
      if (data.theme !== 'light' && data.theme !== 'dark') return;
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;
      if (data.theme === themeChoiceRef.current && data.theme === effectiveThemeRef.current) return;
      themeChoiceRef.current = data.theme;
      effectiveThemeRef.current = data.theme;
      saveThemeChoice(data.theme);
      setThemeChoice(data.theme);
      setEffectiveTheme(data.theme);
      applyDocumentTheme(data.theme);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [cancelScheduledSync]);

  useEffect(() => {
    if (!__DEMO_MODE__) return;
    setThemeChoice(readThemeChoice());

    const onStorage = (event: StorageEvent) => {
      try {
        if (event.storageArea && event.storageArea !== window.localStorage) return;
      } catch {
        return;
      }
      if (event.key !== null && event.key !== THEME_STORAGE_KEY) return;
      const nextChoice = event.key === null ? 'auto' : parseThemeChoice(event.newValue);
      if (document.visibilityState !== 'visible') {
        pendingSyncedThemeRef.current = nextChoice === themeChoiceRef.current ? null : nextChoice;
        return;
      }
      cancelScheduledSync();
      pendingSyncedThemeRef.current = null;
      commitThemeWithTransition(nextChoice);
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
          commitThemeWithTransition(pending);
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
  }, [cancelScheduledSync, commitThemeWithTransition]);

  return { themeChoice, effectiveTheme, handleThemeChange };
}

export function useResolvedTheme(): EffectiveTheme {
  const [effectiveTheme, setEffectiveTheme] = useState<EffectiveTheme>(readInitialTheme);

  useEffect(() => {
    const saved = readThemeChoice();
    if (saved === 'light' || saved === 'dark') {
      setEffectiveTheme(saved);
      applyDocumentTheme(saved);
      return;
    }

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = (isDark: boolean) => {
      const next: EffectiveTheme = isDark ? 'dark' : 'light';
      setEffectiveTheme(next);
      applyDocumentTheme(next);
    };

    sync(mql.matches);
    const onChange = (event: MediaQueryListEvent) => sync(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return effectiveTheme;
}
