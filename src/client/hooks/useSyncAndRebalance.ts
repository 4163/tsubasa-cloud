import { useCallback, useMemo, useRef, useState } from 'react';
import { client } from '../api.js';
import type {
  AccountItem,
  AccountMoveJob,
  AccountMoveJobItem,
  AccountMoveOrigin,
  AccountMoveProgressEvent,
  ActiveFileMoveEntry,
  ClientFileRecord,
  ClientFolder,
  DiscoveredAccount,
  StorageOverview,
} from '../types.js';
import { collectFileIdsUnderFolders } from '../utils/folderAccounts.js';
import { maskEmail } from '../utils/format.js';
import { invalidateShareInspectCache } from '../utils/queryCache.js';
import { countDistinctParentFolders } from '../utils/virtualPath.js';
import { extractErrorMessage, readResponseError } from '../utils/workspaceHelpers.js';

function createMoveJobId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `move-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function reuseIfSameSet(prev: Set<string>, next: Set<string>): Set<string> {
  if (prev.size !== next.size) return next;
  for (const value of next) {
    if (!prev.has(value)) return next;
  }
  return prev;
}

function markRemainingMoveItemsFailed(
  job: AccountMoveJob,
  errorMessage: string
): AccountMoveJob {
  if (job.status !== 'running') return job;
  const items = job.items.map((item) =>
    item.status === 'pending' || item.status === 'moving'
      ? { ...item, status: 'failed' as const, error: errorMessage }
      : item
  );
  const failedFiles = items.filter((item) => item.status === 'failed').length;
  return {
    ...job,
    items,
    failedFiles,
    status: job.completedFiles > 0 ? 'partial' : 'error',
    activePath: null,
  };
}

function parseMoveProgressLine(rawLine: string): AccountMoveProgressEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed as AccountMoveProgressEvent;
  } catch {
    return null;
  }
}

async function readNdjsonEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: AccountMoveProgressEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const event = parseMoveProgressLine(line);
        if (event) onEvent(event);
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    const trailing = parseMoveProgressLine(buffer);
    if (trailing) onEvent(trailing);
  } finally {
    reader.releaseLock();
  }
}

function applyMoveProgressEvent(
  job: AccountMoveJob,
  event: AccountMoveProgressEvent
): AccountMoveJob {
  switch (event.type) {
    case 'start':
      return {
        ...job,
        totalFiles: event.totalFiles,
        totalBytes: event.totalBytes,
      };
    case 'file_start': {
      let changed = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId || item.status === 'moving') return item;
        changed = true;
        return { ...item, status: 'moving' as const, error: undefined };
      });
      return {
        ...job,
        items: changed ? items : job.items,
        activePath: event.virtualPath,
      };
    }
    case 'file_done': {
      let newlyCompleted = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId) return item;
        if (item.status !== 'done') newlyCompleted = true;
        return { ...item, status: 'done' as const, error: undefined };
      });
      return {
        ...job,
        items,
        completedFiles: newlyCompleted ? job.completedFiles + 1 : job.completedFiles,
        movedBytes: newlyCompleted ? job.movedBytes + event.bytesMoved : job.movedBytes,
      };
    }
    case 'file_error': {
      let newlyFailed = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId) return item;
        if (item.status !== 'failed') newlyFailed = true;
        return { ...item, status: 'failed' as const, error: event.error };
      });
      return {
        ...job,
        items,
        failedFiles: newlyFailed ? job.failedFiles + 1 : job.failedFiles,
      };
    }
    case 'complete': {
      const nextStatus: AccountMoveJob['status'] =
        event.failedCount === 0
          ? 'done'
          : event.movedCount > 0
            ? 'partial'
            : 'error';
      return {
        ...job,
        status: nextStatus,
        completedFiles: event.movedCount,
        failedFiles: event.failedCount,
        movedBytes: event.movedBytes,
        activePath: null,
      };
    }
  }
}

export interface UseSyncAndRebalanceOptions {
  activePoolId: number;
  activePoolIdRef: React.MutableRefObject<number>;
  isSharePoolActive: boolean;
  isPoolSharePool: (poolId: number) => boolean;
  storage: StorageOverview | null;
  discovered: DiscoveredAccount[];
  discoveredRef: React.RefObject<DiscoveredAccount[]>;
  files: ClientFileRecord[];
  pendingDiscrepancies: Record<string, boolean>;
  currentNavRef: React.MutableRefObject<'files' | 'trash'>;
  currentPathRef: React.RefObject<string>;
  externalChangesAccountId: string | undefined;
  openMoveJobIdRef?: React.RefObject<string | null>;
  setWorkspaceError: React.Dispatch<React.SetStateAction<string | null>>;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
  runPendingOp: <T>(fn: () => Promise<T>) => Promise<T>;
  markTrashStale: (poolId?: number) => void;
  checkAccountDiscrepancies: (
    accountList: DiscoveredAccount[],
    force?: boolean,
    targetPoolId?: number
  ) => Promise<void>;
  loadClusterData: (targetPoolId?: number) => Promise<DiscoveredAccount[] | undefined>;
  loadFiles: (path: string, targetPoolId?: number) => Promise<void>;
}

export function useSyncAndRebalance({
  activePoolId,
  activePoolIdRef,
  isSharePoolActive,
  isPoolSharePool,
  storage,
  discovered,
  discoveredRef,
  files,
  pendingDiscrepancies,
  currentNavRef,
  currentPathRef,
  externalChangesAccountId,
  openMoveJobIdRef,
  setWorkspaceError,
  surfaceWorkspaceError,
  runPendingOp,
  markTrashStale,
  checkAccountDiscrepancies,
  loadClusterData,
  loadFiles,
}: UseSyncAndRebalanceOptions) {
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const isSyncingRef = useRef(isSyncing);
  isSyncingRef.current = isSyncing;
  const [syncingAccountIds, setSyncingAccountIds] = useState<Set<string>>(() => new Set());
  const syncingAccountIdsRef = useRef(syncingAccountIds);
  syncingAccountIdsRef.current = syncingAccountIds;
  const [accountMoveJobs, setAccountMoveJobs] = useState<AccountMoveJob[]>([]);
  const accountMoveJobsRef = useRef(accountMoveJobs);
  accountMoveJobsRef.current = accountMoveJobs;
  const retryingJobIdsRef = useRef<Set<string>>(new Set());
  const prevTransferringFilesRef = useRef<Set<string>>(new Set());
  const prevTransferringFoldersRef = useRef<Set<string>>(new Set());
  const prevBusyAccountsRef = useRef<Set<string>>(new Set());
  const filesRef = useRef(files);
  filesRef.current = files;

  const {
    activeMoveByFileId,
    activeMoveByFolderId,
    transferringFileIds,
    transferringFolderIds,
    busyTransferAccountIds,
  } = useMemo(() => {
    const fileMap = new Map<string, ActiveFileMoveEntry>();
    const folderMap = new Map<string, AccountMoveJob>();
    const runningFiles = new Set<string>();
    const runningFolders = new Set<string>();
    const busyAccounts = new Set<string>();

    for (const job of accountMoveJobs) {
      if (job.status === 'running') {
        if (job.sourceAccountId) busyAccounts.add(job.sourceAccountId);
        if (job.targetAccountId) busyAccounts.add(job.targetAccountId);
        for (const item of job.items) {
          runningFiles.add(item.fileId);
          if (item.status !== 'done') {
            fileMap.set(item.fileId, { job, item });
          }
        }
        for (const folderId of job.rootFolderIds) {
          runningFolders.add(folderId);
          folderMap.set(folderId, job);
        }
      } else if (job.status === 'partial' || job.status === 'error') {
        for (const item of job.items) {
          if (item.status === 'failed' && !fileMap.has(item.fileId)) {
            fileMap.set(item.fileId, { job, item });
          }
        }
        for (const folderId of job.rootFolderIds) {
          if (!folderMap.has(folderId)) {
            folderMap.set(folderId, job);
          }
        }
      }
    }

    const stableFiles = reuseIfSameSet(prevTransferringFilesRef.current, runningFiles);
    const stableFolders = reuseIfSameSet(prevTransferringFoldersRef.current, runningFolders);
    const stableBusyAccounts = reuseIfSameSet(prevBusyAccountsRef.current, busyAccounts);
    prevTransferringFilesRef.current = stableFiles;
    prevTransferringFoldersRef.current = stableFolders;
    prevBusyAccountsRef.current = stableBusyAccounts;

    return {
      activeMoveByFileId: fileMap,
      activeMoveByFolderId: folderMap,
      transferringFileIds: stableFiles,
      transferringFolderIds: stableFolders,
      busyTransferAccountIds: stableBusyAccounts,
    };
  }, [accountMoveJobs]);

  const transferringFileIdsRef = useRef(transferringFileIds);
  transferringFileIdsRef.current = transferringFileIds;
  const busyTransferAccountIdsRef = useRef(busyTransferAccountIds);
  busyTransferAccountIdsRef.current = busyTransferAccountIds;

  const handleSyncAll = useCallback(async () => {
    const reqPoolId = activePoolIdRef.current;
    if (isPoolSharePool(reqPoolId)) return;
    setWorkspaceError(null);
    setIsSyncing(true);
    try {
      const res = await client.api.sync.all.$post({
        query: { poolId: String(reqPoolId) },
      });
      if (activePoolIdRef.current !== reqPoolId) return;
      if (res.ok) {
        invalidateShareInspectCache();
        await res.json();
        if (activePoolIdRef.current !== reqPoolId) return;
        if (currentNavRef.current !== 'trash') {
          markTrashStale(reqPoolId);
        }
        const [freshAccounts] = await Promise.all([
          loadClusterData(reqPoolId),
          loadFiles(currentPathRef.current, reqPoolId),
        ]);
        if (activePoolIdRef.current !== reqPoolId) return;
        await checkAccountDiscrepancies(freshAccounts ?? discoveredRef.current, true, reqPoolId);
      } else {
        const msg = await readResponseError(res, 'Failed to sync pool');
        surfaceWorkspaceError('handleSyncAll', msg, 'Failed to sync pool');
      }
    } catch (err) {
      if (activePoolIdRef.current !== reqPoolId) return;
      surfaceWorkspaceError('handleSyncAll', err, 'Failed to sync pool');
    } finally {
      setIsSyncing(false);
    }
  }, [
    activePoolIdRef,
    currentNavRef,
    currentPathRef,
    discoveredRef,
    setWorkspaceError,
    isPoolSharePool,
    markTrashStale,
    loadClusterData,
    loadFiles,
    checkAccountDiscrepancies,
    surfaceWorkspaceError,
  ]);

  const handleSyncAccount = useCallback(
    async (accountId: string) => {
      const reqPoolId = activePoolIdRef.current;
      if (isPoolSharePool(reqPoolId)) return;
      if (isSyncingRef.current || syncingAccountIdsRef.current.has(accountId)) return;

      setWorkspaceError(null);
      setSyncingAccountIds((prev) => {
        const next = new Set(prev);
        next.add(accountId);
        syncingAccountIdsRef.current = next;
        return next;
      });

      try {
        const hydrateRes = await client.api.accounts.hydrate[':id'].$post({
          param: { id: accountId },
        });
        if (activePoolIdRef.current !== reqPoolId) return;
        if (!hydrateRes.ok) {
          const msg = await readResponseError(hydrateRes, 'Failed to fetch Drive changes');
          surfaceWorkspaceError('handleSyncAccount', msg, 'Failed to fetch Drive changes');
          return;
        }

        const res = await client.api.sync[':id'].$post({
          param: { id: accountId },
        });
        if (activePoolIdRef.current !== reqPoolId) return;
        if (res.ok) {
          invalidateShareInspectCache();
          await res.json();
          if (activePoolIdRef.current !== reqPoolId) return;
          if (currentNavRef.current !== 'trash') {
            markTrashStale(reqPoolId);
          }
          const [freshAccounts] = await Promise.all([
            loadClusterData(reqPoolId),
            loadFiles(currentPathRef.current, reqPoolId),
          ]);
          if (activePoolIdRef.current !== reqPoolId) return;
          await checkAccountDiscrepancies(
            (freshAccounts ?? discoveredRef.current).filter((a) => a.accountId === accountId),
            true,
            reqPoolId
          );
        } else {
          const msg = await readResponseError(res, 'Failed to fetch Drive changes');
          surfaceWorkspaceError('handleSyncAccount', msg, 'Failed to fetch Drive changes');
        }
      } catch (err) {
        if (activePoolIdRef.current !== reqPoolId) return;
        surfaceWorkspaceError('handleSyncAccount', err, 'Failed to fetch Drive changes');
      } finally {
        setSyncingAccountIds((prev) => {
          if (!prev.has(accountId)) return prev;
          const next = new Set(prev);
          next.delete(accountId);
          syncingAccountIdsRef.current = next;
          return next;
        });
      }
    },
    [
      activePoolIdRef,
      currentNavRef,
      currentPathRef,
      discoveredRef,
      setWorkspaceError,
      isPoolSharePool,
      markTrashStale,
      loadClusterData,
      loadFiles,
      checkAccountDiscrepancies,
      surfaceWorkspaceError,
    ]
  );

  // Count active files per account to show the filter toggle only on accounts with files in the pool
  const accountFileCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const f of files) {
      if (!f.isTrashed) {
        map.set(f.accountId, (map.get(f.accountId) ?? 0) + 1);
      }
    }
    return map;
  }, [files]);

  const accountItems: AccountItem[] = useMemo(() => {
    const items = discovered.map((d) => {
      const summary = storage?.accounts.find((a) => a.id === d.accountId);
      const quotaUsed = summary?.quotaUsedBytes ?? 0;
      const usableLimit = summary?.usableLimitBytes ?? (d.authorized ? 15356127360 : 0);
      const isBreached = quotaUsed > usableLimit;
      const tsubasaUsed = summary?.tsubasaUsedBytes ?? 0;
      const canRebalance = isBreached && tsubasaUsed > 0;
      const hasDiscrepancy = Boolean(pendingDiscrepancies[d.accountId]);
      const hasPendingChanges = canRebalance || hasDiscrepancy;

      return {
        id: d.accountId,
        email: summary?.email || d.accountId,
        displayName: summary?.displayName || d.accountId,
        avatarUrl: summary?.avatarUrl,
        quotaLimitBytes: summary?.quotaLimitBytes ?? (d.authorized ? 16106127360 : 0),
        quotaUsedBytes: quotaUsed,
        usableLimitBytes: usableLimit,
        headroomBytes: summary?.headroomBytes ?? (d.authorized ? 15356127360 : 0),
        tsubasaUsedBytes: summary?.tsubasaUsedBytes ?? 0,
        syncState: summary?.syncState || 'idle',
        isDisabled: summary?.isDisabled ?? d.isDisabled ?? false,
        authorized: d.authorized,
        transferStats: summary?.transferStats,
        hasPendingChanges,
        hasDiscrepancy,
        mtimeMs: d.mtimeMs,
        poolId: summary?.poolId ?? d.poolId ?? activePoolId,
        canSwitchPool: summary?.canSwitchPool ?? d.canSwitchPool ?? ((summary?.tsubasaUsedBytes ?? 0) === 0),
        fileCount: accountFileCountMap.get(d.accountId) ?? 0,
      };
    });

    return items.sort((a, b) => {
      if (!a.authorized && b.authorized) return -1;
      if (a.authorized && !b.authorized) return 1;

      if (!a.authorized && !b.authorized) {
        const mtimeA = a.mtimeMs ?? 0;
        const mtimeB = b.mtimeMs ?? 0;
        if (mtimeA !== mtimeB) {
          return mtimeB - mtimeA;
        }
        return a.id.localeCompare(b.id, undefined, { sensitivity: 'base' });
      }

      // Pin active accounts with changes, and disabled accounts with external discrepancies.
      // Disabled accounts with only auto-rebalance breaches stay in normal sort order.
      const aIsPinned = Boolean(a.hasPendingChanges) && (!a.isDisabled || Boolean(a.hasDiscrepancy));
      const bIsPinned = Boolean(b.hasPendingChanges) && (!b.isDisabled || Boolean(b.hasDiscrepancy));
      if (aIsPinned && !bIsPinned) return -1;
      if (!aIsPinned && bIsPinned) return 1;

      const emailA = (a.email || a.id).toLowerCase();
      const emailB = (b.email || b.id).toLowerCase();
      return emailA.localeCompare(emailB, undefined, { numeric: true, sensitivity: 'base' });
    });
  }, [discovered, storage, pendingDiscrepancies, activePoolId, accountFileCountMap]);

  const accountItemsRef = useRef(accountItems);
  accountItemsRef.current = accountItems;

  const externalChangesAccounts = useMemo(() => {
    return accountItems
      .filter(
        (a) =>
          a.hasPendingChanges ||
          (externalChangesAccountId && a.id === externalChangesAccountId)
      )
      .map((a) => ({
        id: a.id,
        displayName: a.displayName,
        email: a.email,
        quotaUsedBytes: a.quotaUsedBytes,
        usableLimitBytes: a.usableLimitBytes,
        tsubasaUsedBytes: a.tsubasaUsedBytes,
      }));
  }, [accountItems, externalChangesAccountId]);

  const startAccountMoveJob = useCallback(
    async (options: {
      fileIds: string[];
      targetAccountId: string;
      origin: AccountMoveOrigin;
      poolId?: number;
      rootFolderIds?: string[];
      folderCount?: number;
      fallbackSourceAccountId?: string;
      fallbackSourceAccountName?: string;
      fallbackTargetAccountName?: string;
      fallbackTargetAccountEmail?: string;
      fallbackItems?: AccountMoveJobItem[];
    }): Promise<string> => {
      const poolId = options.poolId ?? activePoolIdRef.current;
      if (isPoolSharePool(poolId)) {
        throw new Error('Moving Share Pool files between accounts is disabled');
      }

      const uniqueFileIds = Array.from(new Set(options.fileIds.filter((id) => id.trim().length > 0)));
      if (uniqueFileIds.length === 0) {
        throw new Error('No files selected to move');
      }
      if (uniqueFileIds.some((id) => transferringFileIdsRef.current.has(id))) {
        throw new Error('One or more selected files are already being moved');
      }

      setWorkspaceError(null);

      const fileById = new Map<string, ClientFileRecord>();
      for (const f of filesRef.current) {
        if (!f.isTrashed) fileById.set(f.id, f);
      }
      const fallbackById = new Map<string, AccountMoveJobItem>();
      for (const item of options.fallbackItems ?? []) {
        fallbackById.set(item.fileId, item);
      }

      const frozenItems: AccountMoveJobItem[] = [];
      let sourceAccountId = options.fallbackSourceAccountId ?? '';
      let totalBytes = 0;

      for (const id of uniqueFileIds) {
        const live = fileById.get(id);
        if (live) {
          if (!sourceAccountId) sourceAccountId = live.accountId;
          const sizeBytes = live.sizeBytes || 0;
          totalBytes += sizeBytes;
          frozenItems.push({
            fileId: live.id,
            name: live.name,
            virtualPath: live.virtualPath,
            sizeBytes,
            status: 'pending',
          });
          continue;
        }
        const fallback = fallbackById.get(id);
        if (fallback) {
          totalBytes += fallback.sizeBytes || 0;
          frozenItems.push({
            ...fallback,
            status: 'pending',
            error: undefined,
          });
        }
      }

      if (
        (sourceAccountId && busyTransferAccountIdsRef.current.has(sourceAccountId)) ||
        busyTransferAccountIdsRef.current.has(options.targetAccountId)
      ) {
        throw new Error('An account move is already in progress for one of these accounts');
      }

      let res: Response;
      try {
        res = await client.api.sync.rebalance.batch.stream.$post({
          json: { fileIds: uniqueFileIds, targetAccountId: options.targetAccountId },
        });
      } catch (err) {
        throw new Error(extractErrorMessage(err, 'Failed to start file move'));
      }

      if (!res.ok) {
        const msg = await readResponseError(res, 'Failed to move files');
        throw Object.assign(new Error(msg), { handled: true });
      }

      const jobId = createMoveJobId();
      const folderCount =
        options.folderCount ?? countDistinctParentFolders(frozenItems.map((item) => item.virtualPath));
      const sourceAcc = accountItemsRef.current.find((a) => a.id === sourceAccountId);
      const targetAcc = accountItemsRef.current.find((a) => a.id === options.targetAccountId);
      const sourceAccountName =
        sourceAcc?.displayName?.trim() ||
        options.fallbackSourceAccountName?.trim() ||
        maskEmail(sourceAccountId);
      const targetAccountName =
        targetAcc?.displayName?.trim() ||
        options.fallbackTargetAccountName?.trim() ||
        maskEmail(options.targetAccountId);
      const targetAccountEmail = targetAcc?.email || options.fallbackTargetAccountEmail;
      const initialJob: AccountMoveJob = {
        jobId,
        poolId,
        sourceAccountId,
        sourceAccountName,
        targetAccountId: options.targetAccountId,
        targetAccountName,
        targetAccountEmail,
        origin: options.origin,
        rootFolderIds: options.rootFolderIds ?? [],
        folderCount,
        items: frozenItems,
        status: 'running',
        totalFiles: frozenItems.length || uniqueFileIds.length,
        completedFiles: 0,
        failedFiles: 0,
        totalBytes,
        movedBytes: 0,
        activePath: null,
      };

      const nextRunning = new Set(transferringFileIdsRef.current);
      for (const id of uniqueFileIds) nextRunning.add(id);
      transferringFileIdsRef.current = nextRunning;
      const nextBusyAccounts = new Set(busyTransferAccountIdsRef.current);
      if (sourceAccountId) nextBusyAccounts.add(sourceAccountId);
      nextBusyAccounts.add(options.targetAccountId);
      busyTransferAccountIdsRef.current = nextBusyAccounts;

      setAccountMoveJobs((prev) => [...prev, initialJob]);

      const updateJob = (updater: (job: AccountMoveJob) => AccountMoveJob) => {
        setAccountMoveJobs((prev) =>
          prev.map((j) => (j.jobId === jobId ? updater(j) : j))
        );
      };

      void runPendingOp(async () => {
        let receivedComplete = false;
        let completedCleanly = false;

        try {
          if (!res.body) {
            throw new Error('Move progress stream body is unavailable');
          }
          await readNdjsonEvents(res.body, (event) => {
            if (event.type === 'complete') {
              receivedComplete = true;
              completedCleanly = event.failedCount === 0;
            }
            updateJob((job) => applyMoveProgressEvent(job, event));
          });

          if (!receivedComplete) {
            completedCleanly = false;
            updateJob((job) =>
              markRemainingMoveItemsFailed(job, 'Connection closed before move completed')
            );
          }
        } catch (err) {
          const msg = extractErrorMessage(err, 'Move stream interrupted');
          completedCleanly = false;
          updateJob((job) => markRemainingMoveItemsFailed(job, msg));
        } finally {
          invalidateShareInspectCache();
          const refreshPath =
            activePoolIdRef.current === poolId ? currentPathRef.current : '/';
          await Promise.all([loadFiles(refreshPath, poolId), loadClusterData(poolId)]);
          if (completedCleanly && openMoveJobIdRef?.current !== jobId) {
            setAccountMoveJobs((prev) => prev.filter((j) => j.jobId !== jobId));
          }
        }
      });

      return jobId;
    },
    [
      isPoolSharePool,
      activePoolIdRef,
      currentPathRef,
      openMoveJobIdRef,
      setWorkspaceError,
      runPendingOp,
      loadFiles,
      loadClusterData,
    ]
  );

  const handleTransferFile = useCallback(
    async (fileId: string, targetAccountId: string) => {
      if (isSharePoolActive) return;
      if (transferringFileIdsRef.current.has(fileId)) return;
      const poolId = activePoolIdRef.current;
      try {
        await startAccountMoveJob({
          fileIds: [fileId],
          targetAccountId,
          origin: 'row-file',
          folderCount: 0,
        });
      } catch (err) {
        if (activePoolIdRef.current === poolId) {
          surfaceWorkspaceError('handleTransferFile', err, 'Failed to transfer file');
        }
      }
    },
    [isSharePoolActive, activePoolIdRef, startAccountMoveJob, surfaceWorkspaceError]
  );

  const handleTransferBatch = useCallback(
    async (
      fileIds: string[],
      targetAccountId: string,
      meta?: { rootFolderIds?: string[]; folderCount?: number }
    ): Promise<string> => {
      return startAccountMoveJob({
        fileIds,
        targetAccountId,
        origin: 'modal',
        rootFolderIds: meta?.rootFolderIds,
        folderCount: meta?.folderCount,
      });
    },
    [startAccountMoveJob]
  );

  const handleTransferFolder = useCallback(
    async (folder: ClientFolder, targetAccountId: string) => {
      if (isSharePoolActive) return;
      const fileIds = collectFileIdsUnderFolders([folder], filesRef.current).get(folder.id) ?? [];
      if (fileIds.length === 0) return;
      if (fileIds.some((id) => transferringFileIdsRef.current.has(id))) return;

      const poolId = activePoolIdRef.current;
      try {
        await startAccountMoveJob({
          fileIds,
          targetAccountId,
          origin: 'row-folder',
          rootFolderIds: [folder.id],
        });
      } catch (err) {
        if (activePoolIdRef.current === poolId) {
          surfaceWorkspaceError('handleTransferFolder', err, 'Failed to move folder');
        }
      }
    },
    [isSharePoolActive, activePoolIdRef, startAccountMoveJob, surfaceWorkspaceError]
  );

  const handleDismissMoveJob = useCallback((jobId: string) => {
    setAccountMoveJobs((prev) => prev.filter((j) => j.jobId !== jobId || j.status === 'running'));
  }, []);

  const handleRetryFailedMoveJob = useCallback(
    async (jobId: string): Promise<string | null> => {
      if (retryingJobIdsRef.current.has(jobId)) return null;
      const existing = accountMoveJobsRef.current.find((j) => j.jobId === jobId);
      if (!existing || existing.status === 'running') return null;

      const failedItems = existing.items.filter((item) => item.status === 'failed');
      if (failedItems.length === 0) return null;

      retryingJobIdsRef.current.add(jobId);
      const activePoolAtStart = activePoolIdRef.current;
      try {
        const nextJobId = await startAccountMoveJob({
          fileIds: failedItems.map((item) => item.fileId),
          targetAccountId: existing.targetAccountId,
          origin: existing.origin,
          poolId: existing.poolId,
          rootFolderIds: existing.rootFolderIds,
          fallbackSourceAccountId: existing.sourceAccountId,
          fallbackSourceAccountName: existing.sourceAccountName,
          fallbackTargetAccountName: existing.targetAccountName,
          fallbackTargetAccountEmail: existing.targetAccountEmail,
          fallbackItems: failedItems,
        });
        setAccountMoveJobs((prev) => prev.filter((j) => j.jobId !== jobId));
        return nextJobId;
      } catch (err) {
        if (activePoolIdRef.current === activePoolAtStart) {
          surfaceWorkspaceError('handleRetryFailedMoveJob', err, 'Failed to retry file move');
        }
        return null;
      } finally {
        retryingJobIdsRef.current.delete(jobId);
      }
    },
    [activePoolIdRef, startAccountMoveJob, surfaceWorkspaceError]
  );

  return {
    isSyncing,
    isSyncingRef,
    syncingAccountIds,
    transferringFileIds,
    transferringFolderIds,
    busyTransferAccountIds,
    accountMoveJobs,
    activeMoveByFileId,
    activeMoveByFolderId,
    handleSyncAll,
    handleSyncAccount,
    accountItems,
    accountItemsRef,
    externalChangesAccounts,
    handleTransferFile,
    handleTransferBatch,
    handleTransferFolder,
    handleDismissMoveJob,
    handleRetryFailedMoveJob,
  };
}
