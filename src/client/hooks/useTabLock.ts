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
type LeaseAction = 'claim' | 'heartbeat';
export type LeaseFailureCategory =
  | 'timeout' | 'network' | 'http_5xx' | 'unexpected_response' | 'invalid_proof'
  | 'pairing' | 'conflict' | 'expired' | 'local_lock';

export interface LeaseFailure {
  category: LeaseFailureCategory;
  status: number | null;
}

interface LeaseResponse {
  ownerKind?: unknown;
  ownerTier?: unknown;
  clientTier?: unknown;
  acquired?: unknown;
  active?: unknown;
  lastAuthCompleted?: unknown;
  authGeneration?: unknown;
  code?: unknown;
}

export interface TabLockState {
  status: TabLockStatus;
  ownerKind: TabOwnerKind;
  authCompleted: AuthCompletedPayload | null;
  ownerTier: LeaseTier | null;
  clientTier: LeaseTier;
  pairingRequired: boolean;
  lastFailure: LeaseFailure | null;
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
const REQUEST_TIMEOUT_MS = 4_000;
const HEARTBEAT_RETRY_MS = 1_000;
const RECLAIM_MS = 5_000;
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
  lease: ReturnType<typeof createLeaseWindow>;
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
    pairingRequired: false, lastFailure: null,
  };
}

export function getActiveInstanceId(): string | null {
  const singleton = getSingleton();
  return singleton.state.status === 'active' && singleton.lease.remaining() > 0 ? singleton.instanceId : null;
}

