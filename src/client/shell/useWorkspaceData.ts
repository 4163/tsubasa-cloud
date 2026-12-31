import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../api.js';
import type {
  ClientFileRecord,
  ClientFolder,
  DiscoveredAccount,
  DiscrepancyReport,
  PoolSummary,
  StorageOverview,
  StoredShareLink,
} from '../types.js';
import { SHARE_POOL_RESERVE_ID } from '../utils/format.js';
import {
  clearPoolCache,
  dedupeInFlight,
  getPoolCache,
  markPoolTrashStale,
  setDiscrepancyReportCache,
  setPoolCache,
} from '../utils/queryCache.js';
import { subscribeAuthCompleted } from '../hooks/useTabLock.js';
import {
  extractErrorMessage,
  isAbortError,
  readResponseError,
  safeStorageGet,
  safeStorageSet,
  stripOAuthSearchParams,
} from '../utils/workspaceHelpers.js';

const discrepancyCooldownMap = new Map<string, number>();
const DISCREPANCY_COOLDOWN_MS = 60_000;
export const DISCREPANCY_SCAN_CONCURRENCY = 2;

export function discrepancyCooldownKey(poolId: number, accountId: string): string {
  return `${poolId}:${accountId}`;
}

export function isAccountDiscrepancyOnCooldown(
  cooldownMap: ReadonlyMap<string, number>,
  poolId: number,
  accountId: string,
  force: boolean,
  nowMs = Date.now(),
  cooldownMs = DISCREPANCY_COOLDOWN_MS
): boolean {
  if (force) return false;
  const lastScanMs = cooldownMap.get(discrepancyCooldownKey(poolId, accountId));
  if (lastScanMs === undefined) return false;
  return nowMs - lastScanMs < cooldownMs;
}

export function clearDiscrepancyCooldownForPool(
  cooldownMap: Map<string, number>,
  poolId: number
): void {
  const prefix = `${poolId}:`;
  for (const key of Array.from(cooldownMap.keys())) {
    if (key.startsWith(prefix)) {
      cooldownMap.delete(key);
    }
  }
}

export async function drainDiscrepancyErrorResponse(res: {
  arrayBuffer?: () => Promise<ArrayBuffer>;
  text?: () => Promise<string>;
}): Promise<null> {
  if (typeof res.arrayBuffer === 'function') {
    await res.arrayBuffer().catch(() => {});
  } else if (typeof res.text === 'function') {
    await res.text().catch(() => {});
  }
  return null;
}

type DiscrepancyWaiter = (completed: boolean) => void;

type DiscrepancyScanFn = (
  accountId: string,
  force: boolean,
  signal: AbortSignal
) => Promise<boolean>;

interface DiscrepancyQueueTask {
  accountId: string;
  force: boolean;
  scanAccount: DiscrepancyScanFn;
  isCurrent: () => boolean;
  waiters: DiscrepancyWaiter[];
}

interface DiscrepancyInFlightEntry {
  force: boolean;
  waiters: DiscrepancyWaiter[];
}

interface ActivePoolDiscrepancyRun {
  poolId: number;
  controller: AbortController;
  queue: DiscrepancyQueueTask[];
  queuedByAccount: Map<string, DiscrepancyQueueTask>;
  inFlight: Map<string, DiscrepancyInFlightEntry>;
  rerunForced: Map<string, DiscrepancyQueueTask>;
  activeWorkers: number;
  disposed: boolean;
}

export interface DiscrepancyScanScheduler {
  enqueue(
    poolId: number,
    accountIds: readonly string[],
    options: {
      force?: boolean;
      isCurrent: () => boolean;
      scanAccount: DiscrepancyScanFn;
    }
  ): Promise<boolean>;
  abortPool(poolId: number): void;
  abortAll(): void;
}

function resolveWaiters(waiters: DiscrepancyWaiter[], completed: boolean): void {
  while (waiters.length > 0) {
    const resolve = waiters.shift();
    resolve?.(completed);
  }
}

function moveTaskToFront(
  queue: DiscrepancyQueueTask[],
  task: DiscrepancyQueueTask,
  insertIndex: number
): number {
  const existingIdx = queue.indexOf(task);
  if (existingIdx !== -1) {
    if (existingIdx < insertIndex) {
      return insertIndex;
    }
    if (existingIdx === insertIndex) {
      return insertIndex + 1;
    }
    queue.splice(existingIdx, 1);
  }
  queue.splice(insertIndex, 0, task);
  return insertIndex + 1;
}

