import { useCallback, useEffect, useRef, useState } from 'react';
import { resetDemoState, subscribeDemoSync, type DemoSyncEventType } from '../api.js';
import type { DiscoveredAccount, StorageOverview } from '../types.js';
import { registerDebugDemoReset } from '../utils/debugHook.js';
import {
  clearPoolCache,
  invalidateDiscrepancyReportCache,
  invalidateShareInspectCache,
} from '../utils/queryCache.js';
import { safeStorageSet } from '../utils/workspaceHelpers.js';

export interface UseDemoCrossTabSyncOptions {
  storage: StorageOverview | null;
  activePoolId: number;
  activePoolIdRef: React.MutableRefObject<number>;
  setActivePoolId: React.Dispatch<React.SetStateAction<number>>;
  loadedFilesPoolId: number | null;
  failedFilesLoadPoolRef: React.RefObject<number | null>;
  skipNextPoolEffectRef: React.MutableRefObject<number | null>;
  currentPath: string;
  currentPathRef: React.RefObject<string>;
  currentNavRef: React.RefObject<'files' | 'trash'>;
  foldersLength: number;
  workspaceError: string | null;
  pendingOpsCount: number;
  pendingOpsCountRef: React.RefObject<number>;
  isSyncing: boolean;
  isSyncingRef: React.RefObject<boolean>;
  isPoolSharePool: (poolId: number) => boolean;
  clearWorkspaceState: () => void;
  resetNavigationForPoolSwitch: (options?: { nav?: 'files' | 'trash' }) => void;
  onDemoResetModals: () => void;
  onPoolSwitched: () => void;
  loadClusterData: (targetPoolId?: number) => Promise<DiscoveredAccount[] | undefined>;
  loadFiles: (path: string, targetPoolId?: number) => Promise<void>;
  loadTrashFiles: (targetPoolId?: number) => Promise<void>;
  markTrashStale: (poolId?: number) => void;
  checkAccountDiscrepancies: (
    accountList: DiscoveredAccount[],
    force?: boolean,
    targetPoolId?: number
  ) => Promise<void>;
  handleNavigate: (
    newPath: string,
    options?: { selectedIds?: Set<string>; preserveSearch?: boolean; replace?: boolean }
  ) => void;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
}