function getSingleton(): TabLockSingleton {
  const host = globalThis as Record<symbol, TabLockSingleton | undefined>;
  let singleton = host[SINGLETON_KEY];
  if (!singleton) {
    singleton = {
      state: initialState(),
      lease: createLeaseWindow(),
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
    singleton.state.lastFailure === next.lastFailure &&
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

export function classifyLeaseFailure(
  status: number | null, code?: unknown, error?: unknown, timedOut = false,
): LeaseFailure {
  if (status === 401) return { category: 'pairing', status };
  if (status === 409) return { category: 'conflict', status };
  if (status === 403 && code === 'INVALID_ELECTRON_PROOF') return { category: 'invalid_proof', status };
  if (status !== null && status >= 500 && status < 600) return { category: 'http_5xx', status };
  if (status === null || status === 200) {
    if (timedOut || (error instanceof DOMException && error.name === 'TimeoutError')) {
      return { category: 'timeout', status };
    }
    if (error instanceof TypeError) return { category: 'network', status };
  }
  return { category: 'unexpected_response', status };
}

export function canRetryHeartbeat(failure: LeaseFailure): boolean {
  return failure.category === 'timeout' || failure.category === 'network' || failure.category === 'http_5xx';
}

export function createLeaseWindow() {
  let deadline = 0;
  const remaining = (now = Date.now()) => Math.max(0, deadline - now);
  return {
    remaining,
    get sentAt() { return deadline - LEASE_TTL_MS; },
    requestTimeout: (now = Date.now()) => Math.min(REQUEST_TIMEOUT_MS, remaining(now)),
    confirm(sentAt: number, now = Date.now()) {
      if ((deadline && now >= deadline) || now >= sentAt + LEASE_TTL_MS) return false;
      deadline = sentAt + LEASE_TTL_MS;
      return true;
    },
    clear() { deadline = 0; },
  };
}

function warnLeaseFailure(action: LeaseAction, failure: LeaseFailure, startedAt: number) {
  console.warn('Workspace lease check failed', {
    action, category: failure.category, status: failure.status, elapsedMs: Math.max(0, Date.now() - startedAt),
  });
}

function parseTier(value: unknown, fallback: LeaseTier): LeaseTier {
  return value === 'mobile' || value === 'desktop-web' || value === 'electron' ? value : fallback;
}

export function createLeaseLifecycle(acquire: () => void, hide: (status: 'hidden') => void) {
  let visible: boolean | undefined;
  let unloading = false;
  let generation = 0;
  let acquiring = false;
  const tryAcquire = () => {
    if (!visible || unloading || acquiring) return;
    acquiring = true;
    acquire();
  };
  const setVisible = (next: boolean) => {
    if (visible === next || unloading) return;
    visible = next;
    generation++;
    if (next) tryAcquire();
    else {
      acquiring = false;
      hide('hidden');
    }
  };
  return {
    get hidden() { return visible === false; },
    get unloading() { return unloading; },
    begin: () => ++generation,
    tryAcquire,
    invalidate: () => { generation++; acquiring = false; },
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
  let webLockRequest: Promise<unknown> | undefined;
  let activeChannel: BroadcastChannel | null = null;
  let unsubscribeDesktopAuth: (() => void) | null = null;
  let heartbeatTimer: number | null = null;
  let serverTimer: number | undefined;
  let expiryTimer: number | undefined;
  let probeTimer: number | null = null;
  let pendingClaim: { instanceId: string; replaceInstanceId?: string } | null = null;
  let inFlight: AbortController | null = null;
  let lastHeartbeatFailure: LeaseFailure | null = null;
  const { lease } = singleton;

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
    webLockRequest = undefined;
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
    window.clearTimeout(serverTimer);
    window.clearTimeout(expiryTimer);
    if (probeTimer !== null) {
      window.clearTimeout(probeTimer);
      probeTimer = null;
    }
  };

  const reclaim = () => {
    if (singleton.state.status === 'unavailable') lifecycle.tryAcquire();
  };

  const leave = (
    status: TabLockStatus, ownerKind = selfOwnerKind, ownerTier: LeaseTier | null = null,
    lastFailure: LeaseFailure | null = null,
  ) => {
    lifecycle.invalidate();
    clearTimers();
    inFlight?.abort();
    inFlight = null;
    lease.clear();
    singleton.instanceId = null;
    lastHeartbeatFailure = null;
    if (status !== 'unavailable') pendingClaim = null;
    const authCompleted = status === 'blocked' ? notifyAuthCompletedIfNeeded() ?? singleton.state.authCompleted : null;
    publishState(singleton, {
      ...singleton.state, status, ownerKind, ownerTier, authCompleted, lastFailure,
      pairingRequired: status === 'pairing',
      clientTier: status === 'pairing' ? 'mobile' : singleton.state.clientTier,
    });
    releaseSameBrowserLock();
    if (status === 'unavailable') serverTimer = window.setTimeout(reclaim, RECLAIM_MS);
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

  const expireLease = (wake: boolean, action: LeaseAction = 'heartbeat', startedAt = lease.sentAt) => {
    const previousLock = webLockRequest;
    const expiredAttempt = attempt;
    const expired: LeaseFailure = { category: 'expired', status: null };
    if (!lastHeartbeatFailure) warnLeaseFailure(action, expired, startedAt);
    leave('unavailable', selfOwnerKind, null, lastHeartbeatFailure ?? expired);
    if (!wake) return;
    if (!previousLock) return reclaim();
    void previousLock.then(() => {
      if (attempt === expiredAttempt) reclaim();
    });
  };

  const watchDeadline = () => {
    window.clearTimeout(expiryTimer);
    const remaining = lease.remaining();
    if (remaining === 0) {
      expireLease(!lastHeartbeatFailure);
      return;
    }
    expiryTimer = window.setTimeout(watchDeadline, remaining);
  };

  const scheduleHeartbeat = (delay: number) => {
    window.clearTimeout(serverTimer);
    if (delay < lease.remaining()) {
      serverTimer = window.setTimeout(() => void contactServer('heartbeat'), delay);
    }
  };

  const contactServer = async (action: LeaseAction) => {
    const request = attempt;
    if (!lifecycle.isCurrent(request)) return;
    const id = instanceId;
    const claiming = action === 'claim';
    const sentAt = Date.now();
    if (!claiming && singleton.state.status !== 'active') return;
    const timeout = claiming ? REQUEST_TIMEOUT_MS : lease.requestTimeout(sentAt);
    if (!timeout) {
      expireLease(true);
      return;
    }
    if (inFlight) return;
    window.clearTimeout(serverTimer);
    if (claiming && !pendingClaim) {
      pendingClaim = { instanceId: id, replaceInstanceId: readSessionInstanceId() };
      if (!pendingClaim.replaceInstanceId) writeSessionInstanceId(id);
    }
    const controller = new AbortController();
    inFlight = controller;
    const timer = window.setTimeout(() => controller.abort(), timeout);
    let httpStatus: number | null = null;
    let data: LeaseResponse | null = null;
    let error: unknown;
    try {
      const res = await client.api.instance[action].$post({
        json: { instanceId: id, ownerKind: selfOwnerKind, replaceInstanceId: pendingClaim?.replaceInstanceId },
      }, { init: { signal: controller.signal } });
      httpStatus = res.status;
      data = await res.json() as LeaseResponse | null;
    } catch (err) {
      error = err;
    } finally {
      window.clearTimeout(timer);
      if (inFlight === controller) inFlight = null;
    }
    if (!lifecycle.isCurrent(request)) {
      if (httpStatus === 200) sendServerRelease(id);
      return;
    }

    const granted = claiming ? data?.acquired : data?.active;
    const status = leaseResponseStatus(httpStatus ?? 0, granted);
    if (status !== 'active') {
      const failure = classifyLeaseFailure(httpStatus, data?.code, error, controller.signal.aborted);
      warnLeaseFailure(action, failure, sentAt);
      if (!claiming && canRetryHeartbeat(failure)) {
        lastHeartbeatFailure = failure;
        if (!lease.remaining()) expireLease(false);
        else scheduleHeartbeat(HEARTBEAT_RETRY_MS);
        return;
      }
      if (status === 'pairing' || status === 'blocked' || failure.category === 'invalid_proof' ||
        (httpStatus === 200 && granted === false)) {
        clearSessionInstanceId(pendingClaim?.replaceInstanceId ?? id);
        pendingClaim = null;
      }
      const ownerKind = parseOwnerKind(data?.ownerKind);
      const ownerTier = parseTier(data?.ownerTier, ownerKind === 'electron' ? 'electron' : 'desktop-web');
      leave(status, ownerKind, status === 'blocked' ? ownerTier : null, failure);
      return;
    }

    if (!lease.confirm(sentAt)) {
      sendServerRelease(id);
      pendingClaim = null;
      expireLease(true, action, sentAt);
      return;
    }
    lastHeartbeatFailure = null;
    watchDeadline();
    scheduleHeartbeat(Math.max(0, sentAt + LEASE_HEARTBEAT_MS - Date.now()));
    if (!claiming) {
      authCoordinator.handleHeartbeatResponse(data?.lastAuthCompleted, data?.authGeneration);
      return;
    }
    pendingClaim = null;
    writeSessionInstanceId(id);
    authCoordinator.handleClaimResponse(data?.lastAuthCompleted, data?.authGeneration);
    openActiveChannel();
    const clientTier = parseTier(data?.clientTier, singleton.state.clientTier);
    singleton.instanceId = id;
    publishState(singleton, {
      status: 'active', ownerKind: selfOwnerKind, authCompleted: null, ownerTier: clientTier,
      clientTier, pairingRequired: false, lastFailure: null,
    });
  };

  const acquireLockAndLease = () => {
    window.clearTimeout(serverTimer);
    attempt = lifecycle.begin();
    const lockAttempt = attempt;
    const startedAt = Date.now();
    instanceId = pendingClaim?.instanceId ?? createInstanceId();
    const hasWebLocks =
      typeof navigator !== 'undefined' &&
      typeof navigator.locks?.request === 'function';

    if (hasWebLocks) {
      webLockRequest = navigator.locks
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
          if (!lifecycle.isCurrent(lockAttempt)) return;
          const failure: LeaseFailure = { category: 'local_lock', status: null };
          warnLeaseFailure('claim', failure, startedAt);
          leave('unavailable', selfOwnerKind, null, failure);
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
        if (lifecycle.isCurrent(lockAttempt) && lease.remaining()) writeStoredLease(instanceId);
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
    if (document.visibilityState === 'visible' && singleton.state.status === 'unavailable') {
      reclaim();
      return;
    }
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
    if (singleton.state.status === 'unavailable') return reclaim();
    if (lifecycle.hidden || singleton.state.status === 'hidden' || singleton.state.status === 'active' || singleton.state.status === 'checking') return;
    publishState(singleton, { ...singleton.state, status: 'checking', pairingRequired: false, lastFailure: null });
    lifecycle.tryAcquire();
  };

  const lifecycle = createLeaseLifecycle(acquireLockAndLease, (status) => {
    const releaseId = singleton.instanceId ?? pendingClaim?.instanceId;
    leave(status);
    if (releaseId) sendServerRelease(releaseId);
  });
  const unsubscribeVisibility = desktop?.onUiVisibilityChanged(lifecycle.setVisible);

  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('online', reclaim);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pageshow', handlePageShow);

  singleton.teardown = () => {
    lifecycle.invalidate();
    unsubscribeVisibility?.();
    singleton.retry = null;
    singleton.instanceId = null;
    inFlight?.abort();
    lease.clear();
    clearTimers();
    teardownDesktopAuth();
    releaseSameBrowserLock();
    window.removeEventListener('pagehide', handlePageHide);
    window.removeEventListener('online', reclaim);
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