export function createDiscrepancyScanScheduler(options?: {
  concurrency?: number;
  cooldownMap?: Map<string, number>;
  cooldownMs?: number;
  now?: () => number;
}): DiscrepancyScanScheduler {
  const concurrency = Math.max(1, Math.floor(options?.concurrency ?? DISCREPANCY_SCAN_CONCURRENCY) || 1);
  const cooldownMap = options?.cooldownMap ?? new Map<string, number>();
  const cooldownMs = options?.cooldownMs ?? DISCREPANCY_COOLDOWN_MS;
  const now = options?.now ?? Date.now;
  const activeRuns = new Map<number, ActivePoolDiscrepancyRun>();

  const cleanupRunIfIdle = (run: ActivePoolDiscrepancyRun) => {
    if (
      run.activeWorkers === 0 &&
      run.queue.length === 0 &&
      run.inFlight.size === 0 &&
      run.rerunForced.size === 0 &&
      activeRuns.get(run.poolId) === run
    ) {
      activeRuns.delete(run.poolId);
    }
  };

  const pump = (run: ActivePoolDiscrepancyRun) => {
    while (!run.disposed && !run.controller.signal.aborted && run.activeWorkers < concurrency && run.queue.length > 0) {
      const task = run.queue.shift()!;
      run.queuedByAccount.delete(task.accountId);
      const inFlightEntry: DiscrepancyInFlightEntry = {
        force: task.force,
        waiters: task.waiters,
      };
      run.inFlight.set(task.accountId, inFlightEntry);
      run.activeWorkers += 1;

      void (async () => {
        let taskCompleted = false;
        try {
          if (!run.disposed && !run.controller.signal.aborted && task.isCurrent()) {
            let ok = false;
            try {
              ok = await task.scanAccount(task.accountId, task.force, run.controller.signal);
            } catch {
              ok = false;
            }
            const stillActive = !run.disposed && !run.controller.signal.aborted && task.isCurrent();
            taskCompleted = stillActive;
            if (ok && stillActive && !run.rerunForced.has(task.accountId)) {
              cooldownMap.set(discrepancyCooldownKey(run.poolId, task.accountId), now());
            }
          }
        } finally {
          run.inFlight.delete(task.accountId);
          run.activeWorkers -= 1;
          resolveWaiters(inFlightEntry.waiters, taskCompleted);

          const rerunTask = run.rerunForced.get(task.accountId);
          if (rerunTask) {
            run.rerunForced.delete(task.accountId);
            if (!run.disposed && !run.controller.signal.aborted) {
              run.queue.unshift(rerunTask);
              run.queuedByAccount.set(rerunTask.accountId, rerunTask);
            } else {
              resolveWaiters(rerunTask.waiters, false);
            }
          }

          if (!run.disposed && !run.controller.signal.aborted) {
            pump(run);
          }
          cleanupRunIfIdle(run);
        }
      })();
    }
  };

  const abortRun = (run: ActivePoolDiscrepancyRun) => {
    if (run.disposed) return;
    run.disposed = true;
    if (activeRuns.get(run.poolId) === run) {
      activeRuns.delete(run.poolId);
    }
    if (!run.controller.signal.aborted) {
      run.controller.abort();
    }
    const queuedTasks = run.queue.splice(0);
    run.queuedByAccount.clear();
    for (const task of queuedTasks) {
      resolveWaiters(task.waiters, false);
    }
    for (const task of run.rerunForced.values()) {
      resolveWaiters(task.waiters, false);
    }
    run.rerunForced.clear();
    for (const entry of run.inFlight.values()) {
      resolveWaiters(entry.waiters, false);
    }
  };

  return {
    enqueue(poolId, accountIds, callOptions) {
      const force = callOptions.force === true;
      const uniqueIds = Array.from(new Set(accountIds));
      if (uniqueIds.length === 0) {
        return Promise.resolve(true);
      }

      const nowMs = now();
      const pendingIds: string[] = [];
      for (const accountId of uniqueIds) {
        if (force) {
          cooldownMap.delete(discrepancyCooldownKey(poolId, accountId));
          pendingIds.push(accountId);
        } else if (!isAccountDiscrepancyOnCooldown(cooldownMap, poolId, accountId, false, nowMs, cooldownMs)) {
          pendingIds.push(accountId);
        }
      }

      if (pendingIds.length === 0) {
        return Promise.resolve(true);
      }

      let run = activeRuns.get(poolId);
      if (!run || run.disposed || run.controller.signal.aborted) {
        run = {
          poolId,
          controller: new AbortController(),
          queue: [],
          queuedByAccount: new Map(),
          inFlight: new Map(),
          rerunForced: new Map(),
          activeWorkers: 0,
          disposed: false,
        };
        activeRuns.set(poolId, run);
      }

      const waitPromises: Array<Promise<boolean>> = [];
      const addWaiter = (waiters: DiscrepancyWaiter[]) => {
        waitPromises.push(
          new Promise<boolean>((resolve) => {
            waiters.push(resolve);
          })
        );
      };

      let forcedInsertIndex = 0;
      for (const accountId of pendingIds) {
        const inFlightEntry = run.inFlight.get(accountId);
        if (inFlightEntry) {
          if (force) {
            let rerunTask = run.rerunForced.get(accountId);
            if (!rerunTask) {
              rerunTask = {
                accountId,
                force: true,
                scanAccount: callOptions.scanAccount,
                isCurrent: callOptions.isCurrent,
                waiters: [],
              };
              run.rerunForced.set(accountId, rerunTask);
            } else {
              rerunTask.scanAccount = callOptions.scanAccount;
              rerunTask.isCurrent = callOptions.isCurrent;
            }
            addWaiter(rerunTask.waiters);
          } else {
            const rerunTask = run.rerunForced.get(accountId);
            addWaiter(rerunTask ? rerunTask.waiters : inFlightEntry.waiters);
          }
          continue;
        }

        let queuedTask = run.queuedByAccount.get(accountId);
        if (queuedTask) {
          if (force) {
            queuedTask.force = true;
            queuedTask.scanAccount = callOptions.scanAccount;
            queuedTask.isCurrent = callOptions.isCurrent;
            forcedInsertIndex = moveTaskToFront(run.queue, queuedTask, forcedInsertIndex);
          }
          addWaiter(queuedTask.waiters);
          continue;
        }

        queuedTask = {
          accountId,
          force,
          scanAccount: callOptions.scanAccount,
          isCurrent: callOptions.isCurrent,
          waiters: [],
        };
        run.queuedByAccount.set(accountId, queuedTask);
        if (force) {
          run.queue.splice(forcedInsertIndex, 0, queuedTask);
          forcedInsertIndex += 1;
        } else {
          run.queue.push(queuedTask);
        }
        addWaiter(queuedTask.waiters);
      }

      pump(run);
      cleanupRunIfIdle(run);

      if (waitPromises.length === 0) {
        return Promise.resolve(true);
      }
      return Promise.all(waitPromises).then((results) => results.every(Boolean));
    },
    abortPool(poolId) {
      const run = activeRuns.get(poolId);
      if (run) {
        abortRun(run);
      }
    },
    abortAll() {
      for (const run of Array.from(activeRuns.values())) {
        abortRun(run);
      }
    },
  };
}

