import { db, sqlite, buildDirectoryPrefixBounds, chunkArray } from '../db/index.js';
import { accounts, files, pools, transferLogs } from '../db/schema.js';
import { eq, and, gt, gte, lt, or, sql, asc, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  DAILY_UPLOAD_LIMIT_BYTES,
  DAILY_UPLOAD_LIMIT_GB,
  MAX_SINGLE_FILE_BYTES,
  MAX_SINGLE_FILE_GB,
  MAX_SINGLE_FILE_LABEL,
  ROLLING_WINDOW_MS,
  SAFETY_BUFFER_BYTES,
  SAFETY_BUFFER_LABEL,
  SAFETY_BUFFER_MB,
} from '../../shared/storageLimits.js';
import type {
  AccountStorageSummary,
  AccountTransferStats,
  ClusterTransferOverview,
  EmptyShareAccount,
  PooledStorageOverview,
  SystemStorageBreakdown,
} from '../../shared/domainTypes.js';

export {
  DAILY_UPLOAD_LIMIT_BYTES,
  DAILY_UPLOAD_LIMIT_GB,
  MAX_SINGLE_FILE_BYTES,
  MAX_SINGLE_FILE_GB,
  MAX_SINGLE_FILE_LABEL,
  ROLLING_WINDOW_MS,
  SAFETY_BUFFER_BYTES,
  SAFETY_BUFFER_LABEL,
  SAFETY_BUFFER_MB,
};

export type {
  AccountStorageSummary,
  AccountTransferStats,
  ClusterTransferOverview,
  EmptyShareAccount,
  PooledStorageOverview,
  SystemStorageBreakdown,
};

export function calculateUsableLimit(quotaLimitBytes: number): number {
  return Math.max(0, quotaLimitBytes - SAFETY_BUFFER_BYTES);
}

export function calculateHeadroom(quotaLimitBytes: number, quotaUsedBytes: number): number {
  const usable = calculateUsableLimit(quotaLimitBytes);
  return Math.max(0, usable - quotaUsedBytes);
}

export function isOverCeiling(quotaLimitBytes: number, quotaUsedBytes: number): boolean {
  return quotaUsedBytes > calculateUsableLimit(quotaLimitBytes);
}

const inFlightAccountReservations = new Map<string, { diskBytes: number; transferBytes: number }>();

export function getInFlightAccountReservation(accountId: string): number {
  return inFlightAccountReservations.get(accountId)?.diskBytes ?? 0;
}

export function getInFlightAccountReservationsSnapshot(): Record<string, number> {
  return Object.fromEntries(Array.from(inFlightAccountReservations, ([id, res]) => [id, res.diskBytes]));
}

export function resetInFlightAccountReservationsForTests(): void {
  inFlightAccountReservations.clear();
}

export interface CapacityRelease {
  (): void;
  accountForLoggedBytes: (loggedBytes: number) => void;
}

export function reserveAccountCapacity(accountId: string, bytes: number, loggedBytes = 0): CapacityRelease {
  const diskBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let transferBytes = Math.max(0, diskBytes - loggedBytes);
  const totals = inFlightAccountReservations.get(accountId) ?? { diskBytes: 0, transferBytes: 0 };
  totals.diskBytes += diskBytes;
  totals.transferBytes += transferBytes;
  if (diskBytes) inFlightAccountReservations.set(accountId, totals);

  let released = false;
  function release() {
    if (released) return;
    released = true;
    totals.diskBytes -= diskBytes;
    totals.transferBytes -= transferBytes;
    if (!totals.diskBytes && inFlightAccountReservations.get(accountId) === totals) {
      inFlightAccountReservations.delete(accountId);
    }
  }
  release.accountForLoggedBytes = (recorded: number) => {
    if (released) return;
    const remaining = Math.max(0, diskBytes - recorded);
    totals.transferBytes += remaining - transferBytes;
    transferBytes = remaining;
  };
  return release;
}

