import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { validator } from 'hono/validator';
import type { UnofficialStatusCode } from 'hono/utils/http-status';
import type { AuthCompletedEvent } from '../../shared/desktop.js';
import {
  INSTANCE_LEASE_TTL_MS, TSUBASA_INSTANCE_HEADER,
  type InstanceOwnerKind, type LeaseTier,
} from '../../shared/lanAccess.js';
import { dbFingerprint, journalMode } from '../db/index.js';
import { pauseUploadJobsForInstance, type ManualUploadPauseReason } from '../drive/index.js';
import { isRemoteRequest, lanAccess } from '../lan.js';
import { getPackageRootDir } from '../paths.js';

export interface ServerRuntimeInfo {
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  nodeVersion: string;
  entrypoint: string | null;
}

const serverStartedAtMs = Date.now();
const serverStartedAt = new Date(serverStartedAtMs).toISOString();

function normalizeServerEntrypoint(rawEntry: string | undefined): string | null {
  const trimmed = rawEntry?.trim();
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  const rel = path.relative(getPackageRootDir(), resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  const base = path.basename(resolved);
  return base || null;
}

const serverEntrypoint = normalizeServerEntrypoint(process.argv[1]);

function getServerRuntimeInfo(): ServerRuntimeInfo {
  return {
    pid: process.pid,
    startedAt: serverStartedAt,
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - serverStartedAtMs) / 1000)),
    nodeVersion: process.version,
    entrypoint: serverEntrypoint,
  };
}

interface ActiveInstanceLease {
  instanceId: string;
  ownerKind: InstanceOwnerKind;
  tier: LeaseTier;
  session?: string;
  expiresAt: number;
}

let activeInstanceLease: ActiveInstanceLease | null = null;

let authGeneration = randomUUID();
let authCompletedSeq = 0;
let lastAuthCompleted: AuthCompletedEvent | null = null;

export function recordAuthCompleted(
  event: Omit<AuthCompletedEvent, 'seq' | 'authGeneration'>
): AuthCompletedEvent {
  authCompletedSeq += 1;
  lastAuthCompleted = {
    authGeneration,
    seq: authCompletedSeq,
    account: event.account,
    poolId: event.poolId,
    conflicts: event.conflicts,
  };
  return { ...lastAuthCompleted };
}

export function getLastAuthCompletedSnapshot(): AuthCompletedEvent | null {
  return lastAuthCompleted ? { ...lastAuthCompleted } : null;
}

export interface ActiveInstanceLeaseSnapshot {
  instanceId: string;
  ownerKind: 'browser' | 'electron';
  expiresAtMs: number;
}

function getLiveInstanceLease(now = Date.now()): ActiveInstanceLease | null {
  if (!activeInstanceLease) return null;
  if (activeInstanceLease.expiresAt <= now) {
    return null;
  }
  return activeInstanceLease;
}

export function getActiveInstanceLeaseSnapshot(now = Date.now()): ActiveInstanceLeaseSnapshot | null {
  const live = getLiveInstanceLease(now);
  if (!live) {
    return null;
  }
  return {
    instanceId: live.instanceId,
    ownerKind: live.ownerKind,
    expiresAtMs: live.expiresAt,
  };
}

export function resetActiveInstanceLeaseForTests(): void {
  clearLease();
  authGeneration = randomUUID();
  lastAuthCompleted = null;
  authCompletedSeq = 0;
}

const priority = { mobile: 0, 'desktop-web': 1, electron: 2 };
let expiry: NodeJS.Timeout | undefined;
let transitions = Promise.resolve();

function serialize<T>(action: () => Promise<T>): Promise<T> {
  const next = transitions.then(action);
  transitions = next.then(() => {}, () => {});
  return next;
}

function clearLease(): void {
  clearTimeout(expiry);
  activeInstanceLease = null;
}

async function pauseLease(reason: ManualUploadPauseReason): Promise<void> {
  const previous = activeInstanceLease;
  clearLease();
  if (previous) await pauseUploadJobsForInstance(previous.instanceId, reason);
}

export function releaseSessionLease(tier: LeaseTier, session?: string): Promise<void> {
  return serialize(async () => {
    const live = activeInstanceLease;
    if (live?.tier === tier && (!session || session === live.session)) {
      await pauseLease(tier === 'mobile' ? 'LAN_ACCESS_REVOKED' : 'INSTANCE_RELEASED');
    }
  });
}

export function isUploadInstanceActive(instanceId: string): boolean {
  return getLiveInstanceLease()?.instanceId === instanceId;
}

export function hasWorkspaceLease(c: Context): boolean {
  const live = getLiveInstanceLease();
  if (!live) return false;
  if (isRemoteRequest(c)) return live.tier === 'mobile' && live.session === lanAccess(c).session(c);
  return live.tier !== 'mobile';
}

export function getUploadInstanceId(c: Context): string | undefined {
  const verified = c.get('uploadInstanceId');
  if (verified) return verified;
  const id = c.req.header(TSUBASA_INSTANCE_HEADER);
  if (id && isUploadInstanceActive(id) && hasWorkspaceLease(c)) {
    c.set('uploadInstanceId', id);
    return id;
  }
}

