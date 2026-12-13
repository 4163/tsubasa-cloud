import { useEffect, useState } from 'react';
import { client } from '../api.js';
import { stripOAuthSearchParams } from '../utils/workspaceHelpers.js';

export type TabLockStatus = 'checking' | 'active' | 'blocked';
export type TabOwnerKind = 'browser' | 'electron';

export interface TabLockState {
  status: TabLockStatus;
  ownerKind: TabOwnerKind;
  authCompleted: AuthCompletedPayload | null;
}

export interface AuthCompletedPayload {
  account?: string;
  poolId?: number;
  conflicts?: number;
  seq?: number;
}

export interface TabLockDebugState {
  status: TabLockStatus;
  ownerKind: TabOwnerKind;
  authCompleted: AuthCompletedPayload | null;
  started: boolean;
  lastSeenAuthSeq: number;
}

export interface AuthSeqTracker {
  lastSeenAuthSeq: number;
}

const LOCK_NAME = 'tsubasa-active-tab-lock';
const CHANNEL_NAME = 'tsubasa-instance-channel';
const STORAGE_LEASE_KEY = 'tsubasa-active-instance-lock';
const SESSION_INSTANCE_KEY = 'tsubasa-tab-instance-id';
const LEASE_TTL_MS = 15_000;
const LEASE_HEARTBEAT_MS = 5_000;
const PROBE_TIMEOUT_MS = 150;
const SINGLETON_KEY = Symbol.for('tsubasa.tabLockSingleton');

interface InstanceMessage {
  type: 'PING' | 'PONG' | 'AUTH_COMPLETED';
  instanceId?: string;
  ownerKind?: TabOwnerKind;
  account?: string;
  poolId?: number;
  conflicts?: number;
  seq?: number;
}

interface StoredLease {
  instanceId: string;
  ownerKind: TabOwnerKind;
  updatedAt: number;
}

interface TabLockSingleton {
  state: TabLockState;
  started: boolean;
  authSeq: AuthSeqTracker;
  teardown: (() => void) | null;
  listeners: Set<(next: TabLockState) => void>;
  authListeners: Set<(payload: AuthCompletedPayload) => void>;
}

function normalizeAuthSeq(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

export function createAuthSeqTracker(initialSeq = 0): AuthSeqTracker {
  return { lastSeenAuthSeq: normalizeAuthSeq(initialSeq) ?? 0 };
}

export function parseLastAuthCompleted(raw: unknown): AuthCompletedPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const seq = normalizeAuthSeq(candidate.seq);
  if (seq === undefined) return null;

  const account =
    typeof candidate.account === 'string' && candidate.account.length > 0
      ? candidate.account
      : undefined;
  const poolId =
    typeof candidate.poolId === 'number' && Number.isFinite(candidate.poolId) && candidate.poolId > 0
      ? candidate.poolId
      : undefined;
  const conflicts =
    typeof candidate.conflicts === 'number' &&
    Number.isFinite(candidate.conflicts) &&
    candidate.conflicts >= 0
      ? candidate.conflicts
      : 0;

  return { seq, account, poolId, conflicts };
}

export function snapshotAuthSeq(
  tracker: AuthSeqTracker,
  lastAuthCompleted: AuthCompletedPayload | null
): number {
  const seq = normalizeAuthSeq(lastAuthCompleted?.seq);
  if (seq !== undefined && seq > tracker.lastSeenAuthSeq) {
    tracker.lastSeenAuthSeq = seq;
  }
  return tracker.lastSeenAuthSeq;
}

export function acceptAuthCompleted(
  tracker: AuthSeqTracker,
  payload: AuthCompletedPayload
): AuthCompletedPayload | null {
  const seq = normalizeAuthSeq(payload.seq);
  if (seq !== undefined) {
    if (seq <= tracker.lastSeenAuthSeq) {
      return null;
    }
    tracker.lastSeenAuthSeq = seq;
    return {
      account: payload.account,
      poolId: payload.poolId,
      conflicts: payload.conflicts,
      seq,
    };
  }
  return {
    account: payload.account,
    poolId: payload.poolId,
    conflicts: payload.conflicts,
  };
}

export function shouldTriggerVisibilityHeartbeat(params: {
  visibilityState: string;
  isUnloading: boolean;
  status: TabLockStatus;
}): boolean {
  return params.visibilityState === 'visible' && !params.isUnloading && params.status === 'active';
}

