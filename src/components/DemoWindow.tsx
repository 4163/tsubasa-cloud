import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, radius, surfaces } from '../tokens.stylex';
import {
  DEMO_THEME_STORAGE_KEY,
  EMBEDDED_THEME_STORAGE_KEY,
  readEmbeddedThemeOverride,
  resolveEmbeddedTheme,
  SITE_THEME_SYNC_MESSAGE_TYPE,
  type SiteTheme,
  subscribeSiteThemeToggle,
} from '../theme';
import { siteUrl } from '../url';

const DEMO_READY_MESSAGE_TYPE = 'tsubasa:demo-ready';
const SITE_THEME_APPLIED_MESSAGE_TYPE = 'tsubasa:site-theme-applied';
const READY_FALLBACK_MS = 250;

const styles = stylex.create({
  frame: {
    position: 'relative',
    boxSizing: 'border-box',
    width: '1280px',
    maxWidth: '100%',
    height: 'auto',
    minHeight: '640px',
    aspectRatio: '16 / 9',
    marginInline: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.border,
    borderRadius: radius.card,
    overflow: 'hidden',
    display: 'flex',
    '@media (max-width: 768px)': {
      width: '100%',
      height: '540px',
      minHeight: 0,
      aspectRatio: 'auto',
    },
  },
  canvasLight: {
    backgroundColor: surfaces.light,
  },
  canvasDark: {
    backgroundColor: surfaces.dark,
  },
  iframe: {
    position: 'absolute',
    inset: 0,
    zIndex: 1,
    display: 'block',
    width: '100%',
    height: '100%',
    borderWidth: 0,
    // Pin `light dark` to break `color-scheme` inheritance from `/` `<html>` so
    // `prefers-color-scheme` inside the iframe evaluates against the OS theme
    // rather than the site's pinned theme.
    colorScheme: 'light dark',
  },
  cover: {
    position: 'absolute',
    inset: 0,
    zIndex: 2,
    pointerEvents: 'none',
    borderRadius: 'inherit',
  },
});

export function DemoWindow() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const fallbackTimerRef = useRef<number | null>(null);
  const pendingThemeSyncRef = useRef<SiteTheme | null>(null);
  const awaitingThemeAckRef = useRef<SiteTheme | null>(null);
  const isReadyRef = useRef(false);
  const hasDemoSignaledReadyRef = useRef(false);
  const [demoTheme, setDemoTheme] = useState<SiteTheme>(resolveEmbeddedTheme);
  const [isReady, setIsReady] = useState(false);
  const canvasStyle = demoTheme === 'dark' ? styles.canvasDark : styles.canvasLight;
  const frameProps = stylex.props(styles.frame, canvasStyle);

  const clearFallbackTimer = () => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  };

  const revealIframe = () => {
    clearFallbackTimer();
    awaitingThemeAckRef.current = null;
    if (isReadyRef.current) return;
    isReadyRef.current = true;
    setIsReady(true);
  };

  const ensureFallbackTimer = () => {
    if (isReadyRef.current || fallbackTimerRef.current !== null) return;
    fallbackTimerRef.current = window.setTimeout(revealIframe, READY_FALLBACK_MS);
  };

  useEffect(() => {
    const syncTheme = (theme: SiteTheme) => {
      setDemoTheme(theme);
      if (!hasDemoSignaledReadyRef.current) {
        pendingThemeSyncRef.current = theme;
      } else if (!isReadyRef.current) {
        awaitingThemeAckRef.current = theme;
        ensureFallbackTimer();
      }
      iframeRef.current?.contentWindow?.postMessage(
        { type: SITE_THEME_SYNC_MESSAGE_TYPE, theme },
        window.location.origin,
      );
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible' || !hasDemoSignaledReadyRef.current) return;
      const theme = readEmbeddedThemeOverride();
      if (theme !== null) syncTheme(theme);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;
      const data = event.data as { type?: unknown; theme?: unknown } | null;
      if (!data) return;

      if (data.type === SITE_THEME_APPLIED_MESSAGE_TYPE) {
        if (awaitingThemeAckRef.current !== null && data.theme === awaitingThemeAckRef.current) {
          awaitingThemeAckRef.current = null;
          revealIframe();
        }
        return;
      }

      if (data.type !== DEMO_READY_MESSAGE_TYPE) return;

      hasDemoSignaledReadyRef.current = true;
      const pendingTheme = pendingThemeSyncRef.current ??
        (document.visibilityState === 'visible' ? readEmbeddedThemeOverride() : null);
      if (pendingTheme !== null) {
        pendingThemeSyncRef.current = null;
        syncTheme(pendingTheme);
        return;
      }
      revealIframe();
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === EMBEDDED_THEME_STORAGE_KEY || event.key === DEMO_THEME_STORAGE_KEY) {
        setDemoTheme(resolveEmbeddedTheme());
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const unsubscribeTheme = subscribeSiteThemeToggle(syncTheme);

    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribeTheme();
      clearFallbackTimer();
    };
  }, []);

  const handleIframeLoad = () => {
    ensureFallbackTimer();
  };

  return (
    <div
      {...frameProps}
      className={[frameProps.className, 'grain-masked', 'grain-masked-none'].filter(Boolean).join(' ')}
      data-demo-window=""
      data-demo-theme={demoTheme}
    >
      <iframe
        ref={iframeRef}
        src={siteUrl('/demo/index.html')}
        title="Tsubasa~ Cloud interactive demo"
        onLoad={handleIframeLoad}
        {...stylex.props(styles.iframe, canvasStyle)}
      />
      {!isReady && (
        <div
          aria-hidden="true"
          data-demo-cover=""
          data-demo-theme={demoTheme}
          {...stylex.props(styles.cover, canvasStyle)}
        />
      )}
    </div>
  );
}
