import { useCallback, useEffect, useRef, useState } from 'react';
import { client } from '../../api.js';
import type { useAccountOperationJobs } from '../../hooks/useAccountOperationJobs.js';
import type { AccountItem, DiscoveredAccount, PoolSummary } from '../../types.js';
import { sortPools } from '../../utils/format.js';
import { invalidateShareInspectCache, runWithConcurrency } from '../../utils/queryCache.js';
import { extractErrorMessage, readResponseError } from '../../utils/workspaceHelpers.js';
import type { BulkAccountActionOutcome, SidebarBulkActionCallbacks } from './bulkAccountTypes.js';
import { requestAccountEnabled, requestAccountRemoval } from './useAccountLifecycle.js';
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

async function planRemoval(id: string, excludeAccountIds: string[], signal?: AbortSignal) {
  const res = await client.api.accounts[':id'].evacuate.plan.$post({
    param: { id }, json: { removeAfter: true, excludeAccountIds },
  }, { init: { signal } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Could not plan removal'));
  return res.json();
}

async function removeCredential(id: string, excludeAccountIds: string[]) {
  const request = { param: { id }, query: { excludeAccountIds } };
  const res = await client.api.accounts[':id'].$delete(request);
  if (!res.ok) throw new Error(await readResponseError(res, 'Could not remove credential'));
  const result = await res.json();
  if (result.queued && result.jobId) return result.jobId;
  if (!result.removed) {
    throw new Error(('lastError' in result && result.lastError) || 'Credential removal was not confirmed');
  }
  return null;
}

function previewMove(batch: Batch, busy: ReadonlySet<string>): Row[] {
  return batch.accounts.map((account) => {
    if (!account.canSwitchPool) return { account, blocked: 'Must be empty to move pools' };
    if (busy.has(account.id)) return { account, blocked: 'Busy moving files' };
    if (!batch.targetPoolId) return { account, blocked: 'Create another pool first.' };
    if (batch.targetPoolId === (account.poolId ?? batch.poolId)) return { account, blocked: 'Already in this pool' };
    return { account };
  });
}

async function previewRemoval(accounts: AccountItem[], busy: ReadonlySet<string>, signal: AbortSignal): Promise<Row[]> {
  const rows: Row[] = accounts.map((account) => {
    if (busy.has(account.id)) return { account, blocked: 'Busy moving files' };
    if (!account.authorized && account.canSwitchPool === false) {
      return { account, blocked: 'Authorize this account to check its files.' };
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
      row.count = plan.totalItems;
      row.bytes = plan.totalBytes;
      if (!plan.canProceed) row.blocked = plan.blockedReason || 'Cannot evacuate files';
    } catch (error) {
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
  const rows = batch?.action === 'move' && !started ? previewMove(batch, busyTransferAccountIds) : operationRows;
  const locked = useRef(false);
  const stop = useRef(false);
  const busy = useRef(busyTransferAccountIds);
  busy.current = busyTransferAccountIds;

  useEffect(() => () => { stop.current = true; }, []);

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

  const destinations = sortPools(pools.filter((pool) => pool.id !== activePoolIdRef.current));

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

  async function execute(operation: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    stop.current = false;
    setRunning(true);
    setStopping(false);
    try {
      await runPendingOp(operation);
    } finally {
      locked.current = false;
      setRunning(false);
    }
  }

  function toggle(accounts: AccountItem[], enabled: boolean, onSettled?: OnSettled) {
    const poolId = activePoolIdRef.current;
    const submitted = snapshot(accounts);
    void execute(async () => {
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
          succeededIds.push(id);
        } catch (error) {
          failedIds.push(id);
          errors.push(`${account.email || id}: ${extractErrorMessage(error, 'Update failed')}`);
        }
      }
      invalidateShareInspectCache();
      await refreshClusterData(poolId);
      if (activePoolIdRef.current !== poolId) return;
      if (errors.length) setSidebarError(errors.join(' · '));
      onSettled?.({ succeededIds, failedIds, keepSelection: true });
    });
  }

  async function remove(row: Row, poolId: number, remaining: string[], update: (patch: Partial<Row>) => void) {
    const { id } = row.account;
    let job;
    if (row.state === 'paused' && row.jobId) {
      job = await jobs.resumeEvacuation(id, row.jobId, () => update({ state: 'queued' }));
    } else {
      if (row.account.authorized) {
        const plan = await planRemoval(id, remaining);
        if (!plan.canProceed) throw new Error(plan.blockedReason || 'Cannot evacuate files');
        if (plan.poolId !== poolId) throw new Error('This account has changed pools.');
        if (plan.totalItems && !row.count) throw new Error('New files found. Reopen the dialog to review them.');
      }
      const jobId = row.account.authorized
        ? await requestAccountRemoval(id, remaining)
        : await removeCredential(id, remaining);
      if (!jobId) return;
      update({ state: 'queued', jobId });
      job = await jobs.trackEvacuation(id, jobId);
    }
    if (job.status === 'paused') {
      update({ state: 'paused', error: job.pauseReason || 'Evacuation paused' });
      return;
    }
    if (job.status !== 'completed') throw new Error(job.lastError || `Evacuation ${job.status}`);
    const accounts = await refreshClusterData(poolId);
    if (!accounts || accounts.some((a) => a.accountId === id)) {
      throw new Error('Could not confirm account removal');
    }
  }

  function submit(retryFailed = false, resumeJobId?: string) {
    if (!batch || !rows.length) return;
    const { poolId, action, targetPoolId, onSettled } = batch;
    const isMove = action === 'move';
    if (isMove && !destinations.some((pool) => pool.id === targetPoolId)) return;
    void execute(async () => {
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
          next[index] = { ...next[index], ...patch };
          setRows([...next]);
        };
        update({ state: 'working', error: undefined });
        try {
          if (row.state !== 'paused' && busy.current.has(id)) throw new Error('Busy moving files');
          if (isMove && targetPoolId) {
            const res = await requestAccountPoolMove(id, targetPoolId);
            if (!res.ok) throw new Error(await readResponseError(res, 'Could not move account'));
          } else if (!isMove) {
            await remove(row, poolId, [...remaining], update);
            if (next[index].state === 'paused') {
              failure = next[index].error;
              break;
            }
          } else {
            throw new Error('Choose a destination pool');
          }
          update({ state: 'done' });
          remaining.delete(id);
          succeededIds.push(id);
        } catch (error) {
          failure = extractErrorMessage(error, 'Account update failed');
          const resumeFailed = row.state === 'paused' && next[index].state === 'working';
          update({ state: resumeFailed ? 'paused' : 'failed', error: failure });
          break;
        }
      }
      if (targetPoolId && succeededIds.length) invalidateAccountPool(targetPoolId);
      await refreshAccountData(poolId);
      if (activePoolIdRef.current === poolId) {
        if (failure) setSidebarError(failure);
        onSettled?.({ succeededIds, failedIds: [...remaining], keepSelection: false });
      }
      if (!remaining.size) setBatch(null);
    });
  }

  async function resume(jobId: string, accountId: string) {
    if (jobs.resumingJobIds.has(jobId)) return;
    const poolId = activePoolIdRef.current;
    setSidebarError(null);
    if (batch?.poolId === poolId && !locked.current &&
        rows.some((row) => row.state === 'paused' && row.jobId === jobId)) {
      submit(true, jobId);
      return;
    }
    try {
      const job = await jobs.resumeEvacuation(accountId, jobId);
      if (job.status !== 'completed') {
        throw new Error(job.pauseReason || job.lastError || `Evacuation ${job.status}`);
      }
    } catch (error) {
      if (activePoolIdRef.current === poolId) {
        setSidebarError(extractErrorMessage(error, 'Could not resume evacuation'));
      }
    } finally {
      await refreshAccountData(poolId);
    }
  }

  const bulkActions: SidebarBulkActionCallbacks = {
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
    ...batch, destinations, running, started, stopping, close, submit,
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
