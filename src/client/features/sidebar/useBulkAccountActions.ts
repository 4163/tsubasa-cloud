import { useCallback, useEffect, useRef, useState } from 'react';
import { client } from '../../api.js';
import type { useAccountOperationJobs } from '../../hooks/useAccountOperationJobs.js';
import type { AccountItem, DiscoveredAccount, PoolSummary } from '../../types.js';
import { sortPools } from '../../utils/format.js';
import { invalidateShareInspectCache, runWithConcurrency } from '../../utils/queryCache.js';
import { extractErrorMessage, readResponseError } from '../../utils/workspaceHelpers.js';
import type { BulkAccountActionOutcome, SidebarBulkActionCallbacks } from './bulkAccountTypes.js';
import { parseAccountRemovalResult, requestAccountEnabled, requestAccountRemoval } from './useAccountLifecycle.js';
import { requestAccountPoolMove } from './usePoolManagement.js';

type OnSettled = (outcome: BulkAccountActionOutcome) => void;
type OperationJobs = ReturnType<typeof useAccountOperationJobs>;

interface Options {
  pools: PoolSummary[];
  activePoolIdRef: React.RefObject<number>;
  busyTransferAccountIds: ReadonlySet<string>;
  jobs: OperationJobs;
  refreshClusterData: (poolId: number) => Promise<DiscoveredAccount[] | undefined>;
  invalidateAccountPool: (poolId: number) => void;
  setSidebarError: (message: string | null) => void;
  refreshAccountData: (poolId: number) => Promise<void>;
  runPendingOp: <T>(fn: () => Promise<T>) => Promise<T>;
}

interface Batch {
  action: 'move' | 'remove';
  poolId: number;
  targetPoolId?: number;
  accounts: AccountItem[];
  hiddenSelectedIds: ReadonlySet<string>;
  onSettled?: OnSettled;
}

interface Row {
  account: AccountItem;
  count?: number;
  bytes?: number;
  blocked?: string;
  state?: 'waiting' | 'working' | 'queued' | 'paused' | 'failed' | 'done';
  error?: string;
  jobId?: string;
}

function rowMessage(action: Batch['action'], row: Partial<Row>) {
  const move = action === 'move';
  if (row.state === 'working') return move ? 'Pool move started' : 'Removal started';
  if (row.state === 'done') return move ? 'Account moved' : 'Account removed';
  if (row.state === 'paused') return `Evacuation paused. ${row.error}`;
  if (row.state === 'failed') return `${move ? 'Pool move' : 'Removal'} failed. ${row.error}`;
  return null;
}

