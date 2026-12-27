import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  MAX_SINGLE_FILE_BYTES,
  SMALL_UPLOAD_FAST_PATH_BYTES,
} from '../../../shared/storageLimits.js';
import { client, runDemoUpload } from '../../api.js';
import type { FileProgressState } from '../../types.js';
import { computeFileDigest } from '../../utils/fileHash.js';
import {
  computeUploadRetryDelayMs,
  evaluateChunkAckOutcome,
  MAX_CHUNK_RETRIES,
  MAX_SMALL_UPLOAD_RETRIES,
  shouldComputeFinalChunkMd5,
} from '../../utils/uploadQueueModel.js';
import { extractErrorMessage, isAbortError } from '../../utils/workspaceHelpers.js';
import {
  cancelServerUploadJob,
  initChunkedUpload,
  pauseServerUploadJob,
  pauseServerUploadJobKeepalive,
  probeChunkedUpload,
  uploadChunkXhr,
  uploadSmallFileXhr,
  type TransportConflictMode,
} from './uploadTransport.js';

export const PROGRESS_THROTTLE_MS = 120;
export const MAX_CONCURRENT_UPLOADS = 3;

export interface UploadMutationResult {
  poolId: number;
  targetPath: string;
  succeededCount: number;
  createdEmptyFolders: boolean;
}

export interface CommittedUploadItem {
  key: string;
  file: File;
  virtualPath: string;
  poolId: number;
  poolName: string;
  targetPath: string;
  targetAccountId?: string;
  conflictMode: TransportConflictMode;
}

export interface CommittedEmptyFolderTask {
  key: string;
  folderPath: string;
  poolId: number;
  poolName: string;
  targetPath: string;
  status: 'queued' | 'creating' | 'complete' | 'error' | 'cancelled';
  error?: string;
}

interface ItemRuntime {
  jobId?: string;
  confirmedOffset: number;
  chunkSizeBytes: number;
  needsLocalMd5: boolean;
  cachedMd5?: string;
  abortReason?: 'pause' | 'cancel' | 'reset';
  xhr?: XMLHttpRequest | null;
  controller?: AbortController | null;
}

function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timerId);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timerId = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface DirtyPoolEntry {
  poolId: number;
  targetPath: string;
  succeededCount: number;
  createdEmptyFolders: boolean;
}

export interface UseUploadRunnerParams {
  onUploadMutated: (result: UploadMutationResult) => Promise<void>;
  onQueueSettled?: (outcome: { completedCleanly: boolean }) => void;
  suspendedForHidden?: boolean;
}

