import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InferResponseType } from 'hono/client';
import { client } from '../api.js';
import { readResponseError, reportDevError } from '../utils/workspaceHelpers.js';

type JobDetails = InferResponseType<typeof client.api.jobs[':id']['$get'], 200>;
type Job = JobDetails['job'];
type TrackedJob = Pick<JobDetails, 'job' | 'targetAccountSummary'>;

interface JobWaiter {
  accountId: string;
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

export function useAccountOperationJobs(onBackgroundChange: (poolId: number) => void) {
  const waiters = useRef(new Map<string, JobWaiter>());
  const active = useRef(new Map<string, TrackedJob>());
  const [revision, setRevision] = useState(0);
  const [details, setDetails] = useState<TrackedJob[]>([]);
  const [queued, setQueued] = useState(new Map<string, string>());
  const resumes = useRef(new Map<string, Promise<Job>>());
  const [resumingJobIds, setResumingJobIds] = useState<ReadonlySet<string>>(() => new Set());

  const trackEvacuation = useCallback((accountId: string, jobId: string) => {
    return new Promise<Job>((resolve, reject) => {
      waiters.current.set(jobId, { accountId, resolve, reject });
      setQueued((prev) => new Map(prev).set(accountId, jobId));
      setRevision((value) => value + 1);
    });
  }, []);

  const resumeEvacuation = useCallback((accountId: string, jobId: string, onQueued?: () => void) => {
    const existing = resumes.current.get(jobId);
    if (existing) return existing;
    const request = client.api.jobs[':id'].resume.$post({ param: { id: jobId } })
      .then(async (res) => {
        if (!res.ok) throw new Error(await readResponseError(res, 'Could not resume evacuation'));
        onQueued?.();
        return trackEvacuation(accountId, jobId);
      })
      .finally(() => {
        resumes.current.delete(jobId);
        setResumingJobIds(new Set(resumes.current.keys()));
      });
    resumes.current.set(jobId, request);
    setResumingJobIds(new Set(resumes.current.keys()));
    return request;
  }, [trackEvacuation]);

  useEffect(() => {
    const pending = waiters.current;
    return () => {
      for (const waiter of pending.values()) waiter.reject(new Error('Job tracking stopped'));
      pending.clear();
    };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;

    async function poll(signal: AbortSignal) {
      const options = { init: { signal } };
      const ids = new Set([...active.current.keys(), ...waiters.current.keys()]);
      try {
        const res = await client.api.jobs.$get({ query: { kind: 'account_evacuate' } }, options);
        if (!res.ok) throw new Error(await readResponseError(res, 'Could not load jobs'));
        const { jobs } = await res.json();
        if (signal.aborted) return;
        for (const job of jobs) {
          if (!isActive(job)) continue;
          ids.add(job.id);
          if (!active.current.has(job.id)) {
            active.current.set(job.id, { job, targetAccountSummary: [] });
          }
        }
      } catch (error) {
        if (!signal.aborted) reportDevError('Load account jobs', error);
      }
      if (signal.aborted) return;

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
    }

    function stop() {
      clearTimeout(timer);
      controller?.abort();
    }

    function refresh() {
      stop();
      if (document.hidden) return;
      controller = new AbortController();
      void poll(controller.signal);
    }

    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [revision, onBackgroundChange]);

  return useMemo(() => {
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
}