export function applyInFlightReservation(
  accountId: string,
  rawHeadroom: number,
  rawTransferStats: AccountTransferStats
): { headroomBytes: number; transferStats: AccountTransferStats } {
  const reserved = inFlightAccountReservations.get(accountId);
  if (!reserved) {
    return { headroomBytes: rawHeadroom, transferStats: rawTransferStats };
  }

  const headroomBytes = Math.max(0, rawHeadroom - reserved.diskBytes);
  const remainingUploadBytes24h = Math.max(0, rawTransferStats.remainingUploadBytes24h - reserved.transferBytes);
  return {
    headroomBytes,
    transferStats: {
      ...rawTransferStats,
      remainingUploadBytes24h,
      isUploadRateLimited: remainingUploadBytes24h <= 0,
    },
  };
}

function buildAccountTransferStatsFromAggregates(
  accountId: string,
  uploadedBytes24h: number,
  activeTransferCount24h: number,
  oldestTransferTimestamp: number | null,
  latestTransferTimestamp: number | null,
  nextExpiringBytes: number | null,
  downloadedBytes24h: number,
  nowMs: number
): AccountTransferStats {
  const remainingUploadBytes24h = Math.max(0, DAILY_UPLOAD_LIMIT_BYTES - uploadedBytes24h);
  const isUploadRateLimited = remainingUploadBytes24h <= 0;

  let nextResetMs: number | null = null;
  let fullResetMs: number | null = null;

  if (activeTransferCount24h > 0 && oldestTransferTimestamp !== null && latestTransferTimestamp !== null) {
    nextResetMs = Math.max(0, oldestTransferTimestamp + ROLLING_WINDOW_MS - nowMs);
    fullResetMs = Math.max(0, latestTransferTimestamp + ROLLING_WINDOW_MS - nowMs);
  }

  return {
    accountId,
    rollingWindowMs: ROLLING_WINDOW_MS,
    uploadedBytes24h,
    remainingUploadBytes24h,
    dailyUploadLimitBytes: DAILY_UPLOAD_LIMIT_BYTES,
    isUploadRateLimited,
    downloadedBytes24h,
    oldestTransferTimestamp,
    latestTransferTimestamp,
    nextResetMs,
    fullResetMs,
    nextExpiringBytes: activeTransferCount24h > 0 ? nextExpiringBytes : null,
    activeTransferCount24h,
  };
}

function buildEmptyTransferStats(accountId: string): AccountTransferStats {
  return buildAccountTransferStatsFromAggregates(accountId, 0, 0, null, null, null, 0, 0);
}

export function getTransferStatsByAccountMapSync(
  accountIds: string[],
  nowMs = Date.now()
): Map<string, AccountTransferStats> {
  return loadTransferStats(accountIds, nowMs).statsByAccount;
}

