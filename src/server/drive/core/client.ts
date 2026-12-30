import type { drive_v3 } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import { authPool } from './auth.js';
import { createDriveClient, getDriveEndpointBaseUrl, scaleDriveDelayMs } from './endpoint.js';
import { AccountAuthUnavailableError, formatDriveErrorMessage, isAuthInvalidError, withDriveRetry } from './errors.js';
import { db } from '../../db/index.js';
import { accounts } from '../../db/schema.js';
import { eq } from 'drizzle-orm';

export interface AccountSyncErrorEntry {
  message: string;
  timestamp: number;
}

let driveClientCache = new WeakMap<OAuth2Client, { endpoint: string | null; drive: drive_v3.Drive }>();
const lastSyncErrors = new Map<string, AccountSyncErrorEntry>();

export function recordAccountSyncError(accountId: string, err: unknown): void {
  const message = err !== undefined ? formatDriveErrorMessage(err) : 'Account sync error';
  lastSyncErrors.set(accountId, {
    message: message || 'Account sync error',
    timestamp: Date.now(),
  });
}

export function clearAccountSyncError(accountId: string): void {
  lastSyncErrors.delete(accountId);
}

export function getLastSyncErrorsSnapshot(): Record<string, AccountSyncErrorEntry> {
  const snapshot: Record<string, AccountSyncErrorEntry> = {};
  for (const [accountId, entry] of lastSyncErrors) {
    snapshot[accountId] = { ...entry };
  }
  return snapshot;
}

export async function markAccountSyncError(accountId: string, err?: unknown): Promise<void> {
  recordAccountSyncError(accountId, err);
  await db
    .update(accounts)
    .set({ syncState: 'error', updatedAt: new Date() })
    .where(eq(accounts.id, accountId));
}

const RECENT_DELETION_COOLDOWN_MS = 15_000;
const recentDeletionUntilMs = new Map<string, number>();

export function resetClientStateForTests(): void {
  driveClientCache = new WeakMap();
  recentDeletionUntilMs.clear();
  lastSyncErrors.clear();
}

export function markAccountQuotaDecreased(
  accountId: string,
  cooldownMs = RECENT_DELETION_COOLDOWN_MS
): void {
  recentDeletionUntilMs.set(accountId, Date.now() + scaleDriveDelayMs(cooldownMs));
}

export async function refreshAccountLiveQuota(
  accountId: string,
  options?: { minimumUsageBytes?: number }
): Promise<number | null> {
  if (!authPool.getRecord(accountId)?.authorized) {
    return null;
  }

  const drive = getDriveClient(accountId);
  let aboutRes: { data: drive_v3.Schema$About };
  try {
    aboutRes = await withDriveRetry(() => drive.about.get({ fields: 'storageQuota' }), {
      label: 'client.refreshAccountLiveQuota',
    });
  } catch (err) {
    if (isAuthInvalidError(err)) {
      await markAccountSyncError(accountId, err);
    }
    throw err;
  }
  const storage = aboutRes.data.storageQuota;

  const liveUsage = Number(storage?.usage ?? NaN);
  if (!Number.isFinite(liveUsage)) {
    return null;
  }

  const existing = await db.query.accounts.findFirst({
    where: eq(accounts.id, accountId),
  });
  if (!existing) {
    return null;
  }

  const untilMs = recentDeletionUntilMs.get(accountId) ?? 0;
  let nextUsage: number;
  if (Date.now() < untilMs) {
    // Clamp against stale pre-deletion Drive quota while Google's backend settles.
    nextUsage = Math.min(existing.quotaUsedBytes, liveUsage);
  } else {
    if (untilMs > 0) {
      recentDeletionUntilMs.delete(accountId);
    }
    nextUsage = liveUsage;
  }

  const minimumUsage = options?.minimumUsageBytes;
  if (minimumUsage !== undefined && Number.isFinite(minimumUsage) && minimumUsage > 0) {
    nextUsage = Math.max(nextUsage, minimumUsage);
  }

  const liveLimit = storage?.limit ? Number(storage.limit) : NaN;
  const nextLimit =
    Number.isFinite(liveLimit) && liveLimit > 0 ? liveLimit : existing.quotaLimitBytes;

  await db
    .update(accounts)
    .set({
      quotaUsedBytes: nextUsage,
      quotaLimitBytes: nextLimit,
      updatedAt: new Date(),
    })
    .where(eq(accounts.id, accountId));

  return nextUsage;
}

export function getDriveClient(clientOrId: string | OAuth2Client): drive_v3.Drive {
  const authClient =
    typeof clientOrId === 'string' ? authPool.getClient(clientOrId) : clientOrId;

  if (!authClient) {
    throw new AccountAuthUnavailableError(String(clientOrId));
  }

  const endpoint = getDriveEndpointBaseUrl();
  const cached = driveClientCache.get(authClient);
  if (cached && cached.endpoint === endpoint) {
    return cached.drive;
  }
  const drive = createDriveClient(authClient);
  driveClientCache.set(authClient, { endpoint, drive });
  return drive;
}

export async function getAccessToken(accountId: string): Promise<string> {
  const authClient = authPool.getClient(accountId);
  if (!authClient) {
    throw new AccountAuthUnavailableError(accountId);
  }
  const tokenInfo = await authClient.getAccessToken();
  if (!tokenInfo.token) {
    throw new Error(`Failed to acquire Google access token for account ${accountId}`);
  }
  return tokenInfo.token;
}
