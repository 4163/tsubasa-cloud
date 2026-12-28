import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { AuthCompletedEvent, DesktopAuthCompletedPayload } from '../../shared/desktop.js';
import {
  INSTANCE_HEARTBEAT_MS as LEASE_HEARTBEAT_MS,
  INSTANCE_LEASE_TTL_MS as LEASE_TTL_MS,
  isLoopbackHostname,
  type InstanceOwnerKind, type LeaseTier,
} from '../../shared/lanAccess.js';
import { client } from '../api.js';
import { stripOAuthSearchParams } from '../utils/workspaceHelpers.js';

export type TabLockStatus = 'checking' | 'active' | 'blocked' | 'hidden' | 'pairing' | 'unavailable';
export type TabOwnerKind = InstanceOwnerKind;

export interface TabLockState {
  status: TabLockStatus;
  ownerKind: TabOwnerKind;
  authCompleted: AuthCompletedPayload | null;
  ownerTier: LeaseTier | null;
  clientTier: LeaseTier;
  pairingRequired: boolean;
}

export type AuthCompletedPayload = DesktopAuthCompletedPayload;

export interface TabLockDebugState extends Pick<TabLockState, 'status' | 'ownerKind' | 'authCompleted'> {
  started: boolean;
  lastSeenAuthSeq: number;
}

const MAX_PENDING_BROADCASTS = 32;
const LOCK_NAME = 'tsubasa-active-tab-lock';
const CHANNEL_NAME = 'tsubasa-instance-channel';
const STORAGE_LEASE_KEY = 'tsubasa-active-instance-lock';
const SESSION_INSTANCE_KEY = 'tsubasa-tab-instance-id';
const PROBE_TIMEOUT_MS = 150;
const SINGLETON_KEY = Symbol.for('tsubasa.tabLockSingleton');

type InstanceMessage =
  | { type: 'PING' | 'PONG'; instanceId: string; ownerKind?: TabOwnerKind }
  | ({ type: 'AUTH_COMPLETED' } & AuthCompletedPayload);

interface StoredLease {
  instanceId: string;
  ownerKind: TabOwnerKind;
  updatedAt: number;
}

interface TabLockSingleton {
  state: TabLockState;
  instanceId: string | null;
  retry: (() => void) | null;
  started: boolean;
  authCoordinator: AuthCompletedCoordinator | null;
  teardown: (() => void) | null;
  listeners: Set<(next: TabLockState) => void>;
  authListeners: Set<(payload: AuthCompletedPayload) => void>;
}

type SequencedAuth = Omit<AuthCompletedEvent, 'authGeneration'> & { authGeneration?: string };

function isAuthGeneration(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0;
}

function parseSequencedAuth(raw: unknown): SequencedAuth | null {
  if (!raw || typeof raw !== 'object') return null;
  const { authGeneration, seq, account, poolId, conflicts } = raw as AuthCompletedPayload;
  if (
    (authGeneration !== undefined && !isAuthGeneration(authGeneration)) ||
    typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0 ||
    typeof account !== 'string' || !account.trim() ||
    typeof poolId !== 'number' || !Number.isSafeInteger(poolId) || poolId <= 0 ||
    typeof conflicts !== 'number' || !Number.isSafeInteger(conflicts) || conflicts < 0
  ) return null;

  const event = { seq, account, poolId, conflicts };
  return authGeneration === undefined ? event : { ...event, authGeneration };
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
  handleClaimResponse(rawLastAuthCompleted: unknown, authGeneration?: unknown): number;
  handleHeartbeatResponse(rawLastAuthCompleted: unknown, authGeneration?: unknown): AuthCompletedPayload | null;
  handleBroadcast(payload: AuthCompletedPayload): AuthCompletedPayload | null;
  handleIncomingAuthEvent(payload: AuthCompletedPayload): AuthCompletedPayload | null;
  handleVisibilityChange(
    params: { visibilityState: string; isUnloading: boolean; status: TabLockStatus },
    triggerHeartbeat: () => void
  ): boolean;
}

