import React, { useEffect, useId, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors, typography } from './tokens.stylex.js';
import { useResolvedTheme } from './hooks/useResolvedTheme.js';
import { useDemoReadySignal } from './hooks/useDemoReadySignal.js';
import { ErrorBoundary } from './primitives/ErrorBoundary.js';
import { ModalDialog } from './primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from './primitives/ModalChrome.js';
import { IconAlertTriangle } from './primitives/Icons.js';
import { installTsubasaDebugHook } from './utils/debugHook.js';
import { getInFlightReadKeys, resetQueryCachesForTests } from './utils/queryCache.js';
import { getTabLockDebugState, resetTabLockForTests, useTabLock } from './hooks/useTabLock.js';
import { isLanControlPath, isLoopbackHostname } from '../shared/lanAccess.js';
import {
  applyDocumentTheme,
  readThemeChoice,
  resolveEffectiveTheme,
  type EffectiveTheme,
  type ThemeChoice,
} from './utils/theme.js';
import { applyWindowTitle, BASE_WINDOW_TITLE } from './utils/windowTitle.js';
import { GhostWorkspaceBackdrop } from './shell/GhostWorkspaceBackdrop.js';
import App from './shell/lazyApp.js';
import './global.css';

const TabBlockedModal = __DEMO_MODE__
  ? null
  : React.lazy(() =>
      import('./shell/TabBlockedModal.js').then((m) => ({ default: m.TabBlockedModal }))
    );

const PairingGateModal = __DEMO_MODE__
  ? null
  : React.lazy(() =>
      import('./shell/PairingGateModal.js').then((m) => ({ default: m.PairingGateModal }))
    );

const LanAccessModal = __DEMO_MODE__
  ? null
  : React.lazy(() =>
      import('./shell/LanAccessModal.js').then((m) => ({ default: m.LanAccessModal }))
    );

const LAN_VIEW_WINDOW_TITLE = 'Mobile browser access · Tsubasa~ Cloud';

function shouldRenderStandaloneLanView(): boolean {
  return (
    !__DEMO_MODE__ &&
    typeof window !== 'undefined' &&
    isLanControlPath(window.location.pathname) &&
    isLoopbackHostname(window.location.hostname)
  );
}