export interface AuthCompletedCoordinator {
  getLastSeenAuthSeq(): number;
  handleClaimResponse(rawLastAuthCompleted: unknown): number;
  handleHeartbeatResponse(rawLastAuthCompleted: unknown): AuthCompletedPayload | null;
  handleIncomingAuthEvent(payload: AuthCompletedPayload): AuthCompletedPayload | null;
  handleVisibilityChange(
    params: { visibilityState: string; isUnloading: boolean; status: TabLockStatus },
    triggerHeartbeat: () => void
  ): boolean;
}

export function createAuthCompletedCoordinator(
  onEmit: (payload: AuthCompletedPayload) => void,
  tracker: AuthSeqTracker = createAuthSeqTracker()
): AuthCompletedCoordinator {
  const emitIfFresh = (payload: AuthCompletedPayload | null): AuthCompletedPayload | null => {
    if (!payload) return null;
    const accepted = acceptAuthCompleted(tracker, payload);
    if (!accepted) return null;
    onEmit(accepted);
    return accepted;
  };

  return {
    getLastSeenAuthSeq: () => tracker.lastSeenAuthSeq,
    handleClaimResponse: (rawLastAuthCompleted: unknown) =>
      snapshotAuthSeq(tracker, parseLastAuthCompleted(rawLastAuthCompleted)),
    handleHeartbeatResponse: (rawLastAuthCompleted: unknown) =>
      emitIfFresh(parseLastAuthCompleted(rawLastAuthCompleted)),
    handleIncomingAuthEvent: (payload: AuthCompletedPayload) => emitIfFresh(payload),
    handleVisibilityChange: (params, triggerHeartbeat) => {
      if (!shouldTriggerVisibilityHeartbeat(params)) {
        return false;
      }
      triggerHeartbeat();
      return true;
    },
  };
}

function getCurrentOwnerKind(): TabOwnerKind {
  return typeof window !== 'undefined' && window.tsubasaDesktop?.isElectron === true
    ? 'electron'
    : 'browser';
}

function createInstanceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStoredLease(): StoredLease | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_LEASE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLease>;
    if (
      typeof parsed.instanceId === 'string' &&
      (parsed.ownerKind === 'browser' || parsed.ownerKind === 'electron') &&
      typeof parsed.updatedAt === 'number'
    ) {
      return {
        instanceId: parsed.instanceId,
        ownerKind: parsed.ownerKind,
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    // Ignore malformed or inaccessible storage entries.
  }
  return null;
}

function writeStoredLease(instanceId: string): void {
  try {
    const lease: StoredLease = {
      instanceId,
      ownerKind: getCurrentOwnerKind(),
      updatedAt: Date.now(),
    };
    window.localStorage.setItem(STORAGE_LEASE_KEY, JSON.stringify(lease));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function releaseStoredLease(instanceId: string): void {
  try {
    const current = readStoredLease();
    if (current && current.instanceId === instanceId) {
      window.localStorage.removeItem(STORAGE_LEASE_KEY);
    }
  } catch {
    // Ignore storage errors during teardown.
  }
}

function notifyAuthCompletedIfNeeded(): AuthCompletedPayload | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  if (params.get('auth') !== 'success') return null;

  const account = params.get('account') || undefined;
  const rawPoolId = Number(params.get('poolId'));
  const poolId = Number.isFinite(rawPoolId) && rawPoolId > 0 ? rawPoolId : undefined;
  const rawConflicts = Number(params.get('conflicts') || '0');
  const conflicts = Number.isFinite(rawConflicts) && rawConflicts > 0 ? rawConflicts : 0;

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      const payload: InstanceMessage = {
        type: 'AUTH_COMPLETED',
        account,
        poolId,
        conflicts,
      };
      channel.postMessage(payload);
      channel.close();
    } catch {
      // Ignore BroadcastChannel errors in restricted contexts.
    }
  }

  stripOAuthSearchParams();
  return { account, poolId, conflicts };
}

function getSingleton(): TabLockSingleton {
  const host = globalThis as Record<symbol, TabLockSingleton | undefined>;
  let singleton = host[SINGLETON_KEY];
  if (!singleton) {
    singleton = {
      state: { status: 'checking', ownerKind: getCurrentOwnerKind(), authCompleted: null },
      started: false,
      authSeq: createAuthSeqTracker(),
      teardown: null,
      listeners: new Set(),
      authListeners: new Set(),
    };
    host[SINGLETON_KEY] = singleton;
  }
  return singleton;
}