function loadTransferStats(accountIds: string[], nowMs: number) {
  const result = new Map<string, AccountTransferStats>();
  let earliestExpiryMs = Infinity;
  const uniqueAccountIds = Array.from(new Set(accountIds));

  const windowStart = nowMs - ROLLING_WINDOW_MS;
  const uploadByAccount = new Map<
    string,
    {
      uploadedBytes24h: number;
      activeTransferCount24h: number;
      oldestTransferTimestamp: number | null;
      latestTransferTimestamp: number | null;
    }
  >();

  const expiringPairs = [];
  for (const idChunk of chunkArray(uniqueAccountIds, 400)) {
    const uploadAggregates = db
      .select({
        accountId: transferLogs.accountId,
        uploadedBytes24h: sql<number>`coalesce(sum(${transferLogs.byteCount}), 0)`,
        activeTransferCount24h: sql<number>`count(*)`,
        oldestTransferTimestamp: sql<number | null>`min(${transferLogs.timestamp})`,
        latestTransferTimestamp: sql<number | null>`max(${transferLogs.timestamp})`,
      })
      .from(transferLogs)
      .where(
        and(
          inArray(transferLogs.accountId, idChunk),
          eq(transferLogs.transferType, 'upload'),
          gt(transferLogs.timestamp, windowStart)
        )
      )
      .groupBy(transferLogs.accountId)
      .all();

    for (const row of uploadAggregates) {
      const count = Number(row.activeTransferCount24h || 0);
      const oldestTs = row.oldestTransferTimestamp !== null ? Number(row.oldestTransferTimestamp) : null;
      const latestTs = row.latestTransferTimestamp !== null ? Number(row.latestTransferTimestamp) : null;
      uploadByAccount.set(row.accountId, {
        uploadedBytes24h: Number(row.uploadedBytes24h || 0),
        activeTransferCount24h: count,
        oldestTransferTimestamp: oldestTs,
        latestTransferTimestamp: latestTs,
      });
      if (count > 0 && oldestTs !== null) {
        earliestExpiryMs = Math.min(earliestExpiryMs, oldestTs + ROLLING_WINDOW_MS);
        expiringPairs.push(and(eq(transferLogs.accountId, row.accountId), eq(transferLogs.timestamp, oldestTs)));
      }
    }
  }

  const expiringByAccount = new Map<string, number>();
  for (const pairChunk of chunkArray(expiringPairs, 400)) {
    const expiringRows = db
      .select({
        accountId: transferLogs.accountId,
        nextExpiringBytes: sql<number>`coalesce(sum(${transferLogs.byteCount}), 0)`,
      })
      .from(transferLogs)
      .where(and(eq(transferLogs.transferType, 'upload'), or(...pairChunk)))
      .groupBy(transferLogs.accountId)
      .all();

    for (const row of expiringRows) {
      expiringByAccount.set(row.accountId, Number(row.nextExpiringBytes || 0));
    }
  }

  const downloadsByAccount = new Map<string, number>();
  for (const idChunk of chunkArray(uniqueAccountIds, 400)) {
    const allDownloadTotals = db
      .select({
        accountId: transferLogs.accountId,
        totalBytes: sql<number>`coalesce(sum(${transferLogs.byteCount}), 0)`,
        oldestDownloadTimestamp: sql<number>`min(${transferLogs.timestamp})`,
      })
      .from(transferLogs)
      .where(
        and(
          inArray(transferLogs.accountId, idChunk),
          eq(transferLogs.transferType, 'download'),
          gt(transferLogs.timestamp, windowStart)
        )
      )
      .groupBy(transferLogs.accountId)
      .all();

    for (const row of allDownloadTotals) {
      earliestExpiryMs = Math.min(earliestExpiryMs, row.oldestDownloadTimestamp + ROLLING_WINDOW_MS);
      downloadsByAccount.set(row.accountId, Number(row.totalBytes || 0));
    }
  }

  for (const accountId of uniqueAccountIds) {
    const upload = uploadByAccount.get(accountId);
    const downloadedBytes24h = downloadsByAccount.get(accountId) ?? 0;
    if (!upload || upload.activeTransferCount24h === 0) {
      result.set(
        accountId,
        buildAccountTransferStatsFromAggregates(accountId, 0, 0, null, null, null, downloadedBytes24h, nowMs)
      );
      continue;
    }

    result.set(
      accountId,
      buildAccountTransferStatsFromAggregates(
        accountId,
        upload.uploadedBytes24h,
        upload.activeTransferCount24h,
        upload.oldestTransferTimestamp,
        upload.latestTransferTimestamp,
        expiringByAccount.get(accountId) ?? 0,
        downloadedBytes24h,
        nowMs
      )
    );
  }

  return { statsByAccount: result, earliestExpiryMs };
}

export async function getTransferStatsByAccountMap(
  accountIds: string[],
  nowMs = Date.now()
): Promise<Map<string, AccountTransferStats>> {
  return getTransferStatsByAccountMapSync(accountIds, nowMs);
}

export async function getAccountTransferStats(
  accountId: string,
  nowMs = Date.now()
): Promise<AccountTransferStats> {
  const statsMap = await getTransferStatsByAccountMap([accountId], nowMs);
  return statsMap.get(accountId) ?? buildEmptyTransferStats(accountId);
}

const PRUNE_COOLDOWN_MS = 600_000;
const PRUNE_INSERT_THRESHOLD = 500;
let lastPruneAtMs = 0;
let insertsSincePrune = 0;

type BaseOverview = Omit<PooledStorageOverview, 'totalHeadroomBytes' | 'clusterTransfer'>;

interface CachedOverviewEntry {
  dbVersion: number;
  cachedAtMs: number;
  earliestExpiryMs: number;
  value: BaseOverview;
}

export interface OverviewCacheDebugEntry {
  key: string;
  dbVersion: number;
  cachedAtMs: number;
  earliestExpiryMs: number;
}