async function planRemoval(id: string, excludeAccountIds: string[], signal: AbortSignal) {
  const res = await client.api.accounts[':id'].evacuate.plan.$post({
    param: { id }, json: { removeAfter: true, excludeAccountIds },
  }, { init: { signal } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Could not plan removal'));
  return res.json();
}

async function removeCredential(id: string, poolId: number, excludeAccountIds: string[], signal: AbortSignal) {
  const discovery = await client.api.accounts.pool.$get({ query: { poolId: String(poolId) } }, { init: { signal } });
  if (!discovery.ok) throw new Error(await readResponseError(discovery, 'Could not check account'));
  const { accounts } = await discovery.json();
  signal.throwIfAborted();
  const account = accounts.find((candidate) => candidate.accountId === id);
  if (account?.poolId !== poolId || account.authorized !== false || account.canSwitchPool !== true) {
    throw new Error('This account changed. Reopen the dialog to review it.');
  }
  const request = { param: { id }, query: { excludeAccountIds, credentialOnlyPoolId: String(poolId) } };
  const res = await client.api.accounts[':id'].$delete(request);
  if (!res.ok) throw new Error(await readResponseError(res, 'Could not remove credential'));
  return parseAccountRemovalResult(await res.json());
}

function previewMove(batch: Batch, busy: ReadonlySet<string>, targetPoolId: number | undefined): Row[] {
  return batch.accounts.map((account) => {
    if (!account.canSwitchPool) return { account, blocked: 'Only empty accounts can move pools' };
    if (busy.has(account.id)) return { account, blocked: 'Busy moving files' };
    if (!targetPoolId) return { account, blocked: 'Create another pool first' };
    if (targetPoolId === (account.poolId ?? batch.poolId)) return { account, blocked: 'Already in this pool' };
    return { account };
  });
}

async function previewRemoval(accounts: AccountItem[], busy: ReadonlySet<string>, signal: AbortSignal): Promise<Row[]> {
  const rows: Row[] = accounts.map((account) => {
    if (busy.has(account.id)) return { account, blocked: 'Busy moving files' };
    if (!account.authorized && account.canSwitchPool === false) {
      return { account, blocked: 'Authorize this account to check its files' };
    }
    if (!account.authorized) return { account, count: 0 };
    return { account };
  });
  const eligible = rows.filter((row) => row.account.authorized && !row.blocked);
  const ids = accounts.map((account) => account.id);
  await runWithConcurrency(eligible, 4, async (row) => {
    if (signal.aborted) return;
    try {
      const plan = await planRemoval(row.account.id, ids, signal);
      if (signal.aborted) return;
      row.count = plan.totalItems;
      row.bytes = plan.totalBytes;
      if (!plan.canProceed) row.blocked = plan.blockedReason || 'Cannot evacuate files';
    } catch (error) {
      if (signal.aborted) return;
      row.blocked = extractErrorMessage(error, 'Could not plan removal');
    }
  });
  return rows;
}

function snapshot(accounts: AccountItem[]) {
  return accounts.map((account) => ({ ...account }));
}

export function useBulkAccountActions({
  pools, activePoolIdRef, busyTransferAccountIds, jobs, refreshClusterData, invalidateAccountPool,
  refreshAccountData, setSidebarError, runPendingOp,
}: Options) {
  const [batch, setBatch] = useState<Batch | null>(null);
  const [operationRows, setRows] = useState<Row[]>([]);
  const [hidden, setHidden] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [started, setStarted] = useState(false);
  const destinations = sortPools(pools.filter((pool) => pool.id !== activePoolIdRef.current));
  const targetPoolId = destinations.find((pool) => pool.id === batch?.targetPoolId)?.id;
  const rows = batch?.action === 'move' && !started
    ? previewMove(batch, busyTransferAccountIds, targetPoolId) : operationRows;
  const lifecycle = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const stop = useRef(false);
  const busy = useRef(busyTransferAccountIds);
  busy.current = busyTransferAccountIds;

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (batch?.action !== 'remove' || started) return;
    const controller = new AbortController();
    setRows([]);
    void previewRemoval(batch.accounts, busyTransferAccountIds, controller.signal).then((result) => {
      if (!controller.signal.aborted) setRows(result);
    });
    return () => controller.abort();
  }, [batch, started, busyTransferAccountIds]);

  const close = useCallback(() => {
    setHidden(true);
    if (!locked.current) setBatch(null);
  }, []);

  function open(action: Batch['action'], accounts: AccountItem[], hiddenIds: ReadonlySet<string>, onSettled?: OnSettled) {
    if (locked.current) return;
    setHidden(false);
    setRows([]);
    setStarted(false);
    setBatch({
      action, poolId: activePoolIdRef.current, accounts: snapshot(accounts),
      hiddenSelectedIds: new Set(hiddenIds), onSettled,
      targetPoolId: action === 'move' ? destinations[0]?.id : undefined,
    });
  }

  async function execute(operation: (signal: AbortSignal) => Promise<void>) {
    const signal = lifecycle.current?.signal;
    if (locked.current || !signal || signal.aborted) return;
    locked.current = true;
    stop.current = false;
    setRunning(true);
    setStopping(false);
    try {
      await runPendingOp(() => operation(signal));
    } finally {
      locked.current = false;
      if (!signal.aborted) setRunning(false);
    }
  }

  function toggle(accounts: AccountItem[], enabled: boolean, onSettled?: OnSettled) {
    const poolId = activePoolIdRef.current;
    const submitted = snapshot(accounts);
    void execute(async (signal) => {
      const succeededIds: string[] = [];
      const failedIds: string[] = [];
      const errors: string[] = [];
      setSidebarError(null);
      for (const account of submitted) {
        if (stop.current) break;
        const { id } = account;
        if (!account.authorized || busy.current.has(id) || Boolean(account.isDisabled) !== enabled) continue;
        try {
          await requestAccountEnabled(id, enabled);
          if (signal.aborted) return;
          succeededIds.push(id);
        } catch (error) {
          if (signal.aborted) return;
          failedIds.push(id);
          errors.push(`${account.email || id}: ${extractErrorMessage(error, 'Update failed')}`);
        }
      }
      invalidateShareInspectCache();
      await refreshClusterData(poolId);
      if (signal.aborted || activePoolIdRef.current !== poolId) return;
      if (errors.length) setSidebarError(errors.join(' · '));
      onSettled?.({ succeededIds, failedIds, keepSelection: true });
    });
  }

  async function remove(
    row: Row, poolId: number, remaining: string[], update: (patch: Partial<Row>) => void, signal: AbortSignal
  ) {
    const { id } = row.account;
    let job;
    if (row.state === 'paused' && row.jobId) {
      job = await jobs.resumeEvacuation(id, row.jobId, () => update({ state: 'queued' }));
    } else {
      if (row.account.authorized) {
        const plan = await planRemoval(id, remaining, signal);
        if (signal.aborted) return;
        if (!plan.canProceed) throw new Error(plan.blockedReason || 'Cannot evacuate files');
        if (plan.poolId !== poolId) throw new Error('This account has changed pools.');
        if (plan.totalItems && !row.count) throw new Error('New files found. Reopen the dialog to review them.');
      }
      const jobId = row.account.authorized
        ? await requestAccountRemoval(id, remaining)
        : await removeCredential(id, poolId, remaining, signal);
      if (signal.aborted || !jobId) return;
      update({ state: 'queued', jobId });
      job = await jobs.trackEvacuation(id, jobId, true);
    }
    if (signal.aborted) return;
    if (job.status === 'paused') {
      update({ state: 'paused', error: job.pauseReason || 'Evacuation paused' });
      return;
    }
    if (job.status !== 'completed') throw new Error(job.lastError || `Evacuation ${job.status}`);
  }

  function submit(retryFailed = false, resumeJobId?: string) {
    if (!batch || !rows.length) return;
    const { poolId, action, onSettled } = batch;
    if (action === 'move' && !targetPoolId) return;
    void execute(async (signal) => {
      setSidebarError(null);
      setStarted(true);
      const next = rows.map((row): Row => row.state || row.blocked ? row : { ...row, state: 'waiting' });
      const remaining = new Set(next.filter((row) => row.state !== 'done').map((row) => row.account.id));
      const succeededIds: string[] = [];
      let failure: string | undefined;
      for (const [index, row] of rows.entries()) {
        if (stop.current) break;
        if (row.blocked || row.state === 'done') continue;
        if (resumeJobId && row.jobId !== resumeJobId) continue;
        const needsRetry = row.state === 'failed' || row.state === 'paused';
        if (needsRetry !== retryFailed) continue;
        const id = row.account.id;
        const update = (patch: Partial<Row>) => {
          if (signal.aborted) return;
          const previous = next[index].state;
          next[index] = { ...next[index], ...patch };
          setRows([...next]);
          if (previous === patch.state) return;
          const message = rowMessage(action, patch);
          if (message) jobs.announce(id, message, row.account.email);
        };
        update({ state: 'working', error: undefined });
        try {
          if (row.state !== 'paused' && busy.current.has(id)) throw new Error('Busy moving files');
          if (targetPoolId) {
            const res = await requestAccountPoolMove(id, targetPoolId);
            if (signal.aborted) return;
            if (!res.ok) throw new Error(await readResponseError(res, 'Could not move account'));
          } else {
            await remove(row, poolId, [...remaining], update, signal);
            if (signal.aborted) return;
            if (next[index].state === 'paused') {
              failure = next[index].error;
              break;
            }
          }
          update({ state: 'done' });
          remaining.delete(id);
          succeededIds.push(id);
        } catch (error) {
          if (signal.aborted) return;
          failure = extractErrorMessage(error, 'Account update failed');
          const resumeFailed = row.state === 'paused' && next[index].state === 'working';
          update({ state: resumeFailed ? 'paused' : 'failed', error: failure });
          break;
        }
      }
      if (targetPoolId && succeededIds.length) invalidateAccountPool(targetPoolId);
      await refreshAccountData(poolId);
      if (signal.aborted) return;
      if (activePoolIdRef.current === poolId) {
        if (failure) setSidebarError(failure);
        onSettled?.({ succeededIds, failedIds: [...remaining], keepSelection: false });
      }
      if (!remaining.size) setBatch(null);
    });
  }

  async function resume(jobId: string, accountId: string) {
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted || jobs.resumingJobIds.has(jobId)) return;
    const poolId = activePoolIdRef.current;
    setSidebarError(null);
    if (batch?.poolId === poolId && !locked.current &&
        rows.some((row) => row.state === 'paused' && row.jobId === jobId)) {
      submit(true, jobId);
      return;
    }
    try {
      const job = await jobs.resumeEvacuation(accountId, jobId);
      if (signal.aborted) return;
      if (job.status !== 'completed') {
        throw new Error(job.pauseReason || job.lastError || `Evacuation ${job.status}`);
      }
    } catch (error) {
      if (!signal.aborted && activePoolIdRef.current === poolId) {
        setSidebarError(extractErrorMessage(error, 'Could not resume evacuation'));
      }
    } finally {
      if (!signal.aborted) await refreshAccountData(poolId);
    }
  }

  const announcements: Pick<SidebarBulkActionCallbacks, 'operationAnnouncement' | 'acknowledgeOperationAnnouncement'> = {
    operationAnnouncement: jobs.operationAnnouncement,
    acknowledgeOperationAnnouncement: jobs.acknowledgeOperationAnnouncement,
  };

  const bulkActions: SidebarBulkActionCallbacks = {
    ...announcements,
    onResumeEvacuationJob: resume,
    resumingJobIds: jobs.resumingJobIds,
    onBulkMovePool: (accounts, ids, settled) => open('move', accounts, ids, settled),
    onBulkRemoveAccounts: (accounts, ids, settled) => open('remove', accounts, ids, settled),
    onBulkEnableAccounts: (accounts, settled) => toggle(accounts, true, settled),
    onBulkDisableAccounts: (accounts, settled) => toggle(accounts, false, settled),
    isBulkActionPending: running,
    evacuationBadgesByAccountId: jobs.badges,
  };

  const dialog = batch && !hidden ? {
    ...batch, targetPoolId, destinations, running, started, stopping, close, submit,
    ...announcements,
    rows: rows.length ? rows : batch.accounts.map((account): Row => ({ account })),
    badges: jobs.badges,
    planning: rows.length === 0,
    runnable: rows.filter((row) => !row.blocked && !row.state).length,
    selectPool(targetPoolId: number) {
      setBatch({ ...batch, targetPoolId });
    },
    stopAfterCurrent() {
      stop.current = true;
      setStopping(true);
    },
  } : null;

  const showRemovals = hidden && batch?.action === 'remove' && batch.poolId === activePoolIdRef.current
    ? () => setHidden(false)
    : undefined;
  return { bulkActions, dialog, close, showRemovals };
}

export type BulkAccountDialog = NonNullable<ReturnType<typeof useBulkAccountActions>['dialog']>;
