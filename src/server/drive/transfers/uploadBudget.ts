import type crypto from 'node:crypto';
import { MAX_IN_FLIGHT_RAM_BYTES } from '../../../shared/storageLimits.js';
import type { CapacityRelease } from '../../storage/index.js';
import { UploadValidationError } from '../core/errors.js';
import {
  getInFlightUploadPathsSnapshot,
  releaseInFlightUploadPath,
  resetInFlightUploadPathsForTests,
} from '../core/localIndex.js';

const MAX_AGGREGATE_IN_FLIGHT_CHUNK_BYTES = MAX_IN_FLIGHT_RAM_BYTES;

export interface ActiveHashTracker {
  hash: crypto.Hash;
  nextOffset: number;
  lastCompletedMd5?: string;
}

export interface ActiveUploadReservation {
  releaseCapacity: CapacityRelease;
  poolId: number;
  virtualPath: string;
  inFlightKey: string;
  token: string;
}

export interface ResumableUploadDebugSnapshot {
  inFlightUploadPaths: string[];
  inFlightChunkBytesTotal: number;
  chunkBudgetWaiterCount: number;
  activeUploadReservations: Record<string, string>;
  activeHashJobIds: string[];
}

const activeUploadHashes = new Map<string, ActiveHashTracker>();
const activeUploadReservations = new Map<string, ActiveUploadReservation>();
const activeUploadChunkControllers = new Map<string, AbortController>();
const jobChunkChains = new Map<string, Promise<unknown>>();

let inFlightChunkBytesTotal = 0;
const chunkBudgetWaiters: Array<{
  bytes: number;
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup?: () => void;
}> = [];

export function getActiveUploadHash(jobId: string): ActiveHashTracker | undefined {
  return activeUploadHashes.get(jobId);
}

export function setActiveUploadHash(jobId: string, tracker: ActiveHashTracker): void {
  activeUploadHashes.set(jobId, tracker);
}

export function deleteActiveUploadHash(jobId: string): void {
  activeUploadHashes.delete(jobId);
}

export function hasActiveUploadReservation(jobId: string): boolean {
  return activeUploadReservations.has(jobId);
}

export function accountForLoggedUploadBytes(jobId: string, loggedBytes: number): void {
  activeUploadReservations.get(jobId)?.releaseCapacity.accountForLoggedBytes(loggedBytes);
}

export function setActiveUploadReservation(jobId: string, reservation: ActiveUploadReservation): void {
  activeUploadReservations.set(jobId, reservation);
}

export function registerActiveUploadChunk(jobId: string): AbortController {
  activeUploadChunkControllers.get(jobId)?.abort();
  const controller = new AbortController();
  activeUploadChunkControllers.set(jobId, controller);
  return controller;
}

export function clearActiveUploadChunk(jobId: string, controller: AbortController): void {
  if (activeUploadChunkControllers.get(jobId) === controller) {
    activeUploadChunkControllers.delete(jobId);
  }
}

export function abortActiveUploadChunk(jobId: string): void {
  const controller = activeUploadChunkControllers.get(jobId);
  if (!controller) {
    return;
  }
  activeUploadChunkControllers.delete(jobId);
  controller.abort();
}

export function releaseUploadJobResources(jobId: string): void {
  abortActiveUploadChunk(jobId);
  activeUploadHashes.delete(jobId);
  const res = activeUploadReservations.get(jobId);
  if (res) {
    activeUploadReservations.delete(jobId);
    res.releaseCapacity();
    releaseInFlightUploadPath(res.poolId, res.virtualPath, res.token);
  }
}

export function getResumableUploadDebugSnapshot(): ResumableUploadDebugSnapshot {
  const reservations: Record<string, string> = {};
  for (const [jobId, entry] of activeUploadReservations) {
    reservations[jobId] = entry.inFlightKey;
  }
  return {
    inFlightUploadPaths: getInFlightUploadPathsSnapshot(),
    inFlightChunkBytesTotal,
    chunkBudgetWaiterCount: chunkBudgetWaiters.length,
    activeUploadReservations: reservations,
    activeHashJobIds: Array.from(activeUploadHashes.keys()).sort(),
  };
}

export function resetResumableUploadStateForTests(): void {
  for (const controller of activeUploadChunkControllers.values()) {
    try {
      controller.abort();
    } catch {
    }
  }
  activeUploadChunkControllers.clear();
  for (const res of activeUploadReservations.values()) {
    try {
      res.releaseCapacity();
    } catch {
    }
  }
  activeUploadReservations.clear();
  activeUploadHashes.clear();
  resetInFlightUploadPathsForTests();
  jobChunkChains.clear();
  inFlightChunkBytesTotal = 0;

  const pendingWaiters = chunkBudgetWaiters.splice(0, chunkBudgetWaiters.length);
  for (const waiter of pendingWaiters) {
    waiter.cleanup?.();
    waiter.reject(new Error('Resumable upload state reset for tests'));
  }
}

function drainChunkBudgetWaiters(): void {
  while (chunkBudgetWaiters.length > 0) {
    const next = chunkBudgetWaiters[0];
    if (inFlightChunkBytesTotal + next.bytes > MAX_AGGREGATE_IN_FLIGHT_CHUNK_BYTES) {
      break;
    }
    chunkBudgetWaiters.shift();
    inFlightChunkBytesTotal += next.bytes;
    next.cleanup?.();
    next.resolve();
  }
}

export async function acquireChunkMemoryBudget(chunkBytes: number, signal?: AbortSignal): Promise<() => void> {
  if (chunkBytes <= 0) {
    return () => {};
  }
  if (chunkBytes > MAX_AGGREGATE_IN_FLIGHT_CHUNK_BYTES) {
    throw new UploadValidationError(
      `Chunk size (${chunkBytes} bytes) exceeds aggregate in-flight limit (${MAX_AGGREGATE_IN_FLIGHT_CHUNK_BYTES} bytes)`
    );
  }
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Upload chunk aborted');
  }

  if (
    chunkBudgetWaiters.length === 0 &&
    inFlightChunkBytesTotal + chunkBytes <= MAX_AGGREGATE_IN_FLIGHT_CHUNK_BYTES
  ) {
    inFlightChunkBytesTotal += chunkBytes;
  } else {
    await new Promise<void>((resolve, reject) => {
      const waiter: (typeof chunkBudgetWaiters)[number] = {
        bytes: chunkBytes,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          const idx = chunkBudgetWaiters.indexOf(waiter);
          if (idx !== -1) {
            chunkBudgetWaiters.splice(idx, 1);
            drainChunkBudgetWaiters();
          }
          reject(signal.reason ?? new Error('Upload chunk aborted while waiting for memory budget'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      chunkBudgetWaiters.push(waiter);
    });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightChunkBytesTotal = Math.max(0, inFlightChunkBytesTotal - chunkBytes);
    drainChunkBudgetWaiters();
  };
}

export function serializeJobChunk<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = jobChunkChains.get(jobId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  jobChunkChains.set(jobId, tail);
  tail.finally(() => {
    if (jobChunkChains.get(jobId) === tail) {
      jobChunkChains.delete(jobId);
    }
  });
  return next;
}