const MAX_OVERVIEW_CACHE_TTL_MS = 30_000;
const overviewCache = new Map<number, CachedOverviewEntry>();
const totalChangesStmt = sqlite.prepare('SELECT total_changes() as c');

export function getDbTotalChanges(): number {
  return (totalChangesStmt.get() as { c: number }).c;
}

export function getOverviewCacheDebugSnapshot(): OverviewCacheDebugEntry[] {
  return Array.from(overviewCache.entries(), ([poolId, entry]) => ({
    key: String(poolId),
    dbVersion: entry.dbVersion,
    cachedAtMs: entry.cachedAtMs,
    earliestExpiryMs: entry.earliestExpiryMs,
  }));
}

export function resetQuotaStateForTests(): void {
  overviewCache.clear();
  lastPruneAtMs = 0;
  insertsSincePrune = 0;
}

export function invalidatePooledStorageOverview(poolId?: number): void {
  if (poolId === undefined) {
    overviewCache.clear();
  } else {
    overviewCache.delete(poolId);
  }
}

export async function pruneOldTransferLogs(nowMs = Date.now()): Promise<void> {
  const cutoff = nowMs - 7 * ROLLING_WINDOW_MS;
  await db.delete(transferLogs).where(sql`${transferLogs.timestamp} < ${cutoff}`);
}

export function recordTransferSync(
  accountId: string,
  transferType: 'upload' | 'download',
  byteCount: number,
  timestamp = Date.now(),
  poolId?: number,
  transferId?: string
): void {
  if (!Number.isFinite(byteCount) || byteCount <= 0) {
    return;
  }

  const result = db.insert(transferLogs)
    .values({
      id: transferId ?? randomUUID(),
      accountId,
      transferType,
      byteCount,
      timestamp,
    })
    .onConflictDoNothing({ target: transferLogs.id })
    .run();
  if (!result.changes) return;

  invalidatePooledStorageOverview(poolId);

  insertsSincePrune++;
  if (
    Math.abs(timestamp - lastPruneAtMs) >= PRUNE_COOLDOWN_MS ||
    insertsSincePrune >= PRUNE_INSERT_THRESHOLD
  ) {
    lastPruneAtMs = timestamp;
    insertsSincePrune = 0;
    pruneOldTransferLogs(timestamp).catch((err) => {
      console.warn('Transfer logs pruning warning:', err instanceof Error ? err.message : String(err));
    });
  }
}

export async function recordTransfer(
  accountId: string,
  transferType: 'upload' | 'download',
  byteCount: number,
  timestamp = Date.now(),
  poolId?: number
): Promise<void> {
  recordTransferSync(accountId, transferType, byteCount, timestamp, poolId);
}