export function createAuthCompletedCoordinator(
  onEmit: (payload: AuthCompletedPayload) => void
): AuthCompletedCoordinator {
  let generation: string | undefined | null = null;
  let lastSeenAuthSeq = 0;
  const retired = new Set<string | undefined>();
  const pending: SequencedAuth[] = [];

  const emit = (payload: AuthCompletedPayload) => {
    onEmit(payload);
    return payload;
  };

  const wasBroadcast = (event: SequencedAuth) => pending.some((prev) =>
    prev.authGeneration === event.authGeneration && prev.seq === event.seq &&
    prev.account === event.account && prev.poolId === event.poolId && prev.conflicts === event.conflicts
  );

  const confirm = (raw: unknown, authGeneration: unknown, silent: boolean) => {
    if (authGeneration !== undefined && !isAuthGeneration(authGeneration)) return null;
    if (retired.has(authGeneration)) return null;
    const event = parseSequencedAuth(raw);
    if (raw !== null && (!event || event.authGeneration !== authGeneration)) return null;

    const changed = generation !== authGeneration;
    if (!changed && (!event || event.seq <= lastSeenAuthSeq)) return null;
    const alreadyEmitted = event && wasBroadcast(event);
    if (changed) {
      if (generation !== null) retired.add(generation);
      generation = authGeneration;
    }
    lastSeenAuthSeq = event?.seq ?? 0;
    for (let i = pending.length - 1; i >= 0; i--) {
      const prev = pending[i];
      if (prev.authGeneration === generation ? prev.seq <= lastSeenAuthSeq : changed) {
        pending.splice(i, 1);
      }
    }
    return event && !silent && !alreadyEmitted ? emit(event) : null;
  };

  return {
    getLastSeenAuthSeq: () => lastSeenAuthSeq,
    handleClaimResponse: (raw, authGeneration) => {
      confirm(raw, authGeneration, true);
      return lastSeenAuthSeq;
    },
    handleHeartbeatResponse: (raw, authGeneration) => confirm(raw, authGeneration, generation === null),
    handleIncomingAuthEvent: (payload) => {
      if (payload.seq === undefined && payload.authGeneration === undefined) return emit(payload);
      return confirm(payload, payload.authGeneration, false);
    },
    handleBroadcast: (payload) => {
      if (payload.seq === undefined && payload.authGeneration === undefined) return emit(payload);
      const event = parseSequencedAuth(payload);
      if (!event || retired.has(event.authGeneration) || wasBroadcast(event)) return null;
      if (event.authGeneration === generation && event.seq <= lastSeenAuthSeq) return null;
      if (pending.length === MAX_PENDING_BROADCASTS) pending.shift();
      pending.push(event);
      return emit(event);
    },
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
  }
}

function releaseStoredLease(instanceId: string): void {
  try {
    const current = readStoredLease();
    if (current && current.instanceId === instanceId) {
      window.localStorage.removeItem(STORAGE_LEASE_KEY);
    }
  } catch {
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

  const authGeneration = params.get('authGeneration');
  const seq = Number(params.get('authSeq'));
  const payload: AuthCompletedPayload = { account, poolId, conflicts };
  if (isAuthGeneration(authGeneration) && Number.isSafeInteger(seq) && seq > 0) {
    payload.authGeneration = authGeneration;
    payload.seq = seq;
  }

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage({ type: 'AUTH_COMPLETED', ...payload } satisfies InstanceMessage);
      channel.close();
    } catch {
    }
  }

  stripOAuthSearchParams();
  return payload;
}

function initialState(): TabLockState {
  const ownerKind = getCurrentOwnerKind();
  const local = typeof window === 'undefined' || isLoopbackHostname(window.location.hostname);
  return {
    status: 'checking', ownerKind, authCompleted: null, ownerTier: null,
    clientTier: ownerKind === 'electron' ? 'electron' : local ? 'desktop-web' : 'mobile',
    pairingRequired: false,
  };
}

