import React from 'react';
import ReactDOM from 'react-dom/client';
import * as stylex from '@stylexjs/stylex';
import { colors, darkColors } from './tokens.stylex.js';
import { useResolvedTheme } from './hooks/useResolvedTheme.js';
import { useDemoReadySignal } from './hooks/useDemoReadySignal.js';
import { readThemeChoice } from './utils/theme.js';
import { DemoWorkspaceBackdrop } from './demo/backdrop.js';
import { ErrorBoundary } from './primitives/ErrorBoundary.js';
import { installTsubasaDebugHook } from './utils/debugHook.js';
import { getInFlightReadKeys, resetQueryCachesForTests } from './utils/queryCache.js';
import { getTabLockDebugState, resetTabLockForTests, useTabLock } from './hooks/useTabLock.js';
import { applyWindowTitle, BASE_WINDOW_TITLE } from './utils/windowTitle.js';
import './global.css';

const App = React.lazy(() => import('./shell/App.js'));
const TabBlockedModal = React.lazy(() =>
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
  const themeChoice = readThemeChoice();

  React.useEffect(() => {
    applyWindowTitle(BASE_WINDOW_TITLE);
  }, []);

  return (
    <div
      {...stylex.props(gateStyles.checkingShell, effectiveTheme === 'dark' && darkColors)}
      data-theme={effectiveTheme}
    >
      {__DEMO_MODE__ && (
        <DemoWorkspaceBackdrop
          effectiveTheme={effectiveTheme}
          themeChoice={themeChoice}
          isDemoMode={true}
        />
      )}
    </div>
  );
}

function TabLockGate() {
  const { status, ownerKind, authCompleted } = useTabLock();

  if (status === 'checking') {
    return <CheckingShell />;
  }

  return (
    <React.Suspense fallback={<CheckingShell />}>
      {status === 'blocked' ? (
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
          <React.Suspense fallback={<CheckingShell />}>
            <DemoReadyGate>
              <App />
            </DemoReadyGate>
          </React.Suspense>
        ) : (
          <TabLockGate />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