function getSystemStorageBreakdownSync(poolId = 1): SystemStorageBreakdown {
  const { lower, upper } = buildDirectoryPrefixBounds('/.tsubasa');
  const systemFileRecords = db
    .select({
      count: sql<number>`count(*)`,
      totalBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)`,
    })
    .from(files)
    .where(
      and(
        eq(files.poolId, poolId),
        eq(files.isTrashed, false),
        gte(files.virtualPath, lower),
        lt(files.virtualPath, upper)
      )
    )
    .all();

  const row = systemFileRecords[0];
  return {
    systemFilesCount: Number(row?.count || 0),
    systemBytesTotal: Number(row?.totalBytes || 0),
  };
}

export async function getSystemStorageBreakdown(poolId = 1): Promise<SystemStorageBreakdown> {
  return getSystemStorageBreakdownSync(poolId);
}

function projectOverviewAtTime(base: BaseOverview, nowMs: number): PooledStorageOverview {
  let totalHeadroom = 0;
  let totalUploaded24h = 0;
  let totalRemainingDailyTransfer = 0;
  let rateLimitedCount = 0;
  let activeAccountsCount = 0;

  const projectedAccounts = base.accounts.map((acc) => {
    const { headroomBytes, transferStats: rawStats } = applyInFlightReservation(
      acc.id, acc.headroomBytes, acc.transferStats
    );

    let nextResetMs = rawStats.nextResetMs;
    let fullResetMs = rawStats.fullResetMs;
    if (
      rawStats.activeTransferCount24h > 0 &&
      rawStats.oldestTransferTimestamp !== null &&
      rawStats.latestTransferTimestamp !== null
    ) {
      nextResetMs = Math.max(0, rawStats.oldestTransferTimestamp + ROLLING_WINDOW_MS - nowMs);
      fullResetMs = Math.max(0, rawStats.latestTransferTimestamp + ROLLING_WINDOW_MS - nowMs);
    }

    const { remainingUploadBytes24h, isUploadRateLimited } = rawStats;
    const transferStats: AccountTransferStats = {
      ...rawStats,
      nextResetMs,
      fullResetMs,
    };

    const isActiveAccount = !acc.isDisabled && acc.syncState !== 'error';
    if (isActiveAccount) {
      activeAccountsCount++;
      totalHeadroom += headroomBytes;
      totalUploaded24h += transferStats.uploadedBytes24h;
      totalRemainingDailyTransfer += remainingUploadBytes24h;
      if (isUploadRateLimited) {
        rateLimitedCount++;
      }
    }

    return {
      ...acc,
      headroomBytes,
      transferStats,
    };
  });

  return {
    ...base,
    totalHeadroomBytes: totalHeadroom,
    clusterTransfer: {
      totalUploadedBytes24h: totalUploaded24h,
      totalRemainingUploadBytes24h: totalRemainingDailyTransfer,
      dailyUploadLimitBytes: activeAccountsCount * DAILY_UPLOAD_LIMIT_BYTES,
      rateLimitedAccountsCount: rateLimitedCount,
    },
    accounts: projectedAccounts,
  };
}

export function getPooledStorageOverviewSync(poolId = 1, nowMs = Date.now()): PooledStorageOverview {
  const dbVersion = getDbTotalChanges();
  const cached = overviewCache.get(poolId);
  if (
    cached &&
    cached.dbVersion === dbVersion &&
    nowMs >= cached.cachedAtMs &&
    nowMs < cached.earliestExpiryMs
  ) {
    return projectOverviewAtTime(cached.value, nowMs);
  }

  const { allAccounts, systemStorage, activeFiles, transfers } = sqlite.transaction(() => {
    const accountsRows = db
      .select({
        id: accounts.id,
        email: accounts.email,
        displayName: accounts.displayName,
        avatarUrl: accounts.avatarUrl,
        poolId: accounts.poolId,
        quotaLimitBytes: accounts.quotaLimitBytes,
        quotaUsedBytes: accounts.quotaUsedBytes,
        syncState: accounts.syncState,
        isDisabled: accounts.isDisabled,
        hasFiles: sql<number>`EXISTS (SELECT 1 FROM files WHERE files.account_id = accounts.id)`,
      })
      .from(accounts)
      .where(eq(accounts.poolId, poolId))
      .orderBy(asc(accounts.email))
      .all();

    const breakdown = getSystemStorageBreakdownSync(poolId);

    const fileRows = db
      .select({
        accountId: files.accountId,
        totalBytes: sql<number>`coalesce(sum(${files.sizeBytes}), 0)`,
      })
      .from(files)
      .where(and(eq(files.poolId, poolId), eq(files.isTrashed, false)))
      .groupBy(files.accountId)
      .all();

    return {
      allAccounts: accountsRows,
      systemStorage: breakdown,
      activeFiles: fileRows,
      transfers: loadTransferStats(accountsRows.map((acc) => acc.id), nowMs),
    };
  })();

  const tsubasaUsedByAccount = new Map<string, number>();
  let totalTsubasaUsed = 0;
  for (const row of activeFiles) {
    const bytes = Number(row.totalBytes || 0);
    tsubasaUsedByAccount.set(row.accountId, bytes);
    totalTsubasaUsed += bytes;
  }

  let totalLimit = 0;
  let totalUsed = 0;

  const accountSummaries: AccountStorageSummary[] = [];

  for (const acc of allAccounts) {
    totalLimit += acc.quotaLimitBytes;
    totalUsed += acc.quotaUsedBytes;

    const usableLimit = calculateUsableLimit(acc.quotaLimitBytes);
    const headroom = calculateHeadroom(acc.quotaLimitBytes, acc.quotaUsedBytes);
    const transferStats =
      transfers.statsByAccount.get(acc.id) ?? buildEmptyTransferStats(acc.id);
    const tsubasaUsed = tsubasaUsedByAccount.get(acc.id) || 0;

    accountSummaries.push({
      id: acc.id,
      email: acc.email,
      displayName: acc.displayName,
      avatarUrl: acc.avatarUrl,
      poolId: acc.poolId,
      canSwitchPool: !acc.hasFiles,
      quotaLimitBytes: acc.quotaLimitBytes,
      quotaUsedBytes: acc.quotaUsedBytes,
      usableLimitBytes: usableLimit,
      headroomBytes: headroom,
      tsubasaUsedBytes: tsubasaUsed,
      syncState: acc.syncState,
      isDisabled: acc.isDisabled ?? false,
      transferStats,
    });
  }

  const baseOverview: BaseOverview = {
    poolId,
    totalAccounts: allAccounts.length,
    totalLimitBytes: totalLimit,
    totalUsedBytes: totalUsed,
    totalTsubasaUsedBytes: totalTsubasaUsed,
    systemStorage,
    accounts: accountSummaries,
  };

  if (getDbTotalChanges() === dbVersion) {
    overviewCache.set(poolId, {
      dbVersion,
      cachedAtMs: nowMs,
      earliestExpiryMs: Math.min(nowMs + MAX_OVERVIEW_CACHE_TTL_MS, transfers.earliestExpiryMs),
      value: baseOverview,
    });
  }

  return projectOverviewAtTime(baseOverview, nowMs);
}

export async function getPooledStorageOverview(poolId = 1, nowMs = Date.now()): Promise<PooledStorageOverview> {
  return getPooledStorageOverviewSync(poolId, nowMs);
}

export async function getEmptyAccountsAcrossAllPools(
  nowMs = Date.now(),
  authorizedAccountIds?: ReadonlySet<string>
): Promise<EmptyShareAccount[]> {
  const emptyAccounts = await db
    .select({
      id: accounts.id,
      email: accounts.email,
      displayName: accounts.displayName,
      avatarUrl: accounts.avatarUrl,
      quotaLimitBytes: accounts.quotaLimitBytes,
      quotaUsedBytes: accounts.quotaUsedBytes,
      syncState: accounts.syncState,
      isDisabled: accounts.isDisabled,
      currentPoolId: pools.id,
      currentPoolName: pools.name,
      currentPoolIsShare: pools.isSharePool,
    })
    .from(accounts)
    .innerJoin(pools, eq(accounts.poolId, pools.id))
    .where(sql`NOT EXISTS (SELECT 1 FROM files WHERE files.account_id = accounts.id)`)
    .orderBy(asc(pools.isSharePool), asc(pools.sortOrder), asc(pools.id), asc(accounts.email));

  const transferStatsByAccount = await getTransferStatsByAccountMap(
    emptyAccounts.map((acc) => acc.id),
    nowMs
  );

  const results: EmptyShareAccount[] = [];
  for (const acc of emptyAccounts) {
    const usableLimitBytes = calculateUsableLimit(acc.quotaLimitBytes);
    const { headroomBytes, transferStats } = applyInFlightReservation(
      acc.id,
      calculateHeadroom(acc.quotaLimitBytes, acc.quotaUsedBytes),
      transferStatsByAccount.get(acc.id) ?? buildEmptyTransferStats(acc.id)
    );
    const authorized = authorizedAccountIds ? authorizedAccountIds.has(acc.id) : false;

    results.push({
      id: acc.id,
      email: acc.email,
      displayName: acc.displayName,
      avatarUrl: acc.avatarUrl,
      currentPoolId: acc.currentPoolId,
      currentPoolName: acc.currentPoolName,
      currentPoolIsShare: Boolean(acc.currentPoolIsShare),
      quotaLimitBytes: acc.quotaLimitBytes,
      quotaUsedBytes: acc.quotaUsedBytes,
      usableLimitBytes,
      headroomBytes,
      syncState: acc.syncState,
      isDisabled: acc.isDisabled ?? false,
      authorized,
      transferStats,
    });
  }

  return results;
}