export function getActiveInstanceId(): string | null {
  const singleton = getSingleton();
  return singleton.state.status === 'active' ? singleton.instanceId : null;
}

function getSingleton(): TabLockSingleton {
  const host = globalThis as Record<symbol, TabLockSingleton | undefined>;
  let singleton = host[SINGLETON_KEY];
  if (!singleton) {
    singleton = {
      state: initialState(),
      instanceId: null,
      retry: null,
      started: false,
      authCoordinator: null,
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
    singleton.state.ownerTier === next.ownerTier &&
    singleton.state.clientTier === next.clientTier &&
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
  }
}

function clearSessionInstanceId(instanceId: string): void {
  try {
    if (window.sessionStorage.getItem(SESSION_INSTANCE_KEY) === instanceId) {
      window.sessionStorage.removeItem(SESSION_INSTANCE_KEY);
    }
  } catch {
  }
}

function sendServerRelease(instanceId: string): void {
  // Browsers cancel standard fetches during pagehide, so release uses sendBeacon or keepalive fetch.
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
  });
}

function parseOwnerKind(raw: unknown): TabOwnerKind {
  return raw === 'electron' ? 'electron' : 'browser';
}

export function leaseResponseStatus(status: number, granted: unknown): TabLockStatus {
  if (status === 401) return 'pairing';
  if (status === 409) return 'blocked';
  return status === 200 && granted === true ? 'active' : 'unavailable';
}

function parseTier(value: unknown, fallback: LeaseTier): LeaseTier {
  return value === 'mobile' || value === 'desktop-web' || value === 'electron' ? value : fallback;
}

export function createLeaseLifecycle(acquire: () => void, hide: (status: 'hidden') => void) {
  let visible: boolean | undefined;
  let unloading = false;
  let generation = 0;
  const setVisible = (next: boolean) => {
    if (visible === next || unloading) return;
    visible = next;
    generation++;
    if (next) acquire();
    else hide('hidden');
  };
  return {
    get hidden() { return visible === false; },
    get unloading() { return unloading; },
    begin: () => ++generation,
    invalidate: () => { generation++; },
    isCurrent: (attempt: number) => visible === true && attempt === generation,
    setVisible,
    pageHide() {
      setVisible(false);
      unloading = true;
    },
    pageShow(persisted: boolean, uiVisible = true) {
      if (!persisted || !unloading) return;
      unloading = false;
      setVisible(uiVisible);
    },
  };
}