const gateStyles = stylex.create({
  checkingShell: {
    position: 'fixed',
    inset: 0,
    backgroundColor: colors.canvas,
  },
  unavailableRoot: {
    position: 'fixed',
    inset: 0,
    backgroundColor: colors.canvas,
    color: colors.primaryText,
    fontFamily: typography.fontFamilyBody,
    overflow: 'hidden',
  },
  unavailableSurface: {
    width: '420px',
  },
  warningIcon: {
    color: colors.warning,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  unavailableBody: {
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    color: colors.secondaryText,
    margin: 0,
  },
});

function CheckingShell() {
  const effectiveTheme = useResolvedTheme();

  React.useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  return (
    <div
      {...stylex.props(gateStyles.checkingShell, effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    />
  );
}

function ConnectionUnavailableModal({ onRetry }: { onRetry: () => void }) {
  const effectiveTheme = useResolvedTheme();
  const titleId = useId();

  React.useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  return (
    <div
      {...stylex.props(gateStyles.unavailableRoot, effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    >
      <GhostWorkspaceBackdrop effectiveTheme={effectiveTheme} themeChoice={readThemeChoice()} />
      <ModalDialog
        isOpen={true}
        onClose={() => {}}
        isBusy={true}
        preventUnloadWhileBusy={false}
        ariaLabelledBy={titleId}
        surfaceStyle={gateStyles.unavailableSurface}
      >
        <ModalHeader
          titleId={titleId}
          title="Cannot reach Tsubasa~ Cloud"
          icon={
            <span {...stylex.props(gateStyles.warningIcon)} aria-hidden="true">
              <IconAlertTriangle size={16} />
            </span>
          }
        />
        <div {...stylex.props(modalChromeStyles.body)}>
          <p {...stylex.props(gateStyles.unavailableBody)}>
            The backend did not confirm access. Check that the desktop app or server is running and try again.
          </p>
        </div>
        <div {...stylex.props(modalChromeStyles.footer)}>
          <button type="button" onClick={onRetry} {...stylex.props(modalChromeStyles.primaryBtn)}>
            Retry
          </button>
        </div>
      </ModalDialog>
    </div>
  );
}

function consumePairingFragment(): string | null {
  if (typeof window === 'undefined') return null;
  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) return null;
  const params = new URLSearchParams(rawHash.slice(1));
  const rawCode = params.get('pair');
  if (rawCode === null) return null;
  params.delete('pair');
  const rest = params.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ''}`;
  window.history.replaceState(null, '', nextUrl);
  const trimmed = rawCode.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function TabLockGate() {
  const { status, ownerKind, ownerTier, clientTier, authCompleted, onPaired, retry } = useTabLock();
  const hasMountedAppRef = useRef(false);
  const [initialPairCode, setInitialPairCode] = useState<string | null>(null);

  useEffect(() => {
    const fromHash = consumePairingFragment();
    if (fromHash) {
      setInitialPairCode(fromHash);
    }
  }, []);

  if (status !== 'hidden') {
    hasMountedAppRef.current = status === 'active';
  }

  if (status === 'checking') {
    return <CheckingShell />;
  }

  if (status === 'hidden' && !hasMountedAppRef.current) {
    return <CheckingShell />;
  }

  if (status === 'pairing' && PairingGateModal) {
    return (
      <React.Suspense fallback={<CheckingShell />}>
        <PairingGateModal initialCode={initialPairCode} onPaired={onPaired} />
      </React.Suspense>
    );
  }

  if (status === 'unavailable') {
    return <ConnectionUnavailableModal onRetry={retry} />;
  }

  return (
    <React.Suspense fallback={<CheckingShell />}>
      {status === 'blocked' && TabBlockedModal ? (
        <TabBlockedModal
          ownerKind={ownerKind}
          ownerTier={ownerTier}
          clientTier={clientTier}
          authCompleted={authCompleted}
          onRetry={retry}
        />
      ) : (
        <>
          <App clientTier={clientTier} suspendedForHidden={status === 'hidden'} />
          {status === 'hidden' && (
            <ModalDialog
              isOpen
              isBusy
              preventUnloadWhileBusy={false}
              onClose={() => {}}
              ariaLabel="Restoring workspace access"
            >
              <div {...stylex.props(modalChromeStyles.body)}>Restoring workspace access…</div>
            </ModalDialog>
          )}
        </>
      )}
    </React.Suspense>
  );
}

function StandaloneLanView() {
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const [effectiveTheme, setEffectiveTheme] = useState<EffectiveTheme>(() =>
    resolveEffectiveTheme(readThemeChoice())
  );

  useEffect(() => {
    applyWindowTitle(LAN_VIEW_WINDOW_TITLE);
  }, []);

  useEffect(() => {
    return window.tsubasaDesktop?.onThemeChoiceChanged?.((choice) => {
      setThemeChoice(choice);
    });
  }, []);

  useEffect(() => {
    if (themeChoice === 'light' || themeChoice === 'dark') {
      setEffectiveTheme(themeChoice);
      applyDocumentTheme(themeChoice);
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
  }, [themeChoice]);

  const handleClose = window.tsubasaDesktop?.closeWindow
    ? () => window.tsubasaDesktop?.closeWindow?.()
    : undefined;

  return (
    <div
      {...stylex.props(gateStyles.unavailableRoot, effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    >
      <GhostWorkspaceBackdrop effectiveTheme={effectiveTheme} themeChoice={themeChoice} />
      <React.Suspense fallback={null}>
        {LanAccessModal && <LanAccessModal isOpen={true} onClose={handleClose} />}
      </React.Suspense>
    </div>
  );
}

function DemoReadyGate({ children }: { children: React.ReactNode }) {
  useDemoReadySignal();
  return <>{children}</>;
}

if (__TSUBASA_DEBUG__ && typeof window !== 'undefined') {
  installTsubasaDebugHook(window, {
    getInFlightReads: getInFlightReadKeys,
    resetQueryCaches: resetQueryCachesForTests,
    getTabLock: getTabLockDebugState,
    resetTabLock: resetTabLockForTests,
  });
}

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <ErrorBoundary>
        {__DEMO_MODE__ ? (
          <DemoReadyGate>
            <App />
          </DemoReadyGate>
        ) : shouldRenderStandaloneLanView() ? (
          <StandaloneLanView />
        ) : (
          <TabLockGate />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

