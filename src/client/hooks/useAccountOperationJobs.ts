import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InferResponseType } from 'hono/client';
import { client } from '../api.js';
import type { AccountSummary } from '../types.js';
import { extractErrorMessage, readResponseError, reportDevError } from '../utils/workspaceHelpers.js';

type JobDetails = InferResponseType<typeof client.api.jobs[':id']['$get'], 200>;
type Job = JobDetails['job'];
type TrackedJob = Pick<JobDetails, 'job' | 'targetAccountSummary'>;

interface JobWaiter {
  accountId: string;
  announcedByRow: boolean;
  resolve: (job: Job) => void;
  reject: (error: Error) => void;
}

function isActive(job: Job) {
  return job.kind === 'account_evacuate' && (job.status === 'running' || job.status === 'paused');
}

function progress(job: Job) {
  const fraction = job.totalBytes > 0
    ? job.transferredBytes / job.totalBytes
    : job.totalItems > 0 ? job.completedItems / job.totalItems : null;
  return fraction === null ? null : Math.min(100, Math.max(0, Math.round(fraction * 100)));
}

async function discoverJobs(status: 'running' | 'paused', signal: AbortSignal, limit = 100): Promise<Job[]> {
  const query = { kind: 'account_evacuate', status, limit: String(limit) };
  const res = await client.api.jobs.$get({ query }, { init: { signal } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Could not load jobs'));
  const { jobs } = await res.json();
  signal.throwIfAborted();
  if (jobs.length === limit && limit < 500) return discoverJobs(status, signal, 500);
  return jobs.filter(isActive);
}

function jobMessage(job: Job) {
  if (job.status === 'running') return 'Evacuation started';
  if (job.status === 'paused') return `Evacuation paused. ${job.pauseReason || 'Resume when ready.'}`;
  if (job.status === 'completed') return 'Evacuation completed';
  return `Evacuation failed. ${job.lastError || job.status}`;
}

export function useAccountOperationJobs(onBackgroundChange: (poolId: number) => void, accounts?: AccountSummary[]) {
  const lifecycle = useRef<AbortController | null>(null);
  const accountList = useRef(accounts);
  accountList.current = accounts;
  const announcementSequence = useRef(0);
  const [pendingAnnouncements, setPendingAnnouncements] = useState<Array<{ sequence: number; text: string }>>([]);
  const announce = useCallback((accountId: string, message: string, email?: string) => {
    const label = email || accountList.current?.find((account) => account.id === accountId)?.email || accountId;
    const text = `${label}. ${message}${/[.!?]$/.test(message) ? '' : '.'}`;
    const announcement = { sequence: ++announcementSequence.current, text };
    setPendingAnnouncements((pending) => [...pending, announcement]);
  }, []);
  const acknowledgeOperationAnnouncement = useCallback((sequence: number) => {
    setPendingAnnouncements((pending) => pending.filter((entry) => entry.sequence > sequence));
  }, []);
  const operationAnnouncement = useMemo(() => {
    const latest = pendingAnnouncements.at(-1);
    if (!latest) return null;
    return { sequence: latest.sequence, text: pendingAnnouncements.map((entry) => entry.text).join(' ') };
  }, [pendingAnnouncements]);
  const waiters = useRef(new Map<string, JobWaiter>());
  const active = useRef(new Map<string, TrackedJob>());
  const [revision, setRevision] = useState(0);
  const [details, setDetails] = useState<TrackedJob[]>([]);
  const [queued, setQueued] = useState(new Map<string, string>());
  const resumes = useRef(new Map<string, Promise<Job>>());
  const [resumingJobIds, setResumingJobIds] = useState<ReadonlySet<string>>(() => new Set());

  const trackEvacuation = useCallback((accountId: string, jobId: string, announcedByRow = false) => {
    if (!lifecycle.current || lifecycle.current.signal.aborted) return Promise.reject<Job>(new Error('Job tracking stopped'));
    return new Promise<Job>((resolve, reject) => {
      waiters.current.set(jobId, { accountId, announcedByRow, resolve, reject });
      if (!announcedByRow && active.current.get(jobId)?.job.status !== 'running') {
        announce(accountId, 'Evacuation started');
      }
      setQueued((prev) => new Map(prev).set(accountId, jobId));
      setRevision((value) => value + 1);
    });
  }, [announce]);

  const resumeEvacuation = useCallback((accountId: string, jobId: string, onQueued?: () => void) => {
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted) return Promise.reject<Job>(new Error('Job tracking stopped'));
    const existing = resumes.current.get(jobId);
    if (existing) return existing;
    const request = client.api.jobs[':id'].resume.$post({ param: { id: jobId } })
      .then(async (res) => {
        signal.throwIfAborted();
        if (!res.ok) throw new Error(await readResponseError(res, 'Could not resume evacuation'));
      })
      .catch((error) => {
        if (!signal.aborted && !onQueued) announce(accountId, extractErrorMessage(error, 'Could not resume evacuation'));
        throw error;
      })
      .then(() => {
        signal.throwIfAborted();
        onQueued?.();
        return trackEvacuation(accountId, jobId, Boolean(onQueued));
      })
      .finally(() => {
        resumes.current.delete(jobId);
        if (!signal.aborted) setResumingJobIds(new Set(resumes.current.keys()));
      });
    resumes.current.set(jobId, request);
    setResumingJobIds(new Set(resumes.current.keys()));
    return request;
  }, [announce, trackEvacuation]);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    const pending = waiters.current;
    return () => {
      controller.abort();
      for (const waiter of pending.values()) waiter.reject(new Error('Job tracking stopped'));
      pending.clear();
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let retryDelay = 0;
    let retryAt = 0;

    async function poll(signal: AbortSignal) {
      const options = { init: { signal } };
      const ids = new Set([...active.current.keys(), ...waiters.current.keys()]);
      if (Date.now() >= retryAt) {
        const results = await Promise.allSettled([discoverJobs('running', signal), discoverJobs('paused', signal)]);
        if (signal.aborted) return;
        const failed = results.some((result) => result.status === 'rejected');
        retryDelay = failed ? Math.min(16000, retryDelay * 2 || 2000) : 0;
        retryAt = failed ? Date.now() + retryDelay : 0;
        for (const result of results) {
          if (result.status === 'rejected') {
            reportDevError('Load account jobs', result.reason);
            continue;
          }
          for (const job of result.value) {
            ids.add(job.id);
            if (active.current.has(job.id)) continue;
            active.current.set(job.id, { job, targetAccountSummary: [] });
            if (job.accountId && !waiters.current.has(job.id)) announce(job.accountId, jobMessage(job));
          }
        }
      }

      const changedPools = new Set<number>();
      await Promise.all(Array.from(ids, async (id) => {
        const waiter = waiters.current.get(id);
        try {
          const request = { param: { id }, query: { itemsLimit: '1' } };
          const res = await client.api.jobs[':id'].$get(request, options);
          if (signal.aborted) return;
          if (!res.ok) {
            const error = new Error(await readResponseError(res, 'Could not check evacuation'));
            if (signal.aborted || waiter !== waiters.current.get(id)) return;
            if (res.status !== 404) throw error;
            const accountId = waiter?.accountId ?? active.current.get(id)?.job.accountId;
            if (accountId && !waiter?.announcedByRow) announce(accountId, `Evacuation failed. ${error.message}`);
            waiter?.reject(error);
            waiters.current.delete(id);
            active.current.delete(id);
            return;
          }
          const data = await res.json();
          if (signal.aborted || waiter !== waiters.current.get(id)) return;
          const { job } = data;
          const previous = active.current.get(id)?.job;
          if (isActive(job)) active.current.set(id, { job, targetAccountSummary: data.targetAccountSummary });
          else active.current.delete(id);
          const accountId = waiter?.accountId ?? job.accountId ?? previous?.accountId;
          const transitioned = waiter ? job.status !== 'running' : previous?.status !== job.status;
          if (accountId && transitioned && !waiter?.announcedByRow) announce(accountId, jobMessage(job));
          if (job.status !== 'running' && waiter) {
            waiters.current.delete(id);
            waiter.resolve(job);
          } else if (!waiter && previous && previous.status !== job.status && previous.poolId !== null) {
            changedPools.add(previous.poolId);
          }
        } catch (error) {
          if (!signal.aborted) reportDevError('Check evacuation', error);
        }
      }));
      if (signal.aborted) return;
      setDetails(Array.from(active.current.values()));
      setQueued(new Map(Array.from(waiters.current, ([id, waiter]) => [waiter.accountId, id])));
      for (const poolId of changedPools) onBackgroundChange(poolId);
      if (active.current.size || waiters.current.size) timer = setTimeout(refresh, 2000);
      else if (retryDelay) timer = setTimeout(refresh, retryDelay);
    }

    function stop() {
      clearTimeout(timer);
      controller?.abort();
    }

    function refresh() {
      stop();
      if (document.visibilityState !== 'visible') return;
      controller = new AbortController();
      void poll(controller.signal);
    }

    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [revision, onBackgroundChange, announce]);

  const operations = useMemo(() => {
    const busyAccountIds = new Set(queued.keys());
    const badges = new Map<string, {
      jobId: string;
      status: 'running' | 'paused';
      progressPercent: number | null;
      pauseReason?: string | null;
    }>();
    for (const [accountId, jobId] of queued) {
      badges.set(accountId, { jobId, status: 'running', progressPercent: null });
    }
    for (const { job, targetAccountSummary } of details) {
      if (job.accountId) {
        busyAccountIds.add(job.accountId);
        badges.set(job.accountId, {
          jobId: job.id,
          status: job.status === 'paused' ? 'paused' : 'running',
          progressPercent: progress(job),
          pauseReason: job.pauseReason,
        });
      }
      for (const target of targetAccountSummary) {
        if (target.accountId && target.pendingItems > 0) busyAccountIds.add(target.accountId);
      }
      const metadata = job.metadata;
      if (metadata && 'targetAccountId' in metadata && typeof metadata.targetAccountId === 'string') {
        busyAccountIds.add(metadata.targetAccountId);
      }
    }
    return { busyAccountIds, badges, trackEvacuation, resumeEvacuation, resumingJobIds };
  }, [details, queued, trackEvacuation, resumeEvacuation, resumingJobIds]);
  return { ...operations, announce, operationAnnouncement, acknowledgeOperationAnnouncement };
}