function startTabLockOnce(singleton: TabLockSingleton): void {
  if (singleton.started || typeof window === 'undefined') return;
  singleton.started = true;

  let instanceId = createInstanceId();
  let attempt = 0;
  const desktop = window.tsubasaDesktop;
  const selfOwnerKind = getCurrentOwnerKind();
  let releaseLock: (() => void) | null = null;
  let activeChannel: BroadcastChannel | null = null;
  let unsubscribeDesktopAuth: (() => void) | null = null;
  let heartbeatTimer: number | null = null;
  let serverHeartbeatTimer: number | null = null;
  let probeTimer: number | null = null;
  let serverClaimAttempted = false;
  let heartbeatInFlight = false;

  const authCoordinator = createAuthCompletedCoordinator((payload) => {
    for (const listener of singleton.authListeners) {
      listener(payload);
    }
  });
  singleton.authCoordinator = authCoordinator;

  const subscribeDesktopAuth = () => {
    if (unsubscribeDesktopAuth || !window.tsubasaDesktop?.onAuthCompleted) return;
    unsubscribeDesktopAuth = window.tsubasaDesktop.onAuthCompleted(authCoordinator.handleIncomingAuthEvent);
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

  const leave = (status: TabLockStatus, ownerKind = selfOwnerKind, ownerTier: LeaseTier | null = null) => {
    lifecycle.invalidate();
    clearTimers();
    singleton.instanceId = null;
    heartbeatInFlight = false;
    const authCompleted = status === 'blocked' ? notifyAuthCompletedIfNeeded() ?? singleton.state.authCompleted : null;
    publishState(singleton, {
      ...singleton.state, status, ownerKind, ownerTier, authCompleted,
      pairingRequired: status === 'pairing',
      clientTier: status === 'pairing' ? 'mobile' : singleton.state.clientTier,
    });
    releaseSameBrowserLock();
  };

  const transitionToBlocked = (ownerKind: TabOwnerKind) =>
    leave('blocked', ownerKind, ownerKind === 'electron' ? 'electron' : singleton.state.clientTier);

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
          const { account, poolId, conflicts, seq, authGeneration } = msg;
          authCoordinator.handleBroadcast({ account, poolId, conflicts, seq, authGeneration });
        }
      };
      activeChannel = channel;
    } catch {
    }
  };

  const contactServer = async (action: 'claim' | 'heartbeat') => {
    const request = attempt;
    if (!lifecycle.isCurrent(request)) return;
    const id = instanceId;
    const claiming = action === 'claim';
    if (!claiming && (heartbeatInFlight || singleton.state.status !== 'active')) return;
    if (!claiming) heartbeatInFlight = true;
    const replaceInstanceId = claiming ? readSessionInstanceId() : undefined;
    if (claiming) {
      writeSessionInstanceId(id);
      serverClaimAttempted = true;
    }
    try {
      const res = await client.api.instance[action].$post({
        json: { instanceId: id, ownerKind: selfOwnerKind, replaceInstanceId },
      }, { init: { signal: AbortSignal.timeout(12_000) } });
      const data = await res.json().catch(() => null) as {
        ownerKind?: unknown; ownerTier?: unknown; clientTier?: unknown;
        acquired?: unknown; active?: unknown; lastAuthCompleted?: unknown; authGeneration?: unknown;
      } | null;
      if (!lifecycle.isCurrent(request)) {
        if (res.ok) sendServerRelease(id);
        return;
      }
      const status = leaseResponseStatus(res.status, claiming ? data?.acquired : data?.active);
      if (status !== 'active') {
        clearSessionInstanceId(id);
        serverClaimAttempted = false;
        const ownerKind = parseOwnerKind(data?.ownerKind);
        const ownerTier = parseTier(data?.ownerTier, ownerKind === 'electron' ? 'electron' : 'desktop-web');
        leave(status, ownerKind, status === 'blocked' ? ownerTier : null);
        return;
      }
      if (!claiming) {
        authCoordinator.handleHeartbeatResponse(data?.lastAuthCompleted, data?.authGeneration);
        return;
      }
      authCoordinator.handleClaimResponse(data?.lastAuthCompleted, data?.authGeneration);
      openActiveChannel();
      serverHeartbeatTimer = window.setInterval(() => {
        void contactServer('heartbeat');
      }, LEASE_HEARTBEAT_MS);
      const clientTier = parseTier(data?.clientTier, singleton.state.clientTier);
      singleton.instanceId = id;
      publishState(singleton, {
        status: 'active', ownerKind: selfOwnerKind, authCompleted: null, ownerTier: clientTier,
        clientTier, pairingRequired: false,
      });
    } catch {
      if (lifecycle.isCurrent(request)) leave('unavailable');
    } finally {
      if (lifecycle.isCurrent(request)) heartbeatInFlight = false;
    }
  };

  const acquireLockAndLease = () => {
    if (lifecycle.hidden) return;
    attempt = lifecycle.begin();
    const lockAttempt = attempt;
    instanceId = createInstanceId();
    const hasWebLocks =
      typeof navigator !== 'undefined' &&
      typeof navigator.locks?.request === 'function';

    if (hasWebLocks) {
      void navigator.locks
        .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
          if (!lifecycle.isCurrent(lockAttempt)) return;
          if (!lock) {
            transitionToBlocked('browser');
            return;
          }
          const lockPromise = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          openActiveChannel();
          void contactServer('claim');
          return lockPromise;
        })
        .catch(() => {
          if (lifecycle.isCurrent(lockAttempt)) leave('unavailable');
        });
      return;
    }

    const existingLease = readStoredLease();
    const hasFreshLease =
      existingLease !== null &&
      existingLease.instanceId !== instanceId &&
      Date.now() - existingLease.updatedAt < LEASE_TTL_MS;

    const activateFallback = () => {
      if (!lifecycle.isCurrent(lockAttempt)) return;
      writeStoredLease(instanceId);
      heartbeatTimer = window.setInterval(() => {
        writeStoredLease(instanceId);
      }, LEASE_HEARTBEAT_MS);
      openActiveChannel();
      void contactServer('claim');
    };

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const probeChannel = new BroadcastChannel(CHANNEL_NAME);
        activeChannel = probeChannel;

        probeChannel.onmessage = (event: MessageEvent<InstanceMessage>) => {
          const msg = event.data;
          if (!msg || msg.type !== 'PONG' || !lifecycle.isCurrent(lockAttempt)) return;
          transitionToBlocked(parseOwnerKind(msg.ownerKind));
        };

        probeChannel.postMessage({ type: 'PING', instanceId } satisfies InstanceMessage);

        probeTimer = window.setTimeout(() => {
          if (!lifecycle.isCurrent(lockAttempt)) return;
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

  const handlePageHide = () => {
    flushSync(() => lifecycle.pageHide());
    teardownDesktopAuth();
  };

  const handleVisibilityChange = () => {
    authCoordinator.handleVisibilityChange(
      {
        visibilityState: document.visibilityState,
        isUnloading: lifecycle.unloading,
        status: singleton.state.status,
      },
      () => {
        void contactServer('heartbeat');
      }
    );
  };

  const handlePageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    subscribeDesktopAuth();
    lifecycle.pageShow(event.persisted, desktop?.getUiVisible() ?? true);
  };

  singleton.retry = () => {
    if (lifecycle.hidden || singleton.state.status === 'hidden' || singleton.state.status === 'active' || singleton.state.status === 'checking') return;
    publishState(singleton, { ...singleton.state, status: 'checking', pairingRequired: false });
    acquireLockAndLease();
  };

  const lifecycle = createLeaseLifecycle(acquireLockAndLease, (status) => {
    leave(status);
    if (serverClaimAttempted) sendServerRelease(instanceId);
    serverClaimAttempted = false;
  });
  const unsubscribeVisibility = desktop?.onUiVisibilityChanged(lifecycle.setVisible);

  window.addEventListener('pagehide', handlePageHide);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', handlePageShow);

  singleton.teardown = () => {
    lifecycle.invalidate();
    unsubscribeVisibility?.();
    singleton.retry = null;
    singleton.instanceId = null;
    clearTimers();
    teardownDesktopAuth();
    releaseSameBrowserLock();
    window.removeEventListener('pagehide', handlePageHide);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('pageshow', handlePageShow);
  };

  subscribeDesktopAuth();
  lifecycle.setVisible(desktop?.getUiVisible() ?? true);
}

export function getTabLockDebugState(): TabLockDebugState {
  const singleton = getSingleton();
  return {
    status: singleton.state.status,
    ownerKind: singleton.state.ownerKind,
    authCompleted: singleton.state.authCompleted ? { ...singleton.state.authCompleted } : null,
    started: singleton.started,
    lastSeenAuthSeq: singleton.authCoordinator?.getLastSeenAuthSeq() ?? 0,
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
  singleton.authCoordinator = null;
  singleton.state = initialState();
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

function retryLease(): void {
  getSingleton().retry?.();
}

export function useTabLock(): TabLockState & { onPaired(): void; retry(): void } {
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

  return { ...state, retry: retryLease, onPaired: retryLease };
}
