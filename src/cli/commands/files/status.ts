import type {
  AccountStorageSummary,
  PooledStorageOverview,
} from '../../../shared/domainTypes.js';
import {
  emitSuccess,
  selectPoolFromList,
  type AccountListItem,
  type CliContext,
  type PoolInfo,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import { formatBytes, formatDuration, renderTable } from '../../lib/format.js';
import { maskEmail, toAccountRef } from '../../lib/redact.js';

interface ServerRuntimeInfo {
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  nodeVersion: string;
  entrypoint: string | null;
}

function parseServerRuntimeInfo(raw: unknown): ServerRuntimeInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.pid !== 'number' ||
    !Number.isInteger(candidate.pid) ||
    candidate.pid <= 0 ||
    typeof candidate.startedAt !== 'string' ||
    typeof candidate.uptimeSeconds !== 'number' ||
    !Number.isFinite(candidate.uptimeSeconds) ||
    candidate.uptimeSeconds < 0 ||
    typeof candidate.nodeVersion !== 'string' ||
    (candidate.entrypoint !== null && typeof candidate.entrypoint !== 'string')
  ) {
    return null;
  }
  return {
    pid: candidate.pid,
    startedAt: candidate.startedAt,
    uptimeSeconds: candidate.uptimeSeconds,
    nodeVersion: candidate.nodeVersion,
    entrypoint: candidate.entrypoint,
  };
}

async function fetchServerRuntime(ctx: CliContext): Promise<ServerRuntimeInfo | null> {
  if (ctx.transport.mode !== 'http') {
    return null;
  }
  try {
    const res = await ctx.transport.requestJson<{ runtime?: unknown }>('/api/health');
    return parseServerRuntimeInfo(res?.runtime);
  } catch {
    return null;
  }
}

function formatServerRuntimeLine(server: ServerRuntimeInfo): string {
  const duration = formatDuration(server.uptimeSeconds * 1000);
  return server.entrypoint
    ? `Server: PID ${server.pid}, up ${duration} (${server.entrypoint})`
    : `Server: PID ${server.pid}, up ${duration}`;
}

interface OutboxStatusSummary {
  counts: {
    pending: number;
    processing: number;
    failed: number;
    dead: number;
  };
}

