import { SAFETY_BUFFER_LABEL } from '../../../shared/storageLimits.js';
import type {
  AccountStorageSummary,
  AccountTransferStats,
  PooledStorageOverview,
} from '../../../shared/domainTypes.js';
import {
  emitSuccess,
  fetchAccountCandidates,
  resolveAccountArg,
  resolvePoolArg,
  type CliContext,
  type PoolInfo,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import { formatBytes, renderTable } from '../../lib/format.js';
import { maskEmail, toAccountRef } from '../../lib/redact.js';
import {
  handleAccountEvacuate,
  handleAccountMovePool,
  handleAccountRemove,
} from './evacuate.js';

interface QuotaRefreshResponse {
  accountId: string;
  email: string;
  poolId: number;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  headroomBytes: number;
  syncState: string;
}

async function fetchStorageByAccount(
  ctx: CliContext,
  poolIds: readonly number[]
): Promise<Map<string, AccountStorageSummary>> {
  const uniqueIds = Array.from(new Set(poolIds));
  const overviews = await Promise.all(
    uniqueIds.map((pid) =>
      ctx.transport.requestJson<PooledStorageOverview>(`/api/storage/overview?poolId=${pid}`)
    )
  );
  const map = new Map<string, AccountStorageSummary>();
  for (const ov of overviews) {
    for (const acc of ov.accounts ?? []) {
      map.set(acc.id, acc);
    }
  }
  return map;
}

type AccountMovePoolMode = 'empty' | 'with-files' | 'share-pool' | 'requires-auth';

function deriveMovePoolMode(acc: {
  canSwitchPool: boolean;
  authorized: boolean;
  isSharePool: boolean;
}): AccountMovePoolMode {
  if (acc.canSwitchPool) return 'empty';
  if (acc.isSharePool) return 'share-pool';
  if (!acc.authorized) return 'requires-auth';
  return 'with-files';
}

function formatMovePoolDetail(mode: AccountMovePoolMode): string {
  switch (mode) {
    case 'empty':
      return 'empty (direct)';
    case 'with-files':
      return 'with-files (pass --with-files or --evacuate; preview with --dry-run)';
    case 'share-pool':
      return 'share-pool (populated Share Pool accounts cannot use --with-files)';
    case 'requires-auth':
      return 'requires-auth (authorize and sync before --with-files)';
  }
}

export async function handleAccountList(ctx: CliContext, args: string[]): Promise<void> {
  if (args.length > 0) {
    throw new CliError('USAGE_ERROR', `Unexpected argument '${args[0]}' for account list.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const scopedPool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
  const [accounts, poolsRes] = await Promise.all([
    fetchAccountCandidates(ctx, scopedPool?.id),
    ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools'),
  ]);

  const poolById = new Map((poolsRes.pools ?? []).map((p) => [p.id, p]));
  const storageMap = await fetchStorageByAccount(
    ctx,
    accounts.map((a) => a.poolId)
  );

  const enriched = accounts.map((acc) => {
    const st = storageMap.get(acc.accountId);
    const pool = poolById.get(acc.poolId);
    return {
      accountRef: acc.accountRef,
      accountId: acc.accountId,
      email: st?.email ?? acc.email,
      poolId: acc.poolId,
      poolSlug: pool?.slug ?? String(acc.poolId),
      authorized: acc.authorized,
      isDisabled: acc.isDisabled,
      canSwitchPool: acc.canSwitchPool,
      movePoolMode: deriveMovePoolMode({
        canSwitchPool: acc.canSwitchPool,
        authorized: acc.authorized,
        isSharePool: Boolean(pool?.isSharePool),
      }),
      syncState: st?.syncState ?? (acc.authorized ? 'unhydrated' : 'unauthorized'),
      quotaLimitBytes: st?.quotaLimitBytes ?? 0,
      quotaUsedBytes: st?.quotaUsedBytes ?? 0,
      usableLimitBytes: st?.usableLimitBytes ?? 0,
      headroomBytes: st?.headroomBytes ?? 0,
      tsubasaUsedBytes: st?.tsubasaUsedBytes ?? 0,
    };
  });

  const table = renderTable(
    enriched,
    [
      { key: 'accountRef', header: 'REF' },
      {
        key: 'email',
        header: 'EMAIL',
        format: (r) => (ctx.flags.showEmails ? r.email : maskEmail(r.email)),
      },
      { key: 'poolSlug', header: 'POOL' },
      {
        key: 'authorized',
        header: 'AUTH',
        format: (r) => (r.authorized ? 'yes' : 'no'),
      },
      {
        key: 'syncState',
        header: 'STATUS',
        format: (r) => (r.isDisabled ? 'disabled' : r.syncState),
      },
      {
        key: 'quotaUsedBytes',
        header: 'USED',
        align: 'right',
        format: (r) => formatBytes(r.quotaUsedBytes),
      },
      {
        key: 'headroomBytes',
        header: 'HEADROOM',
        align: 'right',
        format: (r) => formatBytes(r.headroomBytes),
      },
      {
        key: 'canSwitchPool',
        header: 'EMPTY',
        format: (r) => (r.canSwitchPool ? 'yes' : 'no'),
      },
      {
        key: 'movePoolMode',
        header: 'MOVE',
      },
    ],
    { emptyMessage: 'No accounts found.' }
  );

  emitSuccess(ctx, { accounts: enriched }, table);
}

export async function handleAccountShow(ctx: CliContext, args: string[]): Promise<void> {
  const positionals: string[] = [];
  for (const token of args) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account show.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa account show <account>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const acc = await resolveAccountArg(ctx, positionals[0]);
  const [poolsRes, storageMap, transferStats] = await Promise.all([
    ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools'),
    fetchStorageByAccount(ctx, [acc.poolId]),
    ctx.transport.requestJson<AccountTransferStats>(
      `/api/storage/transfer-stats/${encodeURIComponent(acc.accountId)}`
    ),
  ]);

  const st = storageMap.get(acc.accountId);
  const pool = (poolsRes.pools ?? []).find((p) => p.id === acc.poolId);
  const payload = {
    accountRef: acc.accountRef,
    accountId: acc.accountId,
    email: st?.email ?? acc.email,
    displayName: st?.displayName ?? null,
    poolId: acc.poolId,
    poolSlug: pool?.slug ?? null,
    authorized: acc.authorized,
    isDisabled: acc.isDisabled,
    canSwitchPool: acc.canSwitchPool,
    movePoolMode: deriveMovePoolMode({
      canSwitchPool: acc.canSwitchPool,
      authorized: acc.authorized,
      isSharePool: Boolean(pool?.isSharePool),
    }),
    sourceFile: acc.sourceFile,
    syncState: st?.syncState ?? (acc.authorized ? 'unhydrated' : 'unauthorized'),
    quotaLimitBytes: st?.quotaLimitBytes ?? 0,
    quotaUsedBytes: st?.quotaUsedBytes ?? 0,
    usableLimitBytes: st?.usableLimitBytes ?? 0,
    headroomBytes: st?.headroomBytes ?? 0,
    tsubasaUsedBytes: st?.tsubasaUsedBytes ?? 0,
    transferStats: st?.transferStats ?? transferStats,
  };

  const displayEmail = ctx.flags.showEmails ? payload.email : maskEmail(payload.email);
  const stats = payload.transferStats;
  const lines = [
    `Account Ref:    ${payload.accountRef}`,
    `Email:          ${displayEmail}`,
    `Pool:           ${pool ? `${pool.slug} (id=${pool.id})` : `id=${acc.poolId}`}`,
    `Authorized:     ${payload.authorized ? 'yes' : 'no'}`,
    `Enabled:        ${payload.isDisabled ? 'no (disabled)' : 'yes'}`,
    `Sync State:     ${payload.syncState}`,
    `Empty (Switch): ${payload.canSwitchPool ? 'yes' : 'no'}`,
    `Move Pool:      ${formatMovePoolDetail(payload.movePoolMode)}`,
    `Quota Used:     ${formatBytes(payload.quotaUsedBytes)} / ${formatBytes(payload.quotaLimitBytes)}`,
    `Usable Limit:   ${formatBytes(payload.usableLimitBytes)} (${SAFETY_BUFFER_LABEL} reserve)`,
    `Headroom:       ${formatBytes(payload.headroomBytes)}`,
    `Tsubasa Used:   ${formatBytes(payload.tsubasaUsedBytes)}`,
    `24h Uploaded:   ${formatBytes(stats.uploadedBytes24h)} / ${formatBytes(stats.dailyUploadLimitBytes)}`,
    `24h Downloaded: ${formatBytes(stats.downloadedBytes24h)}`,
    `24h Remaining:  ${formatBytes(stats.remainingUploadBytes24h)}`,
  ];

  emitSuccess(ctx, payload, lines.join('\n'));
}

export async function handleAccountQuota(ctx: CliContext, args: string[]): Promise<void> {
  let refresh = false;
  const positionals: string[] = [];

  for (const token of args) {
    if (token === '--refresh') {
      refresh = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account quota.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length > 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa account quota [account] [--refresh]', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const scopedPool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
  const targets =
    positionals.length === 1
      ? [await resolveAccountArg(ctx, positionals[0], scopedPool?.id)]
      : await fetchAccountCandidates(ctx, scopedPool?.id);

  if (refresh && ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: 'account quota refresh',
        accounts: targets.map((a) => ({
          accountRef: a.accountRef,
          accountId: a.accountId,
          authorized: a.authorized,
        })),
      },
      `[dry-run] refresh live quota for ${targets.length} account(s)`
    );
    return;
  }

  let rows: Array<{
    accountRef: string;
    accountId: string;
    email: string;
    poolId: number;
    quotaLimitBytes: number;
    quotaUsedBytes: number;
    usableLimitBytes: number;
    headroomBytes: number;
    syncState: string;
    refreshed: boolean;
  }> = [];

  if (refresh) {
    for (const acc of targets) {
      const refreshed = await ctx.transport.requestJson<QuotaRefreshResponse>(
        `/api/accounts/${encodeURIComponent(acc.accountId)}/quota/refresh`,
        { method: 'POST' }
      );
      rows.push({
        accountRef: toAccountRef(refreshed.accountId),
        accountId: refreshed.accountId,
        email: refreshed.email,
        poolId: refreshed.poolId,
        quotaLimitBytes: refreshed.quotaLimitBytes,
        quotaUsedBytes: refreshed.quotaUsedBytes,
        usableLimitBytes: refreshed.usableLimitBytes,
        headroomBytes: refreshed.headroomBytes,
        syncState: refreshed.syncState,
        refreshed: true,
      });
    }
  } else {
    const storageMap = await fetchStorageByAccount(
      ctx,
      targets.map((a) => a.poolId)
    );
    rows = targets.map((acc) => {
      const st = storageMap.get(acc.accountId);
      return {
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        email: st?.email ?? acc.email,
        poolId: acc.poolId,
        quotaLimitBytes: st?.quotaLimitBytes ?? 0,
        quotaUsedBytes: st?.quotaUsedBytes ?? 0,
        usableLimitBytes: st?.usableLimitBytes ?? 0,
        headroomBytes: st?.headroomBytes ?? 0,
        syncState: st?.syncState ?? (acc.authorized ? 'unhydrated' : 'unauthorized'),
        refreshed: false,
      };
    });
  }

  const table = renderTable(
    rows,
    [
      { key: 'accountRef', header: 'REF' },
      {
        key: 'email',
        header: 'EMAIL',
        format: (r) => (ctx.flags.showEmails ? r.email : maskEmail(r.email)),
      },
      { key: 'poolId', header: 'POOL', align: 'right' },
      { key: 'quotaUsedBytes', header: 'USED', align: 'right', format: (r) => formatBytes(r.quotaUsedBytes) },
      { key: 'usableLimitBytes', header: 'USABLE', align: 'right', format: (r) => formatBytes(r.usableLimitBytes) },
      { key: 'quotaLimitBytes', header: 'LIMIT', align: 'right', format: (r) => formatBytes(r.quotaLimitBytes) },
      { key: 'headroomBytes', header: 'HEADROOM', align: 'right', format: (r) => formatBytes(r.headroomBytes) },
      { key: 'syncState', header: 'SYNC' },
    ],
    { emptyMessage: 'No accounts found.' }
  );

  const payload = rows.length === 1 && positionals.length === 1 ? rows[0] : { accounts: rows };
  emitSuccess(ctx, payload, table);
}

async function toggleAccountEnabled(
  ctx: CliContext,
  args: string[],
  enable: boolean
): Promise<void> {
  const actionName = enable ? 'enable' : 'disable';
  const positionals: string[] = [];
  for (const token of args) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for account ${actionName}.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    throw new CliError('USAGE_ERROR', `Usage: tsubasa account ${actionName} <account>`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const acc = await resolveAccountArg(ctx, positionals[0]);
  const masked = ctx.flags.showEmails ? acc.email : maskEmail(acc.email);

  if (ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      {
        dryRun: true,
        action: `account ${actionName}`,
        accountRef: acc.accountRef,
        accountId: acc.accountId,
        currentlyDisabled: acc.isDisabled,
      },
      `[dry-run] ${actionName} account ${acc.accountRef} (${masked})`
    );
    return;
  }

  const res = await ctx.transport.requestJson<Record<string, unknown>>(
    `/api/accounts/${encodeURIComponent(acc.accountId)}/${actionName}`,
    { method: 'POST' }
  );

  emitSuccess(
    ctx,
    { accountRef: acc.accountRef, accountId: acc.accountId, ...res },
    `${enable ? 'Enabled' : 'Disabled'} account ${acc.accountRef} (${masked}).`
  );
}

export async function handleAccountEnable(ctx: CliContext, args: string[]): Promise<void> {
  return toggleAccountEnabled(ctx, args, true);
}

export async function handleAccountDisable(ctx: CliContext, args: string[]): Promise<void> {
  return toggleAccountEnabled(ctx, args, false);
}

export async function handleAccount(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa account <list|show|quota|enable|disable|evacuate|move-pool|remove>',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  switch (subcommand) {
    case 'list':
      return handleAccountList(ctx, rest);
    case 'show':
      return handleAccountShow(ctx, rest);
    case 'quota':
      return handleAccountQuota(ctx, rest);
    case 'enable':
      return handleAccountEnable(ctx, rest);
    case 'disable':
      return handleAccountDisable(ctx, rest);
    case 'evacuate':
      return handleAccountEvacuate(ctx, rest);
    case 'move-pool':
      return handleAccountMovePool(ctx, rest);
    case 'remove':
      return handleAccountRemove(ctx, rest);
    default:
      throw new CliError(
        'USAGE_ERROR',
        `Unknown account subcommand '${subcommand}'. Expected list, show, quota, enable, disable, evacuate, move-pool, or remove.`,
        { exitCode: EXIT_CODES.USAGE }
      );
  }
}
