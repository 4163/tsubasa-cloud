import React, { useEffect, useId, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors, typography } from './tokens.stylex.js';
import { useResolvedTheme } from './hooks/useResolvedTheme.js';
import { useDemoReadySignal } from './hooks/useDemoReadySignal.js';
import { useTapActivation } from './hooks/useTapActivation.js';
import { ErrorBoundary } from './primitives/ErrorBoundary.js';
import { ModalDialog } from './primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from './primitives/ModalChrome.js';
import { IconAlertTriangle } from './primitives/Icons.js';
import { installTsubasaDebugHook } from './utils/debugHook.js';
import { getInFlightReadKeys, resetQueryCachesForTests } from './utils/queryCache.js';
import { getTabLockDebugState, resetTabLockForTests, useTabLock, type LeaseFailure } from './hooks/useTabLock.js';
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
  restoringBody: {
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    color: colors.primaryText,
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

function connectionDetail(failure: LeaseFailure | null): string {
  switch (failure?.category) {
    case 'timeout': return 'Last attempt: request timed out.';
    case 'network': return 'Last attempt: no response.';
    case 'http_5xx': return `Last attempt: server error (${failure.status}).`;
    case 'invalid_proof': return 'Last attempt: the server could not verify this desktop session.';
    case 'expired': return 'Workspace access expired before the next check.';
    case 'local_lock': return 'Last attempt: the browser could not check for other tabs.';
    default: return failure?.status == null
      ? 'Last attempt: no response.'
      : `Last attempt: unexpected response (${failure.status}).`;
  }
}

function ConnectionUnavailableModal({ onRetry, lastFailure }: { onRetry: () => void; lastFailure: LeaseFailure | null }) {
  const effectiveTheme = useResolvedTheme();
  const titleId = useId();
  const tap = useTapActivation(titleId);

  React.useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  return (
    <div
      {...stylex.props(modalChromeStyles.gateBackdropRoot, effectiveTheme === 'dark' && darkColors)}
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
          title="Connection check failed"
          icon={
            <span {...stylex.props(gateStyles.warningIcon)} aria-hidden="true">
              <IconAlertTriangle size={16} />
            </span>
          }
        />
        <div {...stylex.props(modalChromeStyles.body)}>
          <p {...stylex.props(gateStyles.unavailableBody)}>
            This window could not confirm that it still has access to your workspace. Retrying automatically.
          </p>
          <p role="status" {...stylex.props(gateStyles.unavailableBody)}>
            {connectionDetail(lastFailure)}
          </p>
        </div>
        <div {...stylex.props(modalChromeStyles.footer)}>
          <button type="button" {...tap(onRetry)} {...stylex.props(modalChromeStyles.primaryBtn)}>
            Retry now
          </button>
        </div>
      </ModalDialog>
    </div>
  );
}

function RestoringWorkspaceDialog() {
  const effectiveTheme = useResolvedTheme();

  return (
    <div
      {...stylex.props(effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    >
      <ModalDialog
        isOpen
        isBusy
        preventUnloadWhileBusy={false}
        onClose={() => {}}
        ariaLabel="Restoring workspace access"
      >
        <div {...stylex.props(modalChromeStyles.body)}>
          <p {...stylex.props(gateStyles.restoringBody)}>Restoring workspace access…</p>
        </div>
      </ModalDialog>
    </div>
  );
}

function TabLockGate() {
  const { status, ownerKind, ownerTier, clientTier, authCompleted, lastFailure, onPaired, retry } = useTabLock();
  const hasMountedAppRef = useRef(false);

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
        <PairingGateModal onPaired={onPaired} />
      </React.Suspense>
    );
  }

  if (status === 'unavailable') {
    return <ConnectionUnavailableModal onRetry={retry} lastFailure={lastFailure} />;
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
          {status === 'hidden' && <RestoringWorkspaceDialog />}
        </>
      )}
    </React.Suspense>
  );
}

function StandaloneLanView() {
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());
  const [effectiveTheme, setEffectiveTheme] = useState<EffectiveTheme>(() =>
    resolveEffectiveTheme(themeChoice)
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
      {...stylex.props(modalChromeStyles.gateBackdropRoot, effectiveTheme === 'dark' && darkColors)}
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