export interface UseWorkspaceDataOptions {
  currentPathRef: React.RefObject<string>;
  isSyncingRef: React.RefObject<boolean>;
  pendingOpsCountRef: React.RefObject<number>;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
  onClearUiState: () => void;
  onRestoreCachedPoolUi: () => void;
  onPoolSwitched: () => void;
  onAuthConflictsDetected: (accountFilterId?: string) => void;
}

export function useWorkspaceData({
  currentPathRef,
  isSyncingRef,
  pendingOpsCountRef,
  surfaceWorkspaceError,
  onClearUiState,
  onRestoreCachedPoolUi,
  onPoolSwitched,
  onAuthConflictsDetected,
}: UseWorkspaceDataOptions) {
  const [pools, setPools] = useState<PoolSummary[]>([
    { id: 1, name: 'Pool 1', driveFolderName: '_Tsubasa~ Pool 1', accountCount: 0, fileCount: 0, totalBytes: 0 },
  ]);
  const [activePoolId, setActivePoolId] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = Number(safeStorageGet(window.sessionStorage, 'tsubasa-active-pool-id'));
      if (Number.isInteger(saved) && saved >= 1) return saved;
    }
    return 1;
  });

  useEffect(() => {
    if (typeof window !== 'undefined') {
      safeStorageSet(window.sessionStorage, 'tsubasa-active-pool-id', String(activePoolId));
    }
  }, [activePoolId]);

  const activePool = useMemo(
    () => pools.find((p) => p.id === activePoolId),
    [pools, activePoolId]
  );
  const isSharePoolActive = Boolean(activePool?.isSharePool);

  const [storage, setStorage] = useState<StorageOverview | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredAccount[]>([]);
  const [files, setFiles] = useState<ClientFileRecord[]>([]);
  const [folders, setFolders] = useState<ClientFolder[]>([]);
  const [trashedFiles, setTrashedFiles] = useState<ClientFileRecord[]>([]);
  const [loadedFilesPoolId, setLoadedFilesPoolId] = useState<number | null>(null);
  const [loadedTrashPoolId, setLoadedTrashPoolId] = useState<number | null>(null);
  const [shareLinksByBatch, setShareLinksByBatch] = useState<Record<string, StoredShareLink[]>>({});
  const [shareLinksPoolId, setShareLinksPoolId] = useState<number | null>(null);
  const [pendingDiscrepancies, setPendingDiscrepancies] = useState<Record<string, boolean>>({});

  const filesRequestSeqRef = useRef(0);
  const trashRequestSeqRef = useRef(0);
  const clusterRequestSeqRef = useRef(0);
  const clusterVersions = useRef(new Map<number, number>());
  const contentVersions = useRef(new Map<number, number>());
  const filesAbortRef = useRef<{ poolId: number; controller: AbortController } | null>(null);
  const trashAbortRef = useRef<{ poolId: number; controller: AbortController } | null>(null);
  const clusterAbortRef = useRef<{ poolId: number; controller: AbortController } | null>(null);
  const discrepancySchedulerRef = useRef<DiscrepancyScanScheduler | null>(null);
  if (!discrepancySchedulerRef.current) {
    discrepancySchedulerRef.current = createDiscrepancyScanScheduler({
      cooldownMap: discrepancyCooldownMap,
    });
  }
  const presentAuthSeqRef = useRef(0);
  const trashStaleRef = useRef(false);
  const failedFilesLoadPoolRef = useRef<number | null>(null);
  const skipNextPoolEffectRef = useRef<number | null>(null);

  const activePoolIdRef = useRef(activePoolId);
  activePoolIdRef.current = activePoolId;
  const poolsRef = useRef(pools);
  poolsRef.current = pools;
  const filesRef = useRef(files);
  filesRef.current = files;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const trashedFilesRef = useRef(trashedFiles);
  trashedFilesRef.current = trashedFiles;
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const discoveredRef = useRef(discovered);
  discoveredRef.current = discovered;
  const loadedFilesPoolIdRef = useRef(loadedFilesPoolId);
  loadedFilesPoolIdRef.current = loadedFilesPoolId;
  const loadedTrashPoolIdRef = useRef(loadedTrashPoolId);
  loadedTrashPoolIdRef.current = loadedTrashPoolId;
  const shareLinksByBatchRef = useRef(shareLinksByBatch);
  shareLinksByBatchRef.current = shareLinksByBatch;
  const shareLinksPoolIdRef = useRef(shareLinksPoolId);
  shareLinksPoolIdRef.current = shareLinksPoolId;
  const pendingDiscrepanciesRef = useRef(pendingDiscrepancies);
  pendingDiscrepanciesRef.current = pendingDiscrepancies;

  const isPoolSharePool = useCallback(
    (poolId: number): boolean =>
      poolsRef.current.some((p) => p.id === poolId && p.isSharePool) || poolId >= SHARE_POOL_RESERVE_ID,
    []
  );

  const markTrashStale = useCallback((poolId?: number) => {
    const targetPoolId = poolId ?? activePoolIdRef.current;
    if (targetPoolId === activePoolIdRef.current) {
      trashStaleRef.current = true;
    }
    markPoolTrashStale(targetPoolId);
  }, []);

  useEffect(() => {
    return () => {
      filesAbortRef.current?.controller.abort();
      filesAbortRef.current = null;
      trashAbortRef.current?.controller.abort();
      trashAbortRef.current = null;
      clusterAbortRef.current?.controller.abort();
      clusterAbortRef.current = null;
      discrepancySchedulerRef.current?.abortAll();
    };
  }, []);

  const enqueueAccountDiscrepancies = useCallback(
    async (accountList: DiscoveredAccount[], force = false, targetPoolId?: number): Promise<boolean> => {
      const poolId = targetPoolId ?? activePoolIdRef.current;
      if (isPoolSharePool(poolId)) {
        return false;
      }
      const authAccounts = accountList.filter(
        (a) => (a.poolId ?? poolId) === poolId && a.authorized
      );
      if (authAccounts.length === 0) {
        return true;
      }

      const scheduler = discrepancySchedulerRef.current;
      if (!scheduler) {
        return false;
      }

      const isCurrent = () => activePoolIdRef.current === poolId;

      return scheduler.enqueue(
        poolId,
        authAccounts.map((acc) => acc.accountId),
        {
          force,
          isCurrent,
          scanAccount: async (accountId, accountForce, scanSignal) => {
            try {
              const report = await dedupeInFlight(
                `discrepancy:${poolId}:${accountId}:${accountForce ? '1' : '0'}`,
                async (signal) => {
                  const res = await client.api.sync['external-changes'][':accountId'].$get(
                    {
                      param: { accountId },
                      query: accountForce ? { refresh: '1' } : {},
                    },
                    { init: { signal } }
                  );
                  if (!res.ok) return drainDiscrepancyErrorResponse(res);
                  return (await res.json()) as DiscrepancyReport;
                },
                scanSignal
              );
              if (!report) return false;
              setDiscrepancyReportCache(accountId, report);
              if (scanSignal.aborted || !isCurrent()) {
                return false;
              }
              const count =
                (report?.conflicts?.length ?? 0) +
                (report?.overCeiling?.length ?? 0) +
                (report?.unindexed?.length ?? 0) +
                (report?.modified?.length ?? 0) +
                (report?.missingRemote?.length ?? 0);
              const hasDiscrepancy = count > 0;
              setPendingDiscrepancies((prev) => {
                if (Boolean(prev[accountId]) === hasDiscrepancy) {
                  return prev;
                }
                const next = { ...prev, [accountId]: hasDiscrepancy };
                setPoolCache(poolId, { pendingDiscrepancies: next });
                return next;
              });
              return true;
            } catch (err) {
              if (isAbortError(err)) return false;
              return false;
            }
          },
        }
      );
    },
    [isPoolSharePool]
  );

  const checkAccountDiscrepancies = useCallback(
    async (accountList: DiscoveredAccount[], force = false, targetPoolId?: number): Promise<void> => {
      await enqueueAccountDiscrepancies(accountList, force, targetPoolId);
    },
    [enqueueAccountDiscrepancies]
  );

  const invalidateAccountPool = useCallback((poolId: number) => {
    clearPoolCache(poolId);
    clusterVersions.current.set(poolId, (clusterVersions.current.get(poolId) ?? 0) + 1);
    contentVersions.current.set(poolId, (contentVersions.current.get(poolId) ?? 0) + 1);
  }, []);

  const loadClusterData = useCallback(
    async (targetPoolId?: number, fresh = false): Promise<DiscoveredAccount[] | undefined> => {
      const effectivePoolId = targetPoolId ?? activePoolIdRef.current;
      const version = (clusterVersions.current.get(effectivePoolId) ?? 0) + Number(fresh);
      if (fresh) clusterVersions.current.set(effectivePoolId, version);
      const isActivePool = activePoolIdRef.current === effectivePoolId;
      const reqSeq = isActivePool ? ++clusterRequestSeqRef.current : clusterRequestSeqRef.current;

      if (isActivePool && clusterAbortRef.current && clusterAbortRef.current.poolId !== effectivePoolId) {
        clusterAbortRef.current.controller.abort();
        clusterAbortRef.current = null;
      }
      const controller =
        clusterAbortRef.current?.poolId === effectivePoolId &&
        !clusterAbortRef.current.controller.signal.aborted
          ? clusterAbortRef.current.controller
          : new AbortController();
      if (isActivePool) {
        clusterAbortRef.current = { poolId: effectivePoolId, controller };
      }

      try {
        const result = await dedupeInFlight(
          `cluster:${effectivePoolId}:${version}`,
          async (signal) => {
            const [poolsRes, storageRes, poolRes] = await Promise.all([
              client.api.pools.$get(undefined, { init: { signal } }),
              client.api.storage.overview.$get(
                { query: { poolId: String(effectivePoolId) } },
                { init: { signal } }
              ),
              client.api.accounts.pool.$get(
                { query: { poolId: String(effectivePoolId) } },
                { init: { signal } }
              ),
            ]);
            const [poolsData, storageData, poolData, poolsErr, storageErr, poolErr] = await Promise.all([
              poolsRes.ok ? poolsRes.json() : Promise.resolve(null),
              storageRes.ok ? storageRes.json() : Promise.resolve(null),
              poolRes.ok ? poolRes.json() : Promise.resolve(null),
              poolsRes.ok ? Promise.resolve(null) : readResponseError(poolsRes, 'Failed to load pools'),
              storageRes.ok ? Promise.resolve(null) : readResponseError(storageRes, 'Failed to load storage overview'),
              poolRes.ok ? Promise.resolve(null) : readResponseError(poolRes, 'Failed to load accounts'),
            ]);
            const error = poolsErr || storageErr || poolErr;
            return { poolsData, storageData, poolData, error };
          },
          controller.signal
        );

        const isStillActive = activePoolIdRef.current === effectivePoolId;
        const { poolsData, storageData, poolData, error } = result;
        if ((clusterVersions.current.get(effectivePoolId) ?? 0) !== version ||
            (isStillActive && clusterRequestSeqRef.current !== reqSeq)) {
          return fresh ? poolData?.accounts : undefined;
        }

        if (poolsData && isStillActive) {
          setPools(poolsData.pools);
          if (poolsData.pools.length > 0 && !poolsData.pools.some((p) => p.id === effectivePoolId)) {
            const fallbackPool = poolsData.pools.find((p) => !p.isSharePool) ?? poolsData.pools[0];
            setActivePoolId(fallbackPool.id);
          }
        }
        if (storageData) {
          setPoolCache(effectivePoolId, { storage: storageData as StorageOverview });
          if (isStillActive) {
            setStorage(storageData as StorageOverview);
          }
        }
        if (poolData) {
          const accounts = poolData.accounts as DiscoveredAccount[];
          setPoolCache(effectivePoolId, { discovered: accounts });
          if (isStillActive) {
            setDiscovered(accounts);
          }
          if (error && isStillActive) {
            surfaceWorkspaceError('loadClusterData', error, 'Failed to load workspace status');
          }
          return accounts;
        }
        if (error && isStillActive) {
          surfaceWorkspaceError('loadClusterData', error, 'Failed to load workspace status');
        }
      } catch (err) {
        if (isAbortError(err)) return undefined;
        if (activePoolIdRef.current !== effectivePoolId || clusterRequestSeqRef.current !== reqSeq ||
            (clusterVersions.current.get(effectivePoolId) ?? 0) !== version) {
          return undefined;
        }
        surfaceWorkspaceError('loadClusterData', err, 'Failed to load workspace status');
      } finally {
        if (clusterAbortRef.current?.controller === controller) {
          clusterAbortRef.current = null;
        }
      }
      return undefined;
    },
    [surfaceWorkspaceError]
  );

  const loadFiles = useCallback(
    async (path: string, targetPoolId?: number) => {
      const reqPoolId = targetPoolId ?? activePoolIdRef.current;
      const version = contentVersions.current.get(reqPoolId) ?? 0;
      const reqIsSharePool =
        poolsRef.current.some((p) => p.id === reqPoolId && p.isSharePool) || reqPoolId >= SHARE_POOL_RESERVE_ID;
      const isActivePool = activePoolIdRef.current === reqPoolId;
      const reqSeq = isActivePool ? ++filesRequestSeqRef.current : filesRequestSeqRef.current;

      if (isActivePool && filesAbortRef.current && filesAbortRef.current.poolId !== reqPoolId) {
        filesAbortRef.current.controller.abort();
        filesAbortRef.current = null;
      }
      const controller =
        filesAbortRef.current?.poolId === reqPoolId &&
        !filesAbortRef.current.controller.signal.aborted
          ? filesAbortRef.current.controller
          : new AbortController();
      if (isActivePool) {
        filesAbortRef.current = { poolId: reqPoolId, controller };
      }

      try {
        const result = await dedupeInFlight(
          `files:${reqPoolId}:${version}`,
          async (signal) => {
            let linksError: string | null = null;
            const [res, linksRes] = await Promise.all([
              client.api.files.$get(
                { query: { path, poolId: String(reqPoolId) } },
                { init: { signal } }
              ),
              reqIsSharePool
                ? client.api.share.links
                    .$get(
                      { query: { poolId: String(reqPoolId) } },
                      { init: { signal } }
                    )
                    .catch((err) => {
                      if (!isAbortError(err)) {
                        linksError = extractErrorMessage(err, 'Failed to load share links');
                      }
                      return null;
                    })
                : Promise.resolve(null),
            ]);
            if (!res.ok) {
              const error = await readResponseError(res, 'Failed to load files');
              return { ok: false as const, error };
            }
            if (reqIsSharePool && linksRes && !linksRes.ok) {
              linksError = await readResponseError(linksRes, 'Failed to load share links');
            }
            const [data, linksData] = await Promise.all([
              res.json(),
              reqIsSharePool && linksRes?.ok ? linksRes.json().catch(() => null) : Promise.resolve(null),
            ]);
            return { ok: true as const, data, linksData, linksError };
          },
          controller.signal
        );

        const isStillActive = activePoolIdRef.current === reqPoolId;
        if ((contentVersions.current.get(reqPoolId) ?? 0) !== version) return;
        if (isStillActive && filesRequestSeqRef.current !== reqSeq) return;
        if (result.ok) {
          if (failedFilesLoadPoolRef.current === reqPoolId) {
            failedFilesLoadPoolRef.current = null;
          }
          const nextFiles = result.data.files as ClientFileRecord[];
          const nextFolders = result.data.folders as ClientFolder[];

          if (reqIsSharePool) {
            if (result.linksData) {
              const grouped: Record<string, StoredShareLink[]> = {};
              for (const link of result.linksData.links) {
                if (!grouped[link.batchFolderName]) {
                  grouped[link.batchFolderName] = [];
                }
                grouped[link.batchFolderName].push(link);
              }
              setPoolCache(reqPoolId, {
                files: nextFiles,
                folders: nextFolders,
                loadedFilesPoolId: reqPoolId,
                shareLinksByBatch: grouped,
                shareLinksPoolId: reqPoolId,
              });
              if (isStillActive) {
                setFiles(nextFiles);
                setFolders(nextFolders);
                setLoadedFilesPoolId(reqPoolId);
                setShareLinksByBatch(grouped);
                setShareLinksPoolId(reqPoolId);
              }
            } else {
              setPoolCache(reqPoolId, {
                files: nextFiles,
                folders: nextFolders,
                loadedFilesPoolId: reqPoolId,
              });
              if (isStillActive) {
                setFiles(nextFiles);
                setFolders(nextFolders);
                setLoadedFilesPoolId(reqPoolId);
              }
            }
            if (result.linksError && isStillActive) {
              surfaceWorkspaceError('loadFiles.shareLinks', result.linksError, 'Failed to load share links');
            }
          } else {
            setPoolCache(reqPoolId, {
              files: nextFiles,
              folders: nextFolders,
              loadedFilesPoolId: reqPoolId,
              shareLinksByBatch: {},
              shareLinksPoolId: reqPoolId,
            });
            if (isStillActive) {
              setFiles(nextFiles);
              setFolders(nextFolders);
              setLoadedFilesPoolId(reqPoolId);
              setShareLinksByBatch({});
              setShareLinksPoolId(reqPoolId);
            }
          }
        } else if (isStillActive) {
          failedFilesLoadPoolRef.current = reqPoolId;
          setLoadedFilesPoolId(reqPoolId);
          surfaceWorkspaceError('loadFiles', result.error, 'Failed to load files');
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if ((contentVersions.current.get(reqPoolId) ?? 0) !== version) return;
        if (activePoolIdRef.current !== reqPoolId || filesRequestSeqRef.current !== reqSeq) return;
        failedFilesLoadPoolRef.current = reqPoolId;
        surfaceWorkspaceError('loadFiles', err, 'Failed to load files');
        setLoadedFilesPoolId(reqPoolId);
      } finally {
        if (filesAbortRef.current?.controller === controller) {
          filesAbortRef.current = null;
        }
      }
    },
    [surfaceWorkspaceError]
  );

  const loadTrashFiles = useCallback(
    async (targetPoolId?: number) => {
      const reqPoolId = targetPoolId ?? activePoolIdRef.current;
      const version = contentVersions.current.get(reqPoolId) ?? 0;
      const isActivePool = activePoolIdRef.current === reqPoolId;
      const reqSeq = isActivePool ? ++trashRequestSeqRef.current : trashRequestSeqRef.current;

      if (isActivePool && trashAbortRef.current && trashAbortRef.current.poolId !== reqPoolId) {
        trashAbortRef.current.controller.abort();
        trashAbortRef.current = null;
      }
      const controller =
        trashAbortRef.current?.poolId === reqPoolId &&
        !trashAbortRef.current.controller.signal.aborted
          ? trashAbortRef.current.controller
          : new AbortController();
      if (isActivePool) {
        trashAbortRef.current = { poolId: reqPoolId, controller };
      }

      try {
        const result = await dedupeInFlight(
          `trash:${reqPoolId}:${version}`,
          async (signal) => {
            const res = await client.api.trash.$get(
              { query: { poolId: String(reqPoolId) } },
              { init: { signal } }
            );
            if (!res.ok) {
              const error = await readResponseError(res, 'Failed to load trash');
              return { ok: false as const, error };
            }
            return { ok: true as const, data: await res.json() };
          },
          controller.signal
        );

        const isStillActive = activePoolIdRef.current === reqPoolId;
        if ((contentVersions.current.get(reqPoolId) ?? 0) !== version) return;
        if (isStillActive && trashRequestSeqRef.current !== reqSeq) return;
        if (result.ok) {
          const nextTrashed = (result.data.files as ClientFileRecord[]) || [];
          setPoolCache(reqPoolId, {
            trashedFiles: nextTrashed,
            loadedTrashPoolId: reqPoolId,
            trashStale: false,
          });
          if (isStillActive) {
            setTrashedFiles(nextTrashed);
            trashStaleRef.current = false;
            setLoadedTrashPoolId(reqPoolId);
          }
        } else if (isStillActive) {
          setLoadedTrashPoolId(reqPoolId);
          surfaceWorkspaceError('loadTrashFiles', result.error, 'Failed to load trash');
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if ((contentVersions.current.get(reqPoolId) ?? 0) !== version) return;
        if (activePoolIdRef.current !== reqPoolId || trashRequestSeqRef.current !== reqSeq) return;
        surfaceWorkspaceError('loadTrashFiles', err, 'Failed to load trash');
        setLoadedTrashPoolId(reqPoolId);
      } finally {
        if (trashAbortRef.current?.controller === controller) {
          trashAbortRef.current = null;
        }
      }
    },
    [surfaceWorkspaceError]
  );

  useEffect(() => {
    if (skipNextPoolEffectRef.current === activePoolId) {
      skipNextPoolEffectRef.current = null;
      return;
    }
    void loadClusterData(activePoolId);
    void loadFiles(currentPathRef.current, activePoolId);
  }, [activePoolId, currentPathRef, loadClusterData, loadFiles]);

  const authAccountsKey = useMemo(() => {
    if (isSharePoolActive) return '';
    return discovered
      .filter((a) => (a.poolId ?? activePoolId) === activePoolId && a.authorized)
      .map((a) => a.accountId)
      .sort()
      .join(',');
  }, [discovered, activePoolId, isSharePoolActive]);

  useEffect(() => {
    if (!isSharePoolActive && authAccountsKey) {
      void checkAccountDiscrepancies(discoveredRef.current, false, activePoolId);
    }
  }, [activePoolId, isSharePoolActive, authAccountsKey, checkAccountDiscrepancies]);

  const clearWorkspaceState = useCallback(() => {
    clusterAbortRef.current?.controller.abort();
    clusterAbortRef.current = null;
    discrepancySchedulerRef.current?.abortAll();
    filesAbortRef.current?.controller.abort();
    filesAbortRef.current = null;
    trashAbortRef.current?.controller.abort();
    trashAbortRef.current = null;

    clusterRequestSeqRef.current++;
    filesRequestSeqRef.current++;
    trashRequestSeqRef.current++;

    setStorage(null);
    setDiscovered([]);
    setFiles([]);
    setFolders([]);
    setTrashedFiles([]);
    setLoadedFilesPoolId(null);
    setLoadedTrashPoolId(null);
    setShareLinksByBatch({});
    setShareLinksPoolId(null);
    setPendingDiscrepancies({});
    trashStaleRef.current = false;
    onClearUiState();
  }, [onClearUiState]);

  const handleSelectPool = useCallback(
    (nextPoolId: number) => {
      const prevPoolId = activePoolIdRef.current;
      if (nextPoolId === prevPoolId) return;

      setPoolCache(prevPoolId, {
        files: filesRef.current,
        folders: foldersRef.current,
        trashedFiles: trashedFilesRef.current,
        storage: storageRef.current,
        discovered: discoveredRef.current,
        shareLinksByBatch: shareLinksByBatchRef.current,
        pendingDiscrepancies: pendingDiscrepanciesRef.current,
        loadedFilesPoolId: loadedFilesPoolIdRef.current,
        loadedTrashPoolId: loadedTrashPoolIdRef.current,
        shareLinksPoolId: shareLinksPoolIdRef.current,
        trashStale: trashStaleRef.current,
      });

      clusterAbortRef.current?.controller.abort();
      discrepancySchedulerRef.current?.abortAll();
      filesAbortRef.current?.controller.abort();
      trashAbortRef.current?.controller.abort();

      clusterRequestSeqRef.current++;
      filesRequestSeqRef.current++;
      trashRequestSeqRef.current++;

      const cached = getPoolCache(nextPoolId);
      activePoolIdRef.current = nextPoolId;
      startTransition(() => {
        if (cached) {
          setFiles(cached.files);
          setFolders(cached.folders);
          setTrashedFiles(cached.trashedFiles);
          setStorage(cached.storage);
          setDiscovered(cached.discovered);
          setShareLinksByBatch(cached.shareLinksByBatch);
          setPendingDiscrepancies(cached.pendingDiscrepancies);
          setLoadedFilesPoolId(cached.loadedFilesPoolId);
          setLoadedTrashPoolId(cached.loadedTrashPoolId);
          setShareLinksPoolId(cached.shareLinksPoolId);
          trashStaleRef.current = cached.trashStale;
          onRestoreCachedPoolUi();
        } else {
          clearWorkspaceState();
        }
        setActivePoolId(nextPoolId);
        onPoolSwitched();
      });
    },
    [clearWorkspaceState, onPoolSwitched, onRestoreCachedPoolUi]
  );

  const presentAuthorizedAccount = useCallback(
    async ({
      accountFilterId,
      targetPool,
      conflictsCount,
    }: {
      accountFilterId?: string;
      targetPool: number;
      conflictsCount: number;
    }) => {
      const authSeq = ++presentAuthSeqRef.current;
      const isStillCurrent = () =>
        presentAuthSeqRef.current === authSeq && activePoolIdRef.current === targetPool;
      const switchingPool = targetPool !== activePoolIdRef.current;
      const nextPath = switchingPool ? '/' : currentPathRef.current;
      if (switchingPool) {
        skipNextPoolEffectRef.current = targetPool;
        handleSelectPool(targetPool);
      }
      clearDiscrepancyCooldownForPool(discrepancyCooldownMap, targetPool);
      const [freshAccounts] = await Promise.all([
        loadClusterData(targetPool),
        loadFiles(nextPath, targetPool),
      ]);
      if (!isStillCurrent()) {
        return;
      }
      const scanCompleted = freshAccounts
        ? await enqueueAccountDiscrepancies(freshAccounts, true, targetPool)
        : true;
      if (conflictsCount > 0 && scanCompleted && isStillCurrent()) {
        onAuthConflictsDetected(accountFilterId);
      }
    },
    [
      currentPathRef,
      handleSelectPool,
      loadClusterData,
      loadFiles,
      enqueueAccountDiscrepancies,
      onAuthConflictsDetected,
    ]
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('auth') === 'success') {
      const rawAccount = params.get('account') || undefined;
      const poolIdParam = Number(params.get('poolId'));
      const parsedConflicts = Number(params.get('conflicts') || '0');
      const conflictsCount =
        Number.isFinite(parsedConflicts) && parsedConflicts > 0 ? parsedConflicts : 0;
      const targetPool =
        Number.isFinite(poolIdParam) && poolIdParam > 0 ? poolIdParam : activePoolIdRef.current;
      stripOAuthSearchParams();
      void presentAuthorizedAccount({
        accountFilterId: rawAccount,
        targetPool,
        conflictsCount,
      });
    }
  }, [presentAuthorizedAccount]);

  useEffect(() => {
    return subscribeAuthCompleted((data) => {
      const rawAccount = typeof data.account === 'string' && data.account ? data.account : undefined;
      const targetPool =
        typeof data.poolId === 'number' && Number.isFinite(data.poolId) && data.poolId > 0
          ? data.poolId
          : activePoolIdRef.current;
      const conflictsCount =
        typeof data.conflicts === 'number' && Number.isFinite(data.conflicts) && data.conflicts > 0
          ? data.conflicts
          : 0;
      void presentAuthorizedAccount({
        accountFilterId: rawAccount,
        targetPool,
        conflictsCount,
      });
    });
  }, [presentAuthorizedAccount]);

  const lastFocusRefreshRef = useRef<number>(0);
  useEffect(() => {
    function handleFocusOrVisible() {
      if (document.visibilityState !== 'visible') return;
      if (isSyncingRef.current || pendingOpsCountRef.current > 0) return;
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 10_000) return;
      lastFocusRefreshRef.current = now;
      void loadClusterData();
    }
    window.addEventListener('focus', handleFocusOrVisible);
    document.addEventListener('visibilitychange', handleFocusOrVisible);
    return () => {
      window.removeEventListener('focus', handleFocusOrVisible);
      document.removeEventListener('visibilitychange', handleFocusOrVisible);
    };
  }, [isSyncingRef, pendingOpsCountRef, loadClusterData]);

  return {
    pools,
    setPools,
    poolsRef,
    activePoolId,
    setActivePoolId,
    activePoolIdRef,
    activePool,
    isSharePoolActive,
    isPoolSharePool,
    storage,
    setStorage,
    storageRef,
    discovered,
    setDiscovered,
    discoveredRef,
    files,
    setFiles,
    filesRef,
    folders,
    setFolders,
    foldersRef,
    trashedFiles,
    setTrashedFiles,
    trashedFilesRef,
    loadedFilesPoolId,
    setLoadedFilesPoolId,
    loadedTrashPoolId,
    setLoadedTrashPoolId,
    shareLinksByBatch,
    setShareLinksByBatch,
    shareLinksPoolId,
    setShareLinksPoolId,
    pendingDiscrepancies,
    setPendingDiscrepancies,
    trashStaleRef,
    failedFilesLoadPoolRef,
    skipNextPoolEffectRef,
    markTrashStale,
    invalidateAccountPool,
    checkAccountDiscrepancies,
    loadClusterData,
    loadFiles,
    loadTrashFiles,
    clearWorkspaceState,
    handleSelectPool,
    presentAuthorizedAccount,
  };
}