function renewLease(lease: ActiveInstanceLease): void {
  clearTimeout(expiry);
  activeInstanceLease = lease;
  expiry = setTimeout(() => {
    void serialize(async () => {
      if (activeInstanceLease === lease) await pauseLease('INSTANCE_RELEASED');
    }).catch((err) => console.error('Upload pause on lease expiry failed', err));
  }, INSTANCE_LEASE_TTL_MS);
  expiry.unref();
}

function parseNonEmptyInstanceId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

const leaseInput = validator('json', (value, c) => {
  const body = value as Record<string, unknown>;
  const instanceId = parseNonEmptyInstanceId(body?.instanceId);
  if (!instanceId) return c.json({ error: 'instanceId (non-empty string) is required' }, 400);
  const ownerKind: InstanceOwnerKind = body.ownerKind === 'electron' ? 'electron' : 'browser';
  return { instanceId, ownerKind, replaceInstanceId: parseNonEmptyInstanceId(body.replaceInstanceId) };
});

function updateLease(
  c: Context,
  payload: { instanceId: string; ownerKind: InstanceOwnerKind; replaceInstanceId?: string },
  action: 'claim' | 'heartbeat'
) {
  const signal = c.req.raw.signal;
  const aborted = () => c.json({ code: 'REQUEST_ABORTED' }, 499 as UnofficialStatusCode);
  return serialize(async () => {
    if (signal.aborted) return aborted();
    const lan = lanAccess(c);
    const remote = isRemoteRequest(c);
    const { instanceId, ownerKind } = payload;
    const clientTier = ownerKind === 'electron' ? 'electron' : remote ? 'mobile' : 'desktop-web';
    const session = ownerKind === 'electron' ? lan.desktop(c) : remote ? lan.session(c) : undefined;
    if (ownerKind === 'electron' && !session) {
      return c.json({ error: 'A visible desktop session is required', code: 'INVALID_ELECTRON_PROOF' }, 403);
    }
    if (remote && !session) return c.json({ error: 'Pairing required', code: 'PAIRING_REQUIRED' }, 401);
    if (activeInstanceLease && !getLiveInstanceLease()) {
      await pauseLease('INSTANCE_RELEASED');
      if (signal.aborted) return aborted();
    }
    const live = activeInstanceLease;
    const sameOwner = live && live.tier === clientTier && session === live.session;
    if (live && !(sameOwner && live.instanceId === instanceId)) {
      const replaces = action === 'claim' && sameOwner && payload.replaceInstanceId === live.instanceId;
      if (!replaces && priority[clientTier] <= priority[live.tier]) {
        return c.json({
          ...(action === 'claim' ? { acquired: false } : { active: false }),
          code: 'INSTANCE_CONFLICT', ownerKind: live.ownerKind, ownerTier: live.tier, clientTier,
          leaseTtlMs: INSTANCE_LEASE_TTL_MS,
        }, 409);
      }
      await pauseLease('INSTANCE_PREEMPTED');
      if (signal.aborted) return aborted();
    }
    if (remote && lan.session(c) !== session) return c.json({ error: 'Pairing required', code: 'PAIRING_REQUIRED' }, 401);
    if (ownerKind === 'electron' && lan.desktop(c) !== session) {
      return c.json({ error: 'Desktop session unavailable', code: 'INVALID_ELECTRON_PROOF' }, 403);
    }
    renewLease({ instanceId, ownerKind, tier: clientTier, session, expiresAt: Date.now() + INSTANCE_LEASE_TTL_MS });
    return c.json({
      ...(action === 'claim' ? { acquired: true } : { active: true }),
      ownerKind, ownerTier: clientTier, clientTier, leaseTtlMs: INSTANCE_LEASE_TTL_MS,
      authGeneration, lastAuthCompleted: getLastAuthCompletedSnapshot(),
    }, 200);
  });
}

const router = new Hono()
  .get('/api/health', (c) => {
    return c.json({
      status: 'ok',
      service: 'tsubasa-backend',
      lanFrontend: c.get('lanFrontend'),
      dbFingerprint,
      timestamp: Date.now(),
      sqlite: {
        journalMode,
      },
      runtime: getServerRuntimeInfo(),
    });
  })
  .post('/api/instance/claim', leaseInput, (c) => updateLease(c, c.req.valid('json'), 'claim'))
  .post('/api/instance/heartbeat', leaseInput, (c) => updateLease(c, c.req.valid('json'), 'heartbeat'))
  .post('/api/instance/release', async (c) => {
    let instanceId: string | undefined;
    try {
      const raw = await c.req.text();
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        instanceId = parseNonEmptyInstanceId(parsed?.instanceId);
      }
    } catch {
      return c.json({ released: false }, 400);
    }

    if (!instanceId) {
      return c.json({ released: false }, 400);
    }

    return serialize(async () => {
      const live = activeInstanceLease;
      const session = isRemoteRequest(c) ? lanAccess(c).session(c) : lanAccess(c).desktop(c, true);
      if (live?.instanceId !== instanceId || live.session !== session ||
        isRemoteRequest(c) !== (live.tier === 'mobile')) return c.json({ released: false });
      await pauseLease('INSTANCE_RELEASED');
      return c.json({ released: true });
    });
  });

export default router;