function publishState(singleton: TabLockSingleton, next: TabLockState): void {
  if (
    singleton.state.status === next.status &&
    singleton.state.ownerKind === next.ownerKind &&
    singleton.state.authCompleted === next.authCompleted
  ) {
    return;
  }
  singleton.state = next;
  for (const listener of singleton.listeners) {
    listener(next);
  }
}

function readSessionInstanceId(): string | undefined {
  try {
    const value = window.sessionStorage.getItem(SESSION_INSTANCE_KEY);
    return value && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function writeSessionInstanceId(instanceId: string): void {
  try {
    window.sessionStorage.setItem(SESSION_INSTANCE_KEY, instanceId);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function clearSessionInstanceId(instanceId: string): void {
  try {
    if (window.sessionStorage.getItem(SESSION_INSTANCE_KEY) === instanceId) {
      window.sessionStorage.removeItem(SESSION_INSTANCE_KEY);
    }
  } catch {
    // Ignore storage errors during teardown.
  }
}

function sendServerRelease(instanceId: string): void {
  // Use sendBeacon or keepalive fetch because standard RPC requests can be cancelled during pagehide teardown.
  const releaseUrl = client.api.instance.release.$path();
  const payload = JSON.stringify({ instanceId });
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    const sent = navigator.sendBeacon(
      releaseUrl,
      new Blob([payload], { type: 'application/json' })
    );
    if (sent) return;
  }
  void fetch(releaseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    keepalive: true,
  }).catch(() => {
    // Ignore teardown network errors.
  });
}

function parseOwnerKind(raw: unknown): TabOwnerKind {
  return raw === 'electron' ? 'electron' : 'browser';
}

function startTabLockOnce(singleton: TabLockSingleton): void {
  if (singleton.started || typeof window === 'undefined') return;
  singleton.started = true;

  const instanceId = createInstanceId();
  const selfOwnerKind = getCurrentOwnerKind();
  let releaseLock: (() => void) | null = null;
  let activeChannel: BroadcastChannel | null = null;
  let unsubscribeDesktopAuth: (() => void) | null = null;
  let heartbeatTimer: number | null = null;
  let serverHeartbeatTimer: number | null = null;
  let probeTimer: number | null = null;
  let serverClaimAttempted = false;
  let heartbeatInFlight = false;
  let isUnloading = false;

  const authCoordinator = createAuthCompletedCoordinator((payload) => {
    for (const listener of singleton.authListeners) {
      listener(payload);
    }
  }, singleton.authSeq);

  const subscribeDesktopAuth = () => {
    if (unsubscribeDesktopAuth || !window.tsubasaDesktop?.onAuthCompleted) return;
    unsubscribeDesktopAuth = window.tsubasaDesktop.onAuthCompleted((payload) => {
      authCoordinator.handleIncomingAuthEvent({
        account: payload.account,
        poolId: payload.poolId,
        conflicts: payload.conflicts,
        seq: payload.seq,
      });
    });
  };

  const teardownDesktopAuth = () => {
    if (unsubscribeDesktopAuth) {
      const unsubscribe = unsubscribeDesktopAuth;
      unsubscribeDesktopAuth = null;
      unsubscribe();
    }
  };

  const closeChannel = () => {
    if (activeChannel) {
      activeChannel.close();
      activeChannel = null;
    }
  };

  const releaseSameBrowserLock = () => {
    closeChannel();
    if (releaseLock) {
      const release = releaseLock;
      releaseLock = null;
      release();
    }
    releaseStoredLease(instanceId);
  };

  const clearTimers = () => {
    if (heartbeatTimer !== null) {
      window.clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (serverHeartbeatTimer !== null) {
      window.clearInterval(serverHeartbeatTimer);
      serverHeartbeatTimer = null;
    }
    if (probeTimer !== null) {
      window.clearTimeout(probeTimer);
      probeTimer = null;
    }
  };

  const transitionToBlocked = (ownerKind: TabOwnerKind = 'browser') => {
    clearTimers();
    releaseSameBrowserLock();
    const authCompleted = notifyAuthCompletedIfNeeded() ?? singleton.state.authCompleted;
    publishState(singleton, { status: 'blocked', ownerKind, authCompleted });
  };

  const openActiveChannel = () => {
    if (typeof BroadcastChannel === 'undefined' || activeChannel) return;
    try {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event: MessageEvent<InstanceMessage>) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'PING') {
          channel.postMessage({
            type: 'PONG',
            instanceId,
            ownerKind: selfOwnerKind,
          } satisfies InstanceMessage);
          return;
        }
        if (msg.type === 'AUTH_COMPLETED') {
          authCoordinator.handleIncomingAuthEvent({
            account: msg.account,
            poolId: msg.poolId,
            conflicts: msg.conflicts,
            seq: msg.seq,
          });
        }
      };
      activeChannel = channel;
    } catch {
      // BroadcastChannel unavailable; lock still holds.
    }
  };

  const sendServerHeartbeat = async () => {
    if (isUnloading || heartbeatInFlight || singleton.state.status !== 'active') return;
    heartbeatInFlight = true;
    try {
      const res = await client.api.instance.heartbeat.$post({
        json: {
          instanceId,
          ownerKind: selfOwnerKind,
        },
      });
      if (res.status === 409) {
        const data = (await res.json().catch(() => null)) as { ownerKind?: unknown } | null;
        clearSessionInstanceId(instanceId);
        transitionToBlocked(parseOwnerKind(data?.ownerKind));
      } else if (res.ok) {
        const data = (await res.json().catch(() => null)) as { lastAuthCompleted?: unknown } | null;
        if (!isUnloading && singleton.state.status === 'active') {
          authCoordinator.handleHeartbeatResponse(data?.lastAuthCompleted);
        }
      }
    } catch {
      // Keep the active UI mounted on transient server restarts; next heartbeat retries.
    } finally {
      heartbeatInFlight = false;
    }
  };

  const startServerHeartbeat = () => {
    if (serverHeartbeatTimer !== null) return;
    serverHeartbeatTimer = window.setInterval(() => {
      void sendServerHeartbeat();
    }, LEASE_HEARTBEAT_MS);
  };

  const activateWithServerLease = async () => {
    if (isUnloading) return;
    const replaceInstanceId = readSessionInstanceId();
    writeSessionInstanceId(instanceId);
    serverClaimAttempted = true;

    try {
      const res = await client.api.instance.claim.$post({
        json: {
          instanceId,
          ownerKind: selfOwnerKind,
          replaceInstanceId,
        },
      });

      if (isUnloading) {
        sendServerRelease(instanceId);
        releaseSameBrowserLock();
        return;
      }

      if (res.status === 409) {
        const data = (await res.json().catch(() => null)) as { ownerKind?: unknown } | null;
        clearSessionInstanceId(instanceId);
        serverClaimAttempted = false;
        transitionToBlocked(parseOwnerKind(data?.ownerKind));
        return;
      }

      if (res.ok) {
        const data = (await res.json().catch(() => null)) as { lastAuthCompleted?: unknown } | null;
        authCoordinator.handleClaimResponse(data?.lastAuthCompleted);
      } else {
        const status = (res as Response).status;
        console.warn(`Instance claim returned HTTP ${status}; falling back to local lock.`);
        serverClaimAttempted = false;
      }
    } catch {
      // Server temporarily unreachable; fall back to local lock and let heartbeat sync when back.
    }

    if (isUnloading) {
      sendServerRelease(instanceId);
      releaseSameBrowserLock();
      return;
    }

    openActiveChannel();
    startServerHeartbeat();
    publishState(singleton, { status: 'active', ownerKind: selfOwnerKind, authCompleted: null });
  };

  const acquireLockAndLease = () => {
    const hasWebLocks =
      typeof navigator !== 'undefined' &&
      typeof navigator.locks?.request === 'function';

    if (hasWebLocks) {
      void navigator.locks
        .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
          if (!lock) {
            transitionToBlocked('browser');
            return;
          }
          if (isUnloading) {
            return;
          }
          const lockPromise = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          openActiveChannel();
          void activateWithServerLease();
          return lockPromise;
        })
        .catch(() => {
          transitionToBlocked('browser');
        });
      return;
    }

    const existingLease = readStoredLease();
    const hasFreshLease =
      existingLease !== null &&
      existingLease.instanceId !== instanceId &&
      Date.now() - existingLease.updatedAt < LEASE_TTL_MS;

    const activateFallback = () => {
      if (isUnloading) return;
      writeStoredLease(instanceId);
      heartbeatTimer = window.setInterval(() => {
        writeStoredLease(instanceId);
      }, LEASE_HEARTBEAT_MS);
      openActiveChannel();
      void activateWithServerLease();
    };

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const probeChannel = new BroadcastChannel(CHANNEL_NAME);
        activeChannel = probeChannel;

        probeChannel.onmessage = (event: MessageEvent<InstanceMessage>) => {
          const msg = event.data;
          if (!msg || msg.type !== 'PONG') return;
          transitionToBlocked(parseOwnerKind(msg.ownerKind));
        };

        probeChannel.postMessage({ type: 'PING', instanceId } satisfies InstanceMessage);

        probeTimer = window.setTimeout(() => {
          probeTimer = null;
          if (hasFreshLease) {
            transitionToBlocked(existingLease.ownerKind);
            return;
          }
          closeChannel();
          activateFallback();
        }, PROBE_TIMEOUT_MS);
      } catch {
        if (hasFreshLease) {
          transitionToBlocked(existingLease.ownerKind);
        } else {
          activateFallback();
        }
      }
    } else if (hasFreshLease) {
      transitionToBlocked(existingLease.ownerKind);
    } else {
      activateFallback();
    }
  };

  // Release the tab and server leases only when the page actually unloads, never on StrictMode cleanup.
  const handlePageHide = () => {
    isUnloading = true;
    clearTimers();
    teardownDesktopAuth();
    releaseSameBrowserLock();
    if (serverClaimAttempted) {
      serverClaimAttempted = false;
      sendServerRelease(instanceId);
    }
  };

  const handleVisibilityChange = () => {
    authCoordinator.handleVisibilityChange(
      {
        visibilityState: document.visibilityState,
        isUnloading,
        status: singleton.state.status,
      },
      () => {
        void sendServerHeartbeat();
      }
    );
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    isUnloading = false;
    heartbeatInFlight = false;
    subscribeDesktopAuth();
    if (singleton.state.status !== 'blocked' && (releaseLock !== null || serverHeartbeatTimer !== null)) {
      void sendServerHeartbeat();
      return;
    }
    acquireLockAndLease();
  };

  window.addEventListener('pagehide', handlePageHide);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', handlePageShow);

  singleton.teardown = () => {
    isUnloading = true;
    clearTimers();
    teardownDesktopAuth();
    releaseSameBrowserLock();
    window.removeEventListener('pagehide', handlePageHide);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('pageshow', handlePageShow);
  };

  subscribeDesktopAuth();
  acquireLockAndLease();
}

