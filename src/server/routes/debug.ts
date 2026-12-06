import fs from 'node:fs';
import { Hono } from 'hono';
import {
  dbPath,
  getPoolRevisionsSnapshot,
  journalMode,
  resetPoolRevisionsForTests,
  sqlite,
} from '../db/index.js';
import { readWriterLock } from '../lock.js';
import { resolveWriterLockPath } from '../paths.js';
import {
  getInFlightAccountReservationsSnapshot,
  resetInFlightAccountReservationsForTests,
} from '../storage/placement.js';
import {
  getDbTotalChanges,
  getOverviewCacheDebugSnapshot,
  resetQuotaStateForTests,
} from '../storage/quota.js';
import {
  getDriveDebugState,
  type DriveDebugState,
} from '../drive/debugState.js';
import {
  getActiveInstanceLeaseSnapshot,
  resetActiveInstanceLeaseForTests,
} from './instance.js';

export interface DebugStateResponse {
  serverCore: {
    inFlightAccountReservations: Record<string, number>;
    overviewCache: Array<{ key: string; dbVersion: number; cachedAtMs: number; earliestExpiryMs: number }>;
    poolRevisions: Record<number, number>;
    activeInstanceLease: { instanceId: string; ownerKind: 'browser' | 'electron'; expiresAtMs: number } | null;
    writerLock: Record<string, unknown> | null;
    sqlite: { userVersion: number; journalMode: string; totalChanges: number; walBytes: number };
  };
  drive: DriveDebugState;
}

function readWalBytes(): number {
  if (dbPath === ':memory:') {
    return 0;
  }
  try {
    return fs.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

export function buildDebugState(): DebugStateResponse {
  const lock = readWriterLock(resolveWriterLockPath());

  return {
    serverCore: {
      inFlightAccountReservations: getInFlightAccountReservationsSnapshot(),
      overviewCache: getOverviewCacheDebugSnapshot(),
      poolRevisions: getPoolRevisionsSnapshot(),
      activeInstanceLease: getActiveInstanceLeaseSnapshot(),
      writerLock: lock ? { ...lock } : null,
      sqlite: {
        userVersion: Number(sqlite.pragma('user_version', { simple: true }) ?? 0),
        journalMode,
        totalChanges: getDbTotalChanges(),
        walBytes: readWalBytes(),
      },
    },
    drive: getDriveDebugState(),
  };
}

export function resetServerCoreStateForTests(): void {
  resetPoolRevisionsForTests();
  resetQuotaStateForTests();
  resetInFlightAccountReservationsForTests();
  resetActiveInstanceLeaseForTests();
}

const router = new Hono().get('/api/debug/state', (c) => {
  return c.json(buildDebugState());
});

export default router;