export async function handleStatus(ctx: CliContext, args: string[]): Promise<void> {
  if (args.length > 0) {
    throw new CliError('USAGE_ERROR', `Unexpected argument '${args[0]}' for status.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const [poolsRes, accountsRes, outboxRes, serverRuntime] = await Promise.all([
    ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools'),
    ctx.transport.requestJson<{ accounts: AccountListItem[] }>('/api/accounts'),
    ctx.transport.requestJson<OutboxStatusSummary>('/api/sync/status'),
    fetchServerRuntime(ctx),
  ]);

  let targetPools = poolsRes.pools ?? [];
  if (ctx.flags.pool) {
    const selector = ctx.flags.pool.trim() || process.env.TSUBASA_POOL?.trim() || '';
    const selected = selectPoolFromList(targetPools, selector);
    targetPools = targetPools.filter((p) => p.id === selected.id);
  }

  const overviews = await Promise.all(
    targetPools.map((p) =>
      ctx.transport.requestJson<PooledStorageOverview>(`/api/storage/overview?poolId=${p.id}`)
    )
  );
  const overviewByPoolId = new Map(overviews.map((ov) => [ov.poolId, ov]));

  const storageAccById = new Map<string, AccountStorageSummary>();
  for (const ov of overviews) {
    for (const acc of ov.accounts) {
      storageAccById.set(acc.id, acc);
    }
  }

  const targetPoolIds = new Set(targetPools.map((p) => p.id));
  const filteredAccounts = (accountsRes.accounts ?? []).filter((a) => targetPoolIds.has(a.poolId));

  const poolRows = targetPools.map((p) => {
    const ov = overviewByPoolId.get(p.id);
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      isSharePool: p.isSharePool,
      accountCount: p.accountCount,
      fileCount: p.fileCount,
      totalLimitBytes: ov?.totalLimitBytes ?? 0,
      totalUsedBytes: ov?.totalUsedBytes ?? 0,
      totalHeadroomBytes: ov?.totalHeadroomBytes ?? 0,
      totalTsubasaUsedBytes: ov?.totalTsubasaUsedBytes ?? 0,
    };
  });

  const accountRows = filteredAccounts.map((acc) => {
    const st = storageAccById.get(acc.accountId);
    return {
      accountRef: toAccountRef(acc.accountId),
      accountId: acc.accountId,
      email: st?.email ?? acc.accountId,
      poolId: acc.poolId,
      authorized: acc.authorized,
      isDisabled: acc.isDisabled,
      syncState: st?.syncState ?? (acc.authorized ? 'unhydrated' : 'unauthorized'),
      quotaLimitBytes: st?.quotaLimitBytes ?? 0,
      quotaUsedBytes: st?.quotaUsedBytes ?? 0,
      headroomBytes: st?.headroomBytes ?? 0,
      canSwitchPool: acc.canSwitchPool,
    };
  });

  const totals = {
    poolCount: poolRows.length,
    accountCount: accountRows.length,
    authorizedAccountCount: accountRows.filter((a) => a.authorized).length,
    activeAccountCount: accountRows.filter((a) => a.authorized && !a.isDisabled).length,
    fileCount: poolRows.reduce((sum, p) => sum + p.fileCount, 0),
    totalLimitBytes: poolRows.reduce((sum, p) => sum + p.totalLimitBytes, 0),
    totalUsedBytes: poolRows.reduce((sum, p) => sum + p.totalUsedBytes, 0),
    totalHeadroomBytes: poolRows.reduce((sum, p) => sum + p.totalHeadroomBytes, 0),
    totalTsubasaUsedBytes: poolRows.reduce((sum, p) => sum + p.totalTsubasaUsedBytes, 0),
  };

  const payload = {
    transport: {
      mode: ctx.transport.mode,
      serverUrl: ctx.transport.serverUrl,
      homeDir: ctx.transport.homeDir,
      dbFingerprint: ctx.transport.dbFingerprint,
    },
    server: serverRuntime,
    totals,
    outbox: outboxRes.counts,
    pools: poolRows,
    accounts: accountRows,
  };

  const lines: string[] = [
    `Transport: ${ctx.transport.mode}${ctx.transport.serverUrl ? ` (${ctx.transport.serverUrl})` : ''}`,
    ...(serverRuntime ? [formatServerRuntimeLine(serverRuntime)] : []),
    `Pools: ${totals.poolCount} | Accounts: ${totals.activeAccountCount}/${totals.accountCount} active | Files: ${totals.fileCount}`,
    `Storage: ${formatBytes(totals.totalUsedBytes)} / ${formatBytes(totals.totalLimitBytes)} used (${formatBytes(totals.totalHeadroomBytes)} headroom)`,
    `Outbox: pending=${outboxRes.counts.pending} processing=${outboxRes.counts.processing} failed=${outboxRes.counts.failed} dead=${outboxRes.counts.dead}`,
  ];

  if (poolRows.length > 0) {
    lines.push('');
    lines.push(
      renderTable(poolRows, [
        { key: 'id', header: 'ID', align: 'right' },
        { key: 'slug', header: 'SLUG' },
        { key: 'name', header: 'NAME' },
        { key: 'accountCount', header: 'ACCOUNTS', align: 'right' },
        { key: 'fileCount', header: 'FILES', align: 'right' },
        { key: 'totalUsedBytes', header: 'USED', align: 'right', format: (r) => formatBytes(r.totalUsedBytes) },
        { key: 'totalHeadroomBytes', header: 'HEADROOM', align: 'right', format: (r) => formatBytes(r.totalHeadroomBytes) },
      ])
    );
  }

  if (accountRows.length > 0) {
    lines.push('');
    lines.push(
      renderTable(accountRows, [
        { key: 'accountRef', header: 'REF' },
        {
          key: 'email',
          header: 'EMAIL',
          format: (r) => (ctx.flags.showEmails ? r.email : maskEmail(r.email)),
        },
        { key: 'poolId', header: 'POOL', align: 'right' },
        {
          key: 'syncState',
          header: 'STATUS',
          format: (r) => (!r.authorized ? 'unauthorized' : r.isDisabled ? 'disabled' : r.syncState),
        },
        { key: 'quotaUsedBytes', header: 'USED', align: 'right', format: (r) => formatBytes(r.quotaUsedBytes) },
        { key: 'headroomBytes', header: 'HEADROOM', align: 'right', format: (r) => formatBytes(r.headroomBytes) },
      ])
    );
  }

  emitSuccess(ctx, payload, lines.join('\n'));
}