export function getTabLockDebugState(): TabLockDebugState {
  const singleton = getSingleton();
  return {
    status: singleton.state.status,
    ownerKind: singleton.state.ownerKind,
    authCompleted: singleton.state.authCompleted ? { ...singleton.state.authCompleted } : null,
    started: singleton.started,
    lastSeenAuthSeq: singleton.authSeq.lastSeenAuthSeq,
  };
}

export function resetTabLockForTests(): void {
  const host = globalThis as Record<symbol, TabLockSingleton | undefined>;
  const singleton = host[SINGLETON_KEY];
  if (!singleton) return;
  singleton.teardown?.();
  singleton.teardown = null;
  singleton.listeners.clear();
  singleton.authListeners.clear();
  singleton.started = false;
  singleton.authSeq.lastSeenAuthSeq = 0;
  singleton.state = {
    status: 'checking',
    ownerKind: getCurrentOwnerKind(),
    authCompleted: null,
  };
  delete host[SINGLETON_KEY];
}

export function subscribeAuthCompleted(
  listener: (payload: AuthCompletedPayload) => void
): () => void {
  const singleton = getSingleton();
  singleton.authListeners.add(listener);
  return () => {
    singleton.authListeners.delete(listener);
  };
}

/**
 * Enforces a single active Tsubasa~ Cloud instance across tabs and browsers sharing the server.
 * Lock acquisition runs once per page lifetime so React StrictMode and HMR do not self-block.
 */
export function useTabLock(): TabLockState {
  const singleton = getSingleton();
  const [state, setState] = useState<TabLockState>(singleton.state);

  useEffect(() => {
    singleton.listeners.add(setState);
    startTabLockOnce(singleton);
    setState(singleton.state);

    return () => {
      singleton.listeners.delete(setState);
    };
  }, [singleton]);

  return state;
}