export function useDemoCrossTabSync({
  storage,
  activePoolId,
  activePoolIdRef,
  setActivePoolId,
  loadedFilesPoolId,
  failedFilesLoadPoolRef,
  skipNextPoolEffectRef,
  currentPath,
  currentPathRef,
  currentNavRef,
  foldersLength,
  workspaceError,
  pendingOpsCount,
  pendingOpsCountRef,
  isSyncing,
  isSyncingRef,
  isPoolSharePool,
  clearWorkspaceState,
  resetNavigationForPoolSwitch,
  onDemoResetModals,
  onPoolSwitched,
  loadClusterData,
  loadFiles,
  loadTrashFiles,
  markTrashStale,
  checkAccountDiscrepancies,
  handleNavigate,
  surfaceWorkspaceError,
}: UseDemoCrossTabSyncOptions) {
  const [isResettingDemo, setIsResettingDemo] = useState(false);
  const isResettingDemoRef = useRef(false);
  const pendingDemoSyncRef = useRef<DemoSyncEventType | null>(null);
  const demoSyncInFlightRef = useRef(false);
  const demoSyncTimerRef = useRef<number | null>(null);
  const [hasDemoHydrated, setHasDemoHydrated] = useState(!__DEMO_MODE__);

  useEffect(() => {
    if (!__DEMO_MODE__ || hasDemoHydrated) return;
    if ((storage !== null && loadedFilesPoolId === activePoolId) || workspaceError !== null) {
      setHasDemoHydrated(true);
    }
  }, [storage, loadedFilesPoolId, activePoolId, hasDemoHydrated, workspaceError]);

  const applyDemoResetUi = useCallback(async () => {
    clearPoolCache();
    invalidateDiscrepancyReportCache();
    invalidateShareInspectCache();
    if (typeof window !== 'undefined') {
      safeStorageSet(window.sessionStorage, 'tsubasa-active-pool-id', '1');
    }
    clearWorkspaceState();
    resetNavigationForPoolSwitch({ nav: 'files' });
    onDemoResetModals();
    onPoolSwitched();
    if (activePoolIdRef.current !== 1) {
      skipNextPoolEffectRef.current = 1;
    }
    activePoolIdRef.current = 1;
    setActivePoolId(1);
    const [freshAccounts] = await Promise.all([loadClusterData(1), loadFiles('/', 1)]);
    if (freshAccounts) {
      await checkAccountDiscrepancies(freshAccounts, true, 1);
    }
  }, [
    activePoolIdRef,
    checkAccountDiscrepancies,
    clearWorkspaceState,
    loadClusterData,
    loadFiles,
    onDemoResetModals,
    onPoolSwitched,
    resetNavigationForPoolSwitch,
    setActivePoolId,
    skipNextPoolEffectRef,
  ]);

  const handleResetDemo = useCallback(async () => {
    if (!__DEMO_MODE__ || isResettingDemoRef.current) return;
    pendingDemoSyncRef.current = null;
    if (demoSyncTimerRef.current !== null) {
      window.clearTimeout(demoSyncTimerRef.current);
      demoSyncTimerRef.current = null;
    }
    isResettingDemoRef.current = true;
    setIsResettingDemo(true);
    try {
      await resetDemoState();
      await applyDemoResetUi();
    } catch (err) {
      surfaceWorkspaceError('resetDemo', err, 'Failed to reset demo');
    } finally {
      isResettingDemoRef.current = false;
      setIsResettingDemo(false);
    }
  }, [applyDemoResetUi, surfaceWorkspaceError]);

  const flushPendingDemoSync = useCallback(async () => {
    if (!__DEMO_MODE__ || demoSyncInFlightRef.current) return;

    demoSyncInFlightRef.current = true;
    try {
      while (pendingDemoSyncRef.current !== null) {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') break;
        if (
          isResettingDemoRef.current ||
          pendingOpsCountRef.current > 0 ||
          isSyncingRef.current
        ) {
          break;
        }

        const nextEvent = pendingDemoSyncRef.current;
        pendingDemoSyncRef.current = null;

        if (demoSyncTimerRef.current !== null) {
          window.clearTimeout(demoSyncTimerRef.current);
          demoSyncTimerRef.current = null;
        }

        if (nextEvent === 'reset') {
          isResettingDemoRef.current = true;
          setIsResettingDemo(true);
          try {
            await applyDemoResetUi();
          } catch (err) {
            surfaceWorkspaceError('demoSyncReset', err, 'Failed to sync demo reset');
          } finally {
            isResettingDemoRef.current = false;
            setIsResettingDemo(false);
          }
          continue;
        }

        try {
          clearPoolCache();
          invalidateDiscrepancyReportCache();
          invalidateShareInspectCache();
          markTrashStale();

          const targetPoolId = activePoolIdRef.current;
          const targetPath = currentPathRef.current;
          const [freshAccounts] = await Promise.all([
            loadClusterData(targetPoolId),
            loadFiles(targetPath, targetPoolId),
            currentNavRef.current === 'trash' ? loadTrashFiles(targetPoolId) : Promise.resolve(),
          ]);
          if (freshAccounts && !isPoolSharePool(targetPoolId)) {
            void checkAccountDiscrepancies(freshAccounts, true, targetPoolId);
          }
        } catch (err) {
          surfaceWorkspaceError('demoSyncRefresh', err, 'Failed to refresh demo workspace');
        }
      }
    } finally {
      demoSyncInFlightRef.current = false;
    }
  }, [
    activePoolIdRef,
    applyDemoResetUi,
    checkAccountDiscrepancies,
    currentNavRef,
    currentPathRef,
    isPoolSharePool,
    isSyncingRef,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    markTrashStale,
    pendingOpsCountRef,
    surfaceWorkspaceError,
  ]);

  useEffect(() => {
    if (!__DEMO_MODE__) return;

    const scheduleDemoSync = (incoming: DemoSyncEventType) => {
      pendingDemoSyncRef.current =
        pendingDemoSyncRef.current === 'reset' || incoming === 'reset' ? 'reset' : 'mutated';

      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }

      if (pendingDemoSyncRef.current === 'reset') {
        if (demoSyncTimerRef.current !== null) {
          window.clearTimeout(demoSyncTimerRef.current);
          demoSyncTimerRef.current = null;
        }
        void flushPendingDemoSync();
        return;
      }

      if (demoSyncTimerRef.current !== null) {
        window.clearTimeout(demoSyncTimerRef.current);
      }
      demoSyncTimerRef.current = window.setTimeout(() => {
        demoSyncTimerRef.current = null;
        void flushPendingDemoSync();
      }, 80);
    };

    const handleVisibleOrFocus = () => {
      if (document.visibilityState !== 'visible' || pendingDemoSyncRef.current === null) return;
      if (demoSyncTimerRef.current !== null) {
        window.clearTimeout(demoSyncTimerRef.current);
        demoSyncTimerRef.current = null;
      }
      void flushPendingDemoSync();
    };

    const unsubscribe = subscribeDemoSync((event) => {
      scheduleDemoSync(event.type);
    });
    document.addEventListener('visibilitychange', handleVisibleOrFocus);
    window.addEventListener('focus', handleVisibleOrFocus);

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibleOrFocus);
      window.removeEventListener('focus', handleVisibleOrFocus);
      if (demoSyncTimerRef.current !== null) {
        window.clearTimeout(demoSyncTimerRef.current);
        demoSyncTimerRef.current = null;
      }
    };
  }, [flushPendingDemoSync]);

  useEffect(() => {
    if (!__DEMO_MODE__) return;
    if (pendingOpsCount === 0 && !isSyncing && pendingDemoSyncRef.current !== null) {
      void flushPendingDemoSync();
    }
  }, [pendingOpsCount, isSyncing, flushPendingDemoSync]);

  useEffect(() => {
    if (!__DEMO_MODE__) return;
    if (
      loadedFilesPoolId === activePoolId &&
      failedFilesLoadPoolRef.current !== activePoolId &&
      currentPath !== '/' &&
      foldersLength === 0
    ) {
      handleNavigate('/', { preserveSearch: true, replace: true });
    }
  }, [
    activePoolId,
    currentPath,
    failedFilesLoadPoolRef,
    foldersLength,
    handleNavigate,
    loadedFilesPoolId,
  ]);

  useEffect(() => {
    if (!__TSUBASA_DEBUG__ || !__DEMO_MODE__) return;
    registerDebugDemoReset(handleResetDemo);
    return () => {
      registerDebugDemoReset(null);
    };
  }, [handleResetDemo]);

  return {
    isResettingDemo,
    hasDemoHydrated,
    handleResetDemo,
  };
}
