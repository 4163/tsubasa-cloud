import React from 'react';
import ReactDOM from 'react-dom/client';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors } from './tokens.stylex.js';
import { useResolvedTheme } from './hooks/useResolvedTheme.js';
import { useDemoReadySignal } from './hooks/useDemoReadySignal.js';
import { ErrorBoundary } from './primitives/ErrorBoundary.js';
import { installTsubasaDebugHook } from './utils/debugHook.js';
import { getInFlightReadKeys, resetQueryCachesForTests } from './utils/queryCache.js';
import { getTabLockDebugState, resetTabLockForTests, useTabLock } from './hooks/useTabLock.js';
import { applyWindowTitle, BASE_WINDOW_TITLE } from './utils/windowTitle.js';
import App from './shell/lazyApp.js';
import './global.css';

const TabBlockedModal = __DEMO_MODE__
  ? null
  : React.lazy(() =>
      import('./shell/TabBlockedModal.js').then((m) => ({ default: m.TabBlockedModal }))
    );

const gateStyles = stylex.create({
  checkingShell: {
    position: 'fixed',
    inset: 0,
    backgroundColor: colors.canvas,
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

function TabLockGate() {
  const { status, ownerKind, authCompleted } = useTabLock();

  if (status === 'checking') {
    return <CheckingShell />;
  }

  return (
    <React.Suspense fallback={<CheckingShell />}>
      {status === 'blocked' && TabBlockedModal ? (
        <TabBlockedModal ownerKind={ownerKind} authCompleted={authCompleted} />
      ) : (
        <App />
      )}
    </React.Suspense>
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
        ) : (
          <TabLockGate />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