export function useUploadRunner({
  onUploadMutated,
  onQueueSettled,
  suspendedForHidden = false,
}: UseUploadRunnerParams) {
  const [items, setItems] = useState<CommittedUploadItem[]>([]);
  const [emptyFolders, setEmptyFolders] = useState<CommittedEmptyFolderTask[]>([]);
  const [fileProgress, setFileProgress] = useState<Record<string, FileProgressState>>({});
  const [isCreatingEmptyFolders, setIsCreatingEmptyFolders] = useState(false);

  const itemsRef = useRef<CommittedUploadItem[]>([]);
  const emptyFoldersRef = useRef<CommittedEmptyFolderTask[]>([]);
  const progressRef = useRef<Record<string, FileProgressState>>({});
  const runtimeRef = useRef<Map<string, ItemRuntime>>(new Map());
  const activeWorkersRef = useRef<Set<string>>(new Set());
  const activePerAccountRef = useRef<Map<string, number>>(new Map());
  const roundRobinCursorRef = useRef(0);
  const emptyFolderRunActiveRef = useRef(false);
  const emptyFolderAbortRef = useRef(false);
  const dirtyPoolsRef = useRef<Map<number, DirtyPoolEntry>>(new Map());
  const rafIdRef = useRef<number | null>(null);
  const lastFlushRef = useRef<number>(0);
  const generationRef = useRef(0);

  const onUploadMutatedRef = useRef(onUploadMutated);
  onUploadMutatedRef.current = onUploadMutated;
  const onQueueSettledRef = useRef(onQueueSettled);
  onQueueSettledRef.current = onQueueSettled;
  const suspendedForHiddenRef = useRef(suspendedForHidden);
  suspendedForHiddenRef.current = suspendedForHidden;
  const prevSuspendedForHiddenRef = useRef(suspendedForHidden);

  const flushProgressImmediate = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    lastFlushRef.current = performance.now();
    setFileProgress({ ...progressRef.current });
  }, []);

  const scheduleProgressFlush = useCallback(() => {
    if (rafIdRef.current !== null) return;
    const tick = (now: number) => {
      if (now - lastFlushRef.current >= PROGRESS_THROTTLE_MS) {
        rafIdRef.current = null;
        lastFlushRef.current = now;
        setFileProgress({ ...progressRef.current });
      } else {
        rafIdRef.current = requestAnimationFrame(tick);
      }
    };
    rafIdRef.current = requestAnimationFrame(tick);
  }, []);

  const getOrCreateRuntime = useCallback((key: string): ItemRuntime => {
    let rt = runtimeRef.current.get(key);
    if (!rt) {
      rt = {
        confirmedOffset: 0,
        chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES,
        needsLocalMd5: false,
      };
      runtimeRef.current.set(key, rt);
    }
    return rt;
  }, []);

  const recordDirtyPool = useCallback(
    (poolId: number, targetPath: string, createdEmptyFolders: boolean) => {
      const existing = dirtyPoolsRef.current.get(poolId);
      if (existing) {
        existing.succeededCount += 1;
        existing.createdEmptyFolders = existing.createdEmptyFolders || createdEmptyFolders;
      } else {
        dirtyPoolsRef.current.set(poolId, {
          poolId,
          targetPath,
          succeededCount: 1,
          createdEmptyFolders,
        });
      }
    },
    []
  );

  const hasPendingWorkForPool = useCallback((poolId: number): boolean => {
    for (const item of itemsRef.current) {
      if (item.poolId !== poolId) continue;
      const st = progressRef.current[item.key]?.status;
      if (st === 'queued' || st === 'uploading' || st === 'pausing') return true;
    }
    for (const folder of emptyFoldersRef.current) {
      if (folder.poolId !== poolId) continue;
      if (folder.status === 'queued' || folder.status === 'creating') return true;
    }
    return false;
  }, []);

  const flushDirtyPoolsAndCheckSettlement = useCallback(async (runGen: number) => {
    const readyEntries: DirtyPoolEntry[] = [];
    for (const [poolId, entry] of dirtyPoolsRef.current.entries()) {
      if (!hasPendingWorkForPool(poolId)) {
        readyEntries.push(entry);
        dirtyPoolsRef.current.delete(poolId);
      }
    }

    for (const entry of readyEntries) {
      if (generationRef.current !== runGen) return;
      try {
        await onUploadMutatedRef.current(entry);
      } catch {
      }
    }

    if (generationRef.current !== runGen) return;
    if (activeWorkersRef.current.size > 0 || emptyFolderRunActiveRef.current) return;

    const currentItems = itemsRef.current;
    const currentFolders = emptyFoldersRef.current;
    if (currentItems.length === 0 && currentFolders.length === 0) return;

    const allFilesComplete = currentItems.every(
      (it) => progressRef.current[it.key]?.status === 'complete'
    );
    const allFoldersComplete = currentFolders.every((f) => f.status === 'complete');

    onQueueSettledRef.current?.({
      completedCleanly: allFilesComplete && allFoldersComplete,
    });
  }, [hasPendingWorkForPool]);

  const abortRuntimeHandles = useCallback((rt: ItemRuntime) => {
    if (rt.xhr) {
      const xhr = rt.xhr;
      rt.xhr = null;
      xhr.abort();
    }
    if (rt.controller) {
      const controller = rt.controller;
      rt.controller = null;
      controller.abort();
    }
  }, []);

  const pumpWorkersRef = useRef<() => void>(() => {});

  const runChunkedItem = useCallback(
    async (item: CommittedUploadItem, rt: ItemRuntime, runGen: number): Promise<void> => {
      const controller = new AbortController();
      rt.controller = controller;
      const { signal } = controller;

      const setUploadingProgress = (loaded: number) => {
        if (generationRef.current !== runGen || rt.abortReason) return;
        progressRef.current[item.key] = {
          loaded: Math.min(item.file.size, Math.max(0, loaded)),
          total: item.file.size,
          status: 'uploading',
          jobId: rt.jobId,
        };
        scheduleProgressFlush();
      };

      const ensureLocalMd5 = async (): Promise<string> => {
        if (rt.cachedMd5) return rt.cachedMd5;
        const digest = await computeFileDigest(item.file, 'md5', signal);
        rt.cachedMd5 = digest;
        return digest;
      };

      const handlePausedOrCancelled = async (): Promise<void> => {
        if (generationRef.current !== runGen) return;
        const isStillTracked = () => runtimeRef.current.get(item.key) === rt;
        if (rt.abortReason === 'reset' || rt.abortReason === 'cancel') {
          const jobToCancel = rt.jobId;
          rt.jobId = undefined;
          rt.confirmedOffset = 0;
          rt.needsLocalMd5 = false;
          if (jobToCancel) {
            void cancelServerUploadJob(jobToCancel);
          }
          if (rt.abortReason === 'cancel' && isStillTracked()) {
            progressRef.current[item.key] = {
              loaded: 0,
              total: item.file.size,
              status: 'cancelled',
            };
            flushProgressImmediate();
          }
          return;
        }

        if (rt.abortReason === 'pause') {
          const activeJobId = rt.jobId;
          if (!activeJobId) {
            if (isStillTracked()) {
              progressRef.current[item.key] = {
                loaded: 0,
                total: item.file.size,
                status: 'paused',
              };
              flushProgressImmediate();
            }
            return;
          }

          if (isStillTracked()) {
            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'pausing',
              jobId: activeJobId,
            };
            flushProgressImmediate();
          }

          const pauseRes = await pauseServerUploadJob(activeJobId);
          if (generationRef.current !== runGen || rt.abortReason !== 'pause' || !isStillTracked()) {
            return;
          }

          if (pauseRes.outcome === 'completed') {
            rt.jobId = undefined;
            rt.confirmedOffset = item.file.size;
            progressRef.current[item.key] = {
              loaded: item.file.size,
              total: item.file.size,
              status: 'complete',
            };
            flushProgressImmediate();
            recordDirtyPool(item.poolId, item.targetPath, false);
            return;
          }

          if (pauseRes.outcome === 'not_active') {
            rt.jobId = undefined;
            rt.confirmedOffset = 0;
            rt.needsLocalMd5 = false;
            progressRef.current[item.key] = {
              loaded: 0,
              total: item.file.size,
              status: 'paused',
            };
            flushProgressImmediate();
            return;
          }

          const nextOffset =
            pauseRes.outcome === 'paused' && pauseRes.offsetBytes !== undefined
              ? Math.min(item.file.size, pauseRes.offsetBytes)
              : rt.confirmedOffset;
          rt.confirmedOffset = nextOffset;
          progressRef.current[item.key] = {
            loaded: nextOffset,
            total: item.file.size,
            status: 'paused',
            jobId: activeJobId,
          };
          flushProgressImmediate();
        }
      };

      const probeWithRetry = async (jobId: string, startingAttempt = 0) => {
        let attempt = startingAttempt;
        while (true) {
          const probe = await probeChunkedUpload({
            jobId,
            sizeBytes: item.file.size,
            mtimeMs: item.file.lastModified,
            signal,
          });
          if (rt.abortReason || generationRef.current !== runGen) {
            return { probe, nextAttempt: attempt };
          }
          if (probe.outcome === 'error' && probe.retryable && attempt < MAX_CHUNK_RETRIES) {
            await sleepWithAbort(computeUploadRetryDelayMs(attempt), signal);
            attempt += 1;
            continue;
          }
          return { probe, nextAttempt: attempt };
        }
      };

      const applyProbeReady = (probe: {
        offsetBytes: number;
        chunkSizeBytes: number;
        sessionRestarted: boolean;
        needsLocalMd5?: boolean;
      }) => {
        rt.confirmedOffset = Math.min(item.file.size, probe.offsetBytes);
        rt.chunkSizeBytes = probe.chunkSizeBytes;
        rt.needsLocalMd5 =
          probe.sessionRestarted || rt.confirmedOffset === 0
            ? false
            : probe.needsLocalMd5 ?? true;
      };

      const initNewSession = async (): Promise<'ready' | 'skipped' | 'stopped'> => {
        const initRes = await initChunkedUpload({
          file: item.file,
          virtualPath: item.virtualPath,
          poolId: item.poolId,
          targetAccountId: item.targetAccountId,
          conflictMode: item.conflictMode,
          signal,
        });
        if (initRes.outcome === 'ready') {
          rt.jobId = initRes.jobId;
          rt.confirmedOffset = initRes.offsetBytes;
          rt.chunkSizeBytes = initRes.chunkSizeBytes;
          rt.needsLocalMd5 = false;
        }
        if (generationRef.current !== runGen) {
          if (initRes.outcome === 'ready') {
            rt.jobId = undefined;
            void cancelServerUploadJob(initRes.jobId);
          }
          return 'stopped';
        }
        if (rt.abortReason) {
          await handlePausedOrCancelled();
          return 'stopped';
        }
        if (initRes.outcome === 'skipped') {
          progressRef.current[item.key] = {
            loaded: item.file.size,
            total: item.file.size,
            status: 'complete',
          };
          flushProgressImmediate();
          return 'skipped';
        }
        progressRef.current[item.key] = {
          loaded: rt.confirmedOffset,
          total: item.file.size,
          status: 'uploading',
          jobId: rt.jobId,
        };
        flushProgressImmediate();
        return 'ready';
      };

      try {
        if (rt.jobId) {
          const { probe } = await probeWithRetry(rt.jobId);
          if (rt.abortReason || generationRef.current !== runGen) {
            await handlePausedOrCancelled();
            return;
          }
          if (probe.outcome === 'completed') {
            rt.jobId = undefined;
            rt.confirmedOffset = item.file.size;
            rt.needsLocalMd5 = false;
            progressRef.current[item.key] = {
              loaded: item.file.size,
              total: item.file.size,
              status: 'complete',
            };
            flushProgressImmediate();
            recordDirtyPool(item.poolId, item.targetPath, false);
            return;
          }
          if (probe.outcome === 'ready') {
            applyProbeReady(probe);
            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'uploading',
              jobId: rt.jobId,
            };
            flushProgressImmediate();
          } else if (probe.outcome === 'reinit_required') {
            rt.jobId = undefined;
            rt.confirmedOffset = 0;
            rt.needsLocalMd5 = false;
          } else {
            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'error',
              error: probe.error,
              jobId: rt.jobId,
            };
            flushProgressImmediate();
            return;
          }
        }

        if (!rt.jobId) {
          const initState = await initNewSession();
          if (initState !== 'ready') {
            return;
          }
        }

        let retriedExpired = false;
        let consecutiveRetries = 0;
        let reinitCount = 0;
        while (rt.confirmedOffset < item.file.size) {
          if (rt.abortReason || generationRef.current !== runGen) {
            await handlePausedOrCancelled();
            return;
          }

          const start = rt.confirmedOffset;
          const end = Math.min(item.file.size - 1, start + rt.chunkSizeBytes - 1);
          const isFinal = end + 1 >= item.file.size;
          const localMd5 = shouldComputeFinalChunkMd5({
            isFinal,
            needsLocalMd5: rt.needsLocalMd5,
          })
            ? await ensureLocalMd5()
            : undefined;

          if (rt.abortReason || generationRef.current !== runGen) {
            await handlePausedOrCancelled();
            return;
          }

          const chunkRes = await uploadChunkXhr({
            jobId: rt.jobId!,
            chunkBlob: item.file.slice(start, end + 1),
            start,
            end,
            total: item.file.size,
            mimeType: item.file.type || 'application/octet-stream',
            localMd5,
            onProgress: (chunkLoaded) => setUploadingProgress(start + chunkLoaded),
            onRegisterXhr: (xhr) => {
              rt.xhr = xhr;
            },
          });

          if (chunkRes.outcome === 'aborted' || rt.abortReason || generationRef.current !== runGen) {
            await handlePausedOrCancelled();
            return;
          }

          if (chunkRes.outcome === 'session_expired' && !retriedExpired && rt.jobId) {
            retriedExpired = true;
            const { probe } = await probeWithRetry(rt.jobId);
            if (rt.abortReason || generationRef.current !== runGen) {
              await handlePausedOrCancelled();
              return;
            }
            if (probe.outcome === 'completed') {
              rt.jobId = undefined;
              rt.confirmedOffset = item.file.size;
              rt.needsLocalMd5 = false;
              progressRef.current[item.key] = {
                loaded: item.file.size,
                total: item.file.size,
                status: 'complete',
              };
              flushProgressImmediate();
              recordDirtyPool(item.poolId, item.targetPath, false);
              return;
            }
            if (probe.outcome === 'ready') {
              applyProbeReady(probe);
              consecutiveRetries = 0;
              continue;
            }
            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'error',
              error: probe.outcome === 'error' ? probe.error : 'Upload session expired',
              jobId: rt.jobId,
            };
            flushProgressImmediate();
            return;
          }

          if (chunkRes.outcome === 'error') {
            if (chunkRes.retryable && consecutiveRetries < MAX_CHUNK_RETRIES && rt.jobId) {
              await sleepWithAbort(computeUploadRetryDelayMs(consecutiveRetries), signal);
              consecutiveRetries += 1;
              const { probe, nextAttempt } = await probeWithRetry(rt.jobId, consecutiveRetries);
              consecutiveRetries = nextAttempt;
              if (rt.abortReason || generationRef.current !== runGen) {
                await handlePausedOrCancelled();
                return;
              }
              if (probe.outcome === 'completed') {
                rt.jobId = undefined;
                rt.confirmedOffset = item.file.size;
                rt.needsLocalMd5 = false;
                progressRef.current[item.key] = {
                  loaded: item.file.size,
                  total: item.file.size,
                  status: 'complete',
                };
                flushProgressImmediate();
                recordDirtyPool(item.poolId, item.targetPath, false);
                return;
              }
              if (probe.outcome === 'ready') {
                const previousOffset = rt.confirmedOffset;
                applyProbeReady(probe);
                if (rt.confirmedOffset > previousOffset) {
                  consecutiveRetries = 0;
                }
                progressRef.current[item.key] = {
                  loaded: rt.confirmedOffset,
                  total: item.file.size,
                  status: 'uploading',
                  jobId: rt.jobId,
                };
                flushProgressImmediate();
                continue;
              }
              if (probe.outcome === 'reinit_required' && reinitCount < 1) {
                reinitCount += 1;
                rt.jobId = undefined;
                rt.confirmedOffset = 0;
                rt.needsLocalMd5 = false;
                const initState = await initNewSession();
                if (initState !== 'ready') {
                  return;
                }
                continue;
              }
            }

            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'error',
              error: chunkRes.error,
              jobId: rt.jobId,
            };
            flushProgressImmediate();
            return;
          }

          if (chunkRes.outcome === 'chunk_ok') {
            const previousOffset = rt.confirmedOffset;
            const nextOffset = Math.min(item.file.size, chunkRes.offsetBytes);
            rt.confirmedOffset = nextOffset;
            if (chunkRes.completed) {
              rt.jobId = undefined;
              rt.needsLocalMd5 = false;
              consecutiveRetries = 0;
              progressRef.current[item.key] = {
                loaded: item.file.size,
                total: item.file.size,
                status: 'complete',
              };
              flushProgressImmediate();
              recordDirtyPool(item.poolId, item.targetPath, false);
              return;
            }
            if (chunkRes.needsLocalMd5 !== undefined) {
              rt.needsLocalMd5 = chunkRes.needsLocalMd5;
            } else if (nextOffset === 0) {
              rt.needsLocalMd5 = false;
            } else if (nextOffset > start && nextOffset < end + 1) {
              rt.needsLocalMd5 = true;
            }
            const ack = evaluateChunkAckOutcome({
              previousOffset,
              nextOffset,
              completed: false,
              consecutiveRetries,
            });
            if (ack.shouldFail) {
              progressRef.current[item.key] = {
                loaded: rt.confirmedOffset,
                total: item.file.size,
                status: 'error',
                error: 'Upload stalled: server did not confirm chunk progress',
                jobId: rt.jobId,
              };
              flushProgressImmediate();
              return;
            }
            progressRef.current[item.key] = {
              loaded: rt.confirmedOffset,
              total: item.file.size,
              status: 'uploading',
              jobId: rt.jobId,
            };
            flushProgressImmediate();
            if (ack.shouldBackoff) {
              await sleepWithAbort(computeUploadRetryDelayMs(consecutiveRetries), signal);
              consecutiveRetries = ack.nextRetries;
              if (rt.abortReason || generationRef.current !== runGen) {
                await handlePausedOrCancelled();
                return;
              }
            } else {
              consecutiveRetries = ack.nextRetries;
            }
          }
        }
      } catch (err) {
        if (rt.abortReason || isAbortError(err) || generationRef.current !== runGen) {
          await handlePausedOrCancelled();
          return;
        }
        progressRef.current[item.key] = {
          loaded: rt.confirmedOffset,
          total: item.file.size,
          status: 'error',
          error: extractErrorMessage(err, 'Upload failed'),
          jobId: rt.jobId,
        };
        flushProgressImmediate();
      } finally {
        rt.controller = null;
        rt.xhr = null;
      }
    },
    [flushProgressImmediate, recordDirtyPool, scheduleProgressFlush]
  );

  const runSingleItem = useCallback(
    async (item: CommittedUploadItem, bucketKey: string, runGen: number): Promise<void> => {
      const rt = getOrCreateRuntime(item.key);
      rt.abortReason = undefined;

      try {
        if (item.file.size > MAX_SINGLE_FILE_BYTES) {
          progressRef.current[item.key] = {
            loaded: 0,
            total: item.file.size,
            status: 'error',
            error: 'Exceeds single-file ceiling',
          };
          flushProgressImmediate();
          return;
        }

        if (__DEMO_MODE__) {
          const controller = new AbortController();
          rt.controller = controller;
          const startOffset = rt.confirmedOffset;
          progressRef.current[item.key] = {
            loaded: startOffset,
            total: item.file.size,
            status: 'uploading',
          };
          flushProgressImmediate();

          const result = await runDemoUpload({
            virtualPath: item.virtualPath,
            sizeBytes: item.file.size,
            mimeType: item.file.type || 'application/octet-stream',
            lastModified: item.file.lastModified,
            poolId: item.poolId,
            accountId: item.targetAccountId,
            conflictMode: item.conflictMode,
            startOffsetBytes: startOffset,
            signal: controller.signal,
            onProgress: (loaded, total) => {
              if (generationRef.current !== runGen || rt.abortReason) return;
              rt.confirmedOffset = loaded;
              progressRef.current[item.key] = {
                loaded,
                total,
                status: 'uploading',
              };
              scheduleProgressFlush();
            },
          });

          rt.controller = null;
          if (generationRef.current !== runGen) return;

          if (result.ok) {
            rt.confirmedOffset = item.file.size;
            progressRef.current[item.key] = {
              loaded: item.file.size,
              total: item.file.size,
              status: 'complete',
            };
            flushProgressImmediate();
            recordDirtyPool(item.poolId, item.targetPath, false);
          } else if (result.aborted) {
            if (rt.abortReason === 'pause') {
              const saved = Math.min(item.file.size, Math.max(rt.confirmedOffset, result.uploadedBytes));
              rt.confirmedOffset = saved;
              progressRef.current[item.key] = {
                loaded: saved,
                total: item.file.size,
                status: 'paused',
              };
              flushProgressImmediate();
            } else if (rt.abortReason === 'cancel') {
              rt.confirmedOffset = 0;
              progressRef.current[item.key] = {
                loaded: 0,
                total: item.file.size,
                status: 'cancelled',
              };
              flushProgressImmediate();
            }
          } else {
            progressRef.current[item.key] = {
              loaded: 0,
              total: item.file.size,
              status: 'error',
              error: result.error || 'Upload failed',
            };
            flushProgressImmediate();
          }
          return;
        }

        if (item.file.size > SMALL_UPLOAD_FAST_PATH_BYTES) {
          await runChunkedItem(item, rt, runGen);
          return;
        }

        progressRef.current[item.key] = {
          loaded: 0,
          total: item.file.size,
          status: 'uploading',
        };
        flushProgressImmediate();

        const smallController = new AbortController();
        rt.controller = smallController;
        let smallAttempt = 0;
        let smallRes: Awaited<ReturnType<typeof uploadSmallFileXhr>> = {
          outcome: 'aborted',
        };

        try {
          while (true) {
            smallRes = await uploadSmallFileXhr({
              file: item.file,
              virtualPath: item.virtualPath,
              poolId: item.poolId,
              targetAccountId: item.targetAccountId,
              conflictMode: item.conflictMode,
              onProgress: (loaded, total) => {
                if (generationRef.current !== runGen || rt.abortReason) return;
                progressRef.current[item.key] = {
                  loaded,
                  total,
                  status: 'uploading',
                };
                scheduleProgressFlush();
              },
              onRegisterXhr: (xhr) => {
                rt.xhr = xhr;
              },
            });
            if (generationRef.current !== runGen) return;
            if (
              smallRes.outcome === 'error' &&
              smallRes.retryable &&
              smallAttempt < MAX_SMALL_UPLOAD_RETRIES &&
              !rt.abortReason
            ) {
              await sleepWithAbort(computeUploadRetryDelayMs(smallAttempt), smallController.signal);
              smallAttempt += 1;
              continue;
            }
            break;
          }
        } catch (err) {
          if (isAbortError(err) || rt.abortReason) {
            smallRes = { outcome: 'aborted' };
          } else {
            smallRes = {
              outcome: 'error',
              error: extractErrorMessage(err, 'Upload failed'),
              retryable: false,
            };
          }
        } finally {
          if (rt.controller === smallController) {
            rt.controller = null;
          }
        }

        if (generationRef.current !== runGen) return;

        if (smallRes.outcome === 'complete') {
          progressRef.current[item.key] = {
            loaded: item.file.size,
            total: item.file.size,
            status: 'complete',
          };
          flushProgressImmediate();
          recordDirtyPool(item.poolId, item.targetPath, false);
        } else if (smallRes.outcome === 'aborted') {
          if (rt.abortReason === 'pause') {
            progressRef.current[item.key] = {
              loaded: 0,
              total: item.file.size,
              status: 'paused',
            };
            flushProgressImmediate();
          } else if (rt.abortReason === 'cancel') {
            progressRef.current[item.key] = {
              loaded: 0,
              total: item.file.size,
              status: 'cancelled',
            };
            flushProgressImmediate();
          }
        } else {
          progressRef.current[item.key] = {
            loaded: 0,
            total: item.file.size,
            status: 'error',
            error: smallRes.error,
          };
          flushProgressImmediate();
        }
      } finally {
        activeWorkersRef.current.delete(item.key);
        activePerAccountRef.current.set(
          bucketKey,
          Math.max(0, (activePerAccountRef.current.get(bucketKey) ?? 1) - 1)
        );
        if (generationRef.current === runGen) {
          pumpWorkersRef.current();
          void flushDirtyPoolsAndCheckSettlement(runGen);
        }
      }
    },
    [
      flushDirtyPoolsAndCheckSettlement,
      flushProgressImmediate,
      getOrCreateRuntime,
      recordDirtyPool,
      runChunkedItem,
      scheduleProgressFlush,
    ]
  );

  const pumpWorkers = useCallback(() => {
    if (suspendedForHiddenRef.current) return;
    const runGen = generationRef.current;
    while (activeWorkersRef.current.size < MAX_CONCURRENT_UPLOADS) {
      const accountBuckets = new Map<string, CommittedUploadItem[]>();
      for (const item of itemsRef.current) {
        if (activeWorkersRef.current.has(item.key)) continue;
        if (progressRef.current[item.key]?.status !== 'queued') continue;
        const bucketKey = item.targetAccountId || '__auto__';
        let list = accountBuckets.get(bucketKey);
        if (!list) {
          list = [];
          accountBuckets.set(bucketKey, list);
        }
        list.push(item);
      }

      const bucketKeys = Array.from(accountBuckets.keys());
      if (bucketKeys.length === 0) break;

      let bestKey: string | null = null;
      let bestActive = Infinity;
      const startIdx = roundRobinCursorRef.current % bucketKeys.length;

      for (let offset = 0; offset < bucketKeys.length; offset++) {
        const idx = (startIdx + offset) % bucketKeys.length;
        const k = bucketKeys[idx];
        const active = activePerAccountRef.current.get(k) ?? 0;
        if (active < bestActive) {
          bestActive = active;
          bestKey = k;
          if (active === 0) break;
        }
      }

      if (!bestKey) break;
      roundRobinCursorRef.current = (bucketKeys.indexOf(bestKey) + 1) % bucketKeys.length;
      const nextItem = accountBuckets.get(bestKey)![0];
      activeWorkersRef.current.add(nextItem.key);
      activePerAccountRef.current.set(bestKey, (activePerAccountRef.current.get(bestKey) ?? 0) + 1);
      progressRef.current[nextItem.key] = {
        loaded: runtimeRef.current.get(nextItem.key)?.confirmedOffset ?? 0,
        total: nextItem.file.size,
        status: 'uploading',
        jobId: runtimeRef.current.get(nextItem.key)?.jobId,
      };
      flushProgressImmediate();
      void runSingleItem(nextItem, bestKey, runGen);
    }
  }, [flushProgressImmediate, runSingleItem]);

  pumpWorkersRef.current = pumpWorkers;

  const pumpEmptyFolders = useCallback(async () => {
    if (emptyFolderRunActiveRef.current || suspendedForHiddenRef.current) return;
    const runGen = generationRef.current;
    emptyFolderRunActiveRef.current = true;
    emptyFolderAbortRef.current = false;
    setIsCreatingEmptyFolders(true);

    try {
      while (true) {
        if (emptyFolderAbortRef.current || suspendedForHiddenRef.current || generationRef.current !== runGen) break;
        const nextFolder = emptyFoldersRef.current.find((f) => f.status === 'queued');
        if (!nextFolder) break;

        emptyFoldersRef.current = emptyFoldersRef.current.map((f) =>
          f.key === nextFolder.key ? { ...f, status: 'creating', error: undefined } : f
        );
        setEmptyFolders(emptyFoldersRef.current);

        try {
          const name = nextFolder.folderPath.split('/').filter(Boolean).pop() || nextFolder.folderPath;
          const res = await client.api.folders.$post({
            json: {
              virtualPath: nextFolder.folderPath,
              name,
              poolId: nextFolder.poolId,
            },
          });
          if (generationRef.current !== runGen) return;

          if (res.ok) {
            emptyFoldersRef.current = emptyFoldersRef.current.map((f) =>
              f.key === nextFolder.key ? { ...f, status: 'complete', error: undefined } : f
            );
            recordDirtyPool(nextFolder.poolId, nextFolder.targetPath, true);
          } else {
            const fallbackMsg = `Failed to create folder "${nextFolder.folderPath}" (${res.status})`;
            const errData: unknown = await res.json().catch(() => null);
            const errCode: string | null =
              errData && typeof errData === 'object' && 'code' in errData && typeof errData.code === 'string'
                ? errData.code
                : null;
            if (res.status === 409 && errCode === 'FOLDER_EXISTS') {
              emptyFoldersRef.current = emptyFoldersRef.current.map((f) =>
                f.key === nextFolder.key ? { ...f, status: 'complete', error: undefined } : f
              );
              recordDirtyPool(nextFolder.poolId, nextFolder.targetPath, true);
            } else {
              const msg = extractErrorMessage(errData, fallbackMsg);
              emptyFoldersRef.current = emptyFoldersRef.current.map((f) =>
                f.key === nextFolder.key ? { ...f, status: 'error', error: msg } : f
              );
            }
          }
        } catch (err) {
          if (generationRef.current !== runGen) return;
          const msg = extractErrorMessage(err, `Failed to create folder "${nextFolder.folderPath}"`);
          emptyFoldersRef.current = emptyFoldersRef.current.map((f) =>
            f.key === nextFolder.key ? { ...f, status: 'error', error: msg } : f
          );
        }

        setEmptyFolders(emptyFoldersRef.current);
      }
    } finally {
      emptyFolderRunActiveRef.current = false;
      setIsCreatingEmptyFolders(false);
      if (generationRef.current === runGen) {
        void flushDirtyPoolsAndCheckSettlement(runGen);
      }
    }
  }, [flushDirtyPoolsAndCheckSettlement, recordDirtyPool]);

  const enqueueBatch = useCallback(
    (newItems: CommittedUploadItem[], newEmptyFolders: CommittedEmptyFolderTask[]) => {
      if (newItems.length === 0 && newEmptyFolders.length === 0) return;

      if (newItems.length > 0) {
        const nextItems = [...itemsRef.current, ...newItems];
        itemsRef.current = nextItems;
        setItems(nextItems);
        const nextProgress = { ...progressRef.current };
        for (const item of newItems) {
          nextProgress[item.key] = {
            loaded: 0,
            total: item.file.size,
            status: 'queued',
          };
          getOrCreateRuntime(item.key);
        }
        progressRef.current = nextProgress;
        flushProgressImmediate();
      }

      if (newEmptyFolders.length > 0) {
        const nextFolders = [...emptyFoldersRef.current, ...newEmptyFolders];
        emptyFoldersRef.current = nextFolders;
        setEmptyFolders(nextFolders);
      }

      if (newItems.length > 0) {
        pumpWorkers();
      }
      if (newEmptyFolders.length > 0) {
        void pumpEmptyFolders();
      }
    },
    [flushProgressImmediate, getOrCreateRuntime, pumpEmptyFolders, pumpWorkers]
  );

  const pauseItem = useCallback(
    (key: string) => {
      const entry = progressRef.current[key];
      if (!entry) return;
      if (entry.status === 'queued') {
        const rt = getOrCreateRuntime(key);
        progressRef.current[key] = {
          loaded: rt.confirmedOffset,
          total: entry.total,
          status: 'paused',
          jobId: rt.jobId,
        };
        flushProgressImmediate();
        return;
      }
      if (entry.status === 'uploading') {
        const rt = getOrCreateRuntime(key);
        rt.abortReason = 'pause';
        if (!__DEMO_MODE__ && (rt.jobId || entry.total > SMALL_UPLOAD_FAST_PATH_BYTES)) {
          progressRef.current[key] = {
            loaded: rt.confirmedOffset,
            total: entry.total,
            status: 'pausing',
            jobId: rt.jobId,
          };
          flushProgressImmediate();
        }
        abortRuntimeHandles(rt);
      }
    },
    [abortRuntimeHandles, flushProgressImmediate, getOrCreateRuntime]
  );

  const resumeItem = useCallback(
    (key: string) => {
      const entry = progressRef.current[key];
      if (!entry || entry.status !== 'paused') return;
      const rt = getOrCreateRuntime(key);
      rt.abortReason = undefined;
      progressRef.current[key] = {
        loaded: rt.confirmedOffset,
        total: entry.total,
        status: 'queued',
        jobId: rt.jobId,
      };
      flushProgressImmediate();
      pumpWorkers();
    },
    [flushProgressImmediate, getOrCreateRuntime, pumpWorkers]
  );

  const cancelItem = useCallback(
    (key: string) => {
      const entry = progressRef.current[key];
      if (!entry) return;
      if (
        entry.status !== 'queued' &&
        entry.status !== 'uploading' &&
        entry.status !== 'pausing' &&
        entry.status !== 'paused'
      ) {
        return;
      }
      const rt = getOrCreateRuntime(key);
      rt.abortReason = 'cancel';
      const jobToCancel = rt.jobId;
      rt.jobId = undefined;
      rt.confirmedOffset = 0;
      rt.needsLocalMd5 = false;
      abortRuntimeHandles(rt);
      if (jobToCancel) {
        void cancelServerUploadJob(jobToCancel);
      }
      progressRef.current[key] = {
        loaded: 0,
        total: entry.total,
        status: 'cancelled',
      };
      flushProgressImmediate();
      pumpWorkers();
    },
    [abortRuntimeHandles, flushProgressImmediate, getOrCreateRuntime, pumpWorkers]
  );

  const retryItem = useCallback(
    (key: string) => {
      const entry = progressRef.current[key];
      if (!entry || (entry.status !== 'error' && entry.status !== 'cancelled')) return;
      const rt = getOrCreateRuntime(key);
      rt.abortReason = undefined;
      if (entry.status === 'cancelled') {
        rt.jobId = undefined;
        rt.confirmedOffset = 0;
        rt.needsLocalMd5 = false;
      }
      progressRef.current[key] = {
        loaded: rt.confirmedOffset,
        total: entry.total,
        status: 'queued',
        jobId: rt.jobId,
      };
      flushProgressImmediate();
      pumpWorkers();
    },
    [flushProgressImmediate, getOrCreateRuntime, pumpWorkers]
  );

  const dismissItem = useCallback(
    (key: string) => {
      const entry = progressRef.current[key];
      if (
        entry &&
        (entry.status === 'queued' ||
          entry.status === 'uploading' ||
          entry.status === 'pausing' ||
          entry.status === 'paused')
      ) {
        return;
      }
      const rt = runtimeRef.current.get(key);
      if (rt?.jobId) {
        void cancelServerUploadJob(rt.jobId);
      }
      runtimeRef.current.delete(key);
      const nextProgress = { ...progressRef.current };
      delete nextProgress[key];
      progressRef.current = nextProgress;
      const nextItems = itemsRef.current.filter((it) => it.key !== key);
      itemsRef.current = nextItems;
      setItems(nextItems);
      flushProgressImmediate();
    },
    [flushProgressImmediate]
  );

  const pauseAll = useCallback(() => {
    emptyFolderAbortRef.current = true;
    for (const item of itemsRef.current) {
      const st = progressRef.current[item.key]?.status;
      if (st === 'queued' || st === 'uploading') {
        pauseItem(item.key);
      }
    }
  }, [pauseItem]);

  const resumeAll = useCallback(() => {
    let resumedAny = false;
    for (const item of itemsRef.current) {
      const entry = progressRef.current[item.key];
      if (entry?.status === 'paused') {
        const rt = getOrCreateRuntime(item.key);
        rt.abortReason = undefined;
        progressRef.current[item.key] = {
          loaded: rt.confirmedOffset,
          total: entry.total,
          status: 'queued',
          jobId: rt.jobId,
        };
        resumedAny = true;
      }
    }
    if (resumedAny) {
      flushProgressImmediate();
      pumpWorkers();
    }
    if (emptyFoldersRef.current.some((f) => f.status === 'queued')) {
      void pumpEmptyFolders();
    }
  }, [flushProgressImmediate, getOrCreateRuntime, pumpEmptyFolders, pumpWorkers]);

  const cancelAll = useCallback(() => {
    emptyFolderAbortRef.current = true;
    let cancelledFolders = false;
    emptyFoldersRef.current = emptyFoldersRef.current.map((f) => {
      if (f.status === 'queued' || f.status === 'creating') {
        cancelledFolders = true;
        return { ...f, status: 'cancelled', error: undefined };
      }
      return f;
    });
    if (cancelledFolders) {
      setEmptyFolders(emptyFoldersRef.current);
    }

    for (const item of itemsRef.current) {
      const st = progressRef.current[item.key]?.status;
      if (st === 'queued' || st === 'uploading' || st === 'pausing' || st === 'paused') {
        cancelItem(item.key);
      }
    }
  }, [cancelItem]);

  const retryFailed = useCallback(() => {
    let retriedFiles = false;
    for (const item of itemsRef.current) {
      const entry = progressRef.current[item.key];
      if (entry?.status === 'error') {
        const rt = getOrCreateRuntime(item.key);
        rt.abortReason = undefined;
        progressRef.current[item.key] = {
          loaded: rt.confirmedOffset,
          total: entry.total,
          status: 'queued',
          jobId: rt.jobId,
        };
        retriedFiles = true;
      }
    }
    if (retriedFiles) {
      flushProgressImmediate();
      pumpWorkers();
    }

    let retriedFolders = false;
    emptyFoldersRef.current = emptyFoldersRef.current.map((f) => {
      if (f.status === 'error') {
        retriedFolders = true;
        return { ...f, status: 'queued', error: undefined };
      }
      return f;
    });
    if (retriedFolders) {
      setEmptyFolders(emptyFoldersRef.current);
      void pumpEmptyFolders();
    }
  }, [flushProgressImmediate, getOrCreateRuntime, pumpEmptyFolders, pumpWorkers]);

  const retryCancelled = useCallback(() => {
    let retriedFiles = false;
    for (const item of itemsRef.current) {
      const entry = progressRef.current[item.key];
      if (entry?.status === 'cancelled') {
        const rt = getOrCreateRuntime(item.key);
        rt.abortReason = undefined;
        rt.jobId = undefined;
        rt.confirmedOffset = 0;
        rt.needsLocalMd5 = false;
        progressRef.current[item.key] = {
          loaded: 0,
          total: entry.total,
          status: 'queued',
        };
        retriedFiles = true;
      }
    }
    if (retriedFiles) {
      flushProgressImmediate();
      pumpWorkers();
    }

    let retriedFolders = false;
    emptyFoldersRef.current = emptyFoldersRef.current.map((f) => {
      if (f.status === 'cancelled') {
        retriedFolders = true;
        return { ...f, status: 'queued', error: undefined };
      }
      return f;
    });
    if (retriedFolders) {
      setEmptyFolders(emptyFoldersRef.current);
      void pumpEmptyFolders();
    }
  }, [flushProgressImmediate, getOrCreateRuntime, pumpEmptyFolders, pumpWorkers]);

  const clearTerminal = useCallback(() => {
    const hasActiveOrPaused = itemsRef.current.some((it) => {
      const st = progressRef.current[it.key]?.status;
      return st === 'queued' || st === 'uploading' || st === 'pausing' || st === 'paused';
    }) || emptyFoldersRef.current.some((f) => f.status === 'queued' || f.status === 'creating');
    if (hasActiveOrPaused) return;

    for (const rt of runtimeRef.current.values()) {
      if (rt.jobId) {
        void cancelServerUploadJob(rt.jobId);
      }
    }
    runtimeRef.current.clear();
    itemsRef.current = [];
    emptyFoldersRef.current = [];
    progressRef.current = {};
    dirtyPoolsRef.current.clear();
    setItems([]);
    setEmptyFolders([]);
    flushProgressImmediate();
  }, [flushProgressImmediate]);

  const resetAll = useCallback(() => {
    generationRef.current += 1;
    emptyFolderAbortRef.current = true;
    for (const rt of runtimeRef.current.values()) {
      rt.abortReason = 'reset';
      const jobToCancel = rt.jobId;
      rt.jobId = undefined;
      abortRuntimeHandles(rt);
      if (jobToCancel) {
        void cancelServerUploadJob(jobToCancel);
      }
    }
    runtimeRef.current.clear();
    activeWorkersRef.current.clear();
    activePerAccountRef.current.clear();
    dirtyPoolsRef.current.clear();
    itemsRef.current = [];
    emptyFoldersRef.current = [];
    progressRef.current = {};
    setItems([]);
    setEmptyFolders([]);
    setIsCreatingEmptyFolders(false);
    flushProgressImmediate();
  }, [abortRuntimeHandles, flushProgressImmediate]);

  useEffect(() => {
    const wasSuspended = prevSuspendedForHiddenRef.current;
    prevSuspendedForHiddenRef.current = suspendedForHidden;
    if (!wasSuspended && suspendedForHidden) {
      pauseAll();
    }
  }, [pauseAll, suspendedForHidden]);

  useEffect(() => {
    const runtimes = runtimeRef.current;
    return () => {
      generationRef.current += 1;
      emptyFolderAbortRef.current = true;
      for (const [key, rt] of runtimes.entries()) {
        const activeJobId = rt.jobId;
        const status = progressRef.current[key]?.status;
        rt.abortReason = 'reset';
        abortRuntimeHandles(rt);
        if (
          !__DEMO_MODE__ &&
          activeJobId &&
          (status === 'uploading' || status === 'queued' || status === 'pausing')
        ) {
          pauseServerUploadJobKeepalive(activeJobId);
        }
      }
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [abortRuntimeHandles]);

  return {
    items,
    emptyFolders,
    fileProgress,
    isCreatingEmptyFolders,
    enqueueBatch,
    pauseItem,
    resumeItem,
    cancelItem,
    retryItem,
    dismissItem,
    pauseAll,
    resumeAll,
    cancelAll,
    retryFailed,
    retryCancelled,
    clearTerminal,
    resetAll,
  };
}

export type UseUploadRunnerResult = ReturnType<typeof useUploadRunner>;
