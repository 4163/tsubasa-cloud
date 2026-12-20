import {
  emitSuccess,
  readFlagValue,
  readInlineFlagValue,
  resolveAccountArg,
  resolvePoolArg,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatBytes, renderTable } from '../lib/format.js';
import { maskEmail, toAccountRef } from '../lib/redact.js';

interface LocalAuditResponse {
  ok: boolean;
  poolId?: number | null;
  integrity: { ok: boolean; messages: string[] };
  orphanFolderFiles: Array<{ id: string; poolId: number; virtualPath: string; folderId: string }>;
  orphanAccountFiles: Array<{ id: string; poolId: number; virtualPath: string; accountId: string }>;
  accountQuotaChecks: Array<{
    accountId: string;
    email: string;
    poolId: number;
    quotaLimitBytes: number;
    quotaUsedBytes: number;
    usableLimitBytes: number;
    indexedBytes: number;
    driftBytes: number;
    overCeilingBytes: number;
    isOverCeiling: boolean;
  }>;
  overCeilingAccounts: Array<{ accountId: string; overCeilingBytes: number }>;
  outbox: {
    counts: { pending: number; processing: number; failed: number; dead: number };
  };
}

interface DupesResponse {
  by: 'hash' | 'name-size';
  poolId: number | null;
  groupCount: number;
  duplicateFileCount: number;
  wastedBytes: number;
  groups: Array<{
    key: string;
    hash: string | null;
    name: string | null;
    sizeBytes: number;
    count: number;
    wastedBytes: number;
    files: Array<{
      id: string;
      poolId: number;
      virtualPath: string;
      name: string;
      sizeBytes: number;
      accountId: string;
    }>;
  }>;
}

export async function handleAudit(ctx: CliContext, args: string[]): Promise<void> {
  let sawLocal = false;
  let sawRemote = false;
  let remote = false;
  let refresh = false;
  let accountSelector: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--local') {
      sawLocal = true;
      remote = false;
      continue;
    }
    if (token === '--remote') {
      sawRemote = true;
      remote = true;
      continue;
    }
    if (token === '--refresh') {
      refresh = true;
      continue;
    }
    if (token === '--account') {
      accountSelector = readFlagValue(args, i, '--account');
      i += 1;
      continue;
    }
    if (token.startsWith('--account=')) {
      accountSelector = readInlineFlagValue(token, '--account');
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for audit.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (!accountSelector) {
      accountSelector = token;
      continue;
    }
    throw new CliError('USAGE_ERROR', `Unexpected argument '${token}' for audit.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (sawLocal && sawRemote) {
    throw new CliError('USAGE_ERROR', 'Cannot combine --local and --remote on audit.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (!remote) {
    if (accountSelector || refresh) {
      throw new CliError(
        'USAGE_ERROR',
        'Flags --refresh and account selector require --remote on audit.',
        { exitCode: EXIT_CODES.USAGE }
      );
    }

    const scopedPool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
    const qs = scopedPool ? `?poolId=${scopedPool.id}` : '';
    const audit = await ctx.transport.requestJson<LocalAuditResponse>(`/api/sync/audit/local${qs}`);
    const lines = [
      `Local Audit${scopedPool ? ` (pool: ${scopedPool.slug}, id=${scopedPool.id})` : ''}: ${audit.ok ? 'OK' : 'ISSUES FOUND'}`,
      `SQLite Integrity: ${audit.integrity.ok ? 'ok' : audit.integrity.messages.join('; ')}`,
      `Orphan Folder Files: ${audit.orphanFolderFiles.length}`,
      `Orphan Account Files: ${audit.orphanAccountFiles.length}`,
      `Over-Ceiling Accounts: ${audit.overCeilingAccounts.length}`,
      `Outbox: pending=${audit.outbox.counts.pending} failed=${audit.outbox.counts.failed} dead=${audit.outbox.counts.dead}`,
    ];

    if (audit.accountQuotaChecks.length > 0) {
      lines.push('');
      lines.push(
        renderTable(audit.accountQuotaChecks, [
          { key: 'accountId', header: 'REF', format: (r) => toAccountRef(r.accountId) },
          {
            key: 'email',
            header: 'EMAIL',
            format: (r) => (ctx.flags.showEmails ? r.email : maskEmail(r.email)),
          },
          { key: 'poolId', header: 'POOL', align: 'right' },
          { key: 'quotaUsedBytes', header: 'QUOTA USED', align: 'right', format: (r) => formatBytes(r.quotaUsedBytes) },
          { key: 'indexedBytes', header: 'INDEXED', align: 'right', format: (r) => formatBytes(r.indexedBytes) },
          { key: 'driftBytes', header: 'DRIFT', align: 'right', format: (r) => formatBytes(r.driftBytes) },
          { key: 'isOverCeiling', header: 'OVER CEILING', format: (r) => (r.isOverCeiling ? 'YES' : 'no') },
        ])
      );
    }

    emitSuccess(
      ctx,
      {
        mode: 'local',
        ...(scopedPool ? { poolSlug: scopedPool.slug } : {}),
        ...audit,
      },
      lines.join('\n')
    );
    return;
  }

  const poolsRes = await ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools');
  const sharePoolIds = new Set((poolsRes.pools ?? []).filter((p) => p.isSharePool).map((p) => p.id));

  let targetAccounts: Array<{ accountId: string; accountRef: string }>;
  if (accountSelector) {
    const acc = await resolveAccountArg(ctx, accountSelector);
    if (sharePoolIds.has(acc.poolId)) {
      throw new CliError(
        'SHARE_POOL_READ_ONLY',
        'Remote discrepancy scan is disabled for Share Pool accounts.',
        { exitCode: EXIT_CODES.CONFLICT }
      );
    }
    targetAccounts = [{ accountId: acc.accountId, accountRef: acc.accountRef }];
  } else {
    const scopedPool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
    if (scopedPool?.isSharePool) {
      throw new CliError(
        'SHARE_POOL_READ_ONLY',
        'Remote discrepancy scan is disabled on Share Pool.',
        { exitCode: EXIT_CODES.CONFLICT }
      );
    }
    const accRes = await ctx.transport.requestJson<{
      accounts: Array<{ accountId: string; authorized: boolean; poolId: number }>;
    }>(scopedPool ? `/api/accounts?poolId=${scopedPool.id}` : '/api/accounts');
    targetAccounts = (accRes.accounts ?? [])
      .filter((a) => a.authorized && !sharePoolIds.has(a.poolId))
      .map((a) => ({ accountId: a.accountId, accountRef: toAccountRef(a.accountId) }));
  }

  const reports: Array<{ accountRef: string; accountId: string; report: Record<string, unknown> }> = [];
  for (const target of targetAccounts) {
    const qs = refresh ? '?refresh=1' : '';
    const report = await ctx.transport.requestJson<Record<string, unknown>>(
      `/api/sync/external-changes/${encodeURIComponent(target.accountId)}${qs}`
    );
    reports.push({
      accountRef: target.accountRef,
      accountId: target.accountId,
      report,
    });
  }

  const summaryRows = reports.map((r) => ({
    accountRef: r.accountRef,
    email: ctx.flags.showEmails ? r.accountId : maskEmail(r.accountId),
    scannedCount: typeof r.report.scannedFiles === 'number' ? r.report.scannedFiles : 0,
    missingCount: Array.isArray(r.report.missingRemote) ? r.report.missingRemote.length : 0,
    unindexedCount: Array.isArray(r.report.unindexed) ? r.report.unindexed.length : 0,
    modifiedCount: Array.isArray(r.report.modified) ? r.report.modified.length : 0,
    overCeilingCount: Array.isArray(r.report.overCeiling) ? r.report.overCeiling.length : 0,
    conflictCount: Array.isArray(r.report.conflicts) ? r.report.conflicts.length : 0,
  }));

  const table = renderTable(
    summaryRows,
    [
      { key: 'accountRef', header: 'REF' },
      { key: 'email', header: 'EMAIL' },
      { key: 'scannedCount', header: 'SCANNED', align: 'right' },
      { key: 'missingCount', header: 'MISSING', align: 'right' },
      { key: 'unindexedCount', header: 'UNINDEXED', align: 'right' },
      { key: 'modifiedCount', header: 'MODIFIED', align: 'right' },
      { key: 'overCeilingCount', header: 'OVER CEILING', align: 'right' },
      { key: 'conflictCount', header: 'CONFLICTS', align: 'right' },
    ],
    { emptyMessage: 'No authorized standard-pool accounts to scan.' }
  );

  emitSuccess(ctx, { mode: 'remote', accounts: reports }, table);
}

export async function handleDupes(ctx: CliContext, args: string[]): Promise<void> {
  let by: 'hash' | 'name-size' = 'hash';

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--by') {
      const val = readFlagValue(args, i, '--by').toLowerCase();
      if (val !== 'hash' && val !== 'name-size') {
        throw new CliError('VALIDATION_ERROR', "Flag --by must be 'hash' or 'name-size'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      by = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--by=')) {
      const val = token.slice('--by='.length).toLowerCase();
      if (val !== 'hash' && val !== 'name-size') {
        throw new CliError('VALIDATION_ERROR', "Flag --by must be 'hash' or 'name-size'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      by = val;
      continue;
    }
    throw new CliError('USAGE_ERROR', `Unknown argument '${token}' for dupes.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const pool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
  const params = new URLSearchParams({ by });
  if (pool) {
    params.set('poolId', String(pool.id));
  }

  const res = await ctx.transport.requestJson<DupesResponse>(`/api/files/dupes?${params.toString()}`);
  const header = `Duplicate groups (${res.by}): ${res.groupCount} | Files: ${res.duplicateFileCount} | Reclaimable: ${formatBytes(res.wastedBytes)}`;
  const table = renderTable(
    res.groups ?? [],
    [
      { key: 'key', header: 'KEY' },
      { key: 'count', header: 'COPIES', align: 'right' },
      { key: 'sizeBytes', header: 'EACH', align: 'right', format: (g) => formatBytes(g.sizeBytes) },
      { key: 'wastedBytes', header: 'WASTED', align: 'right', format: (g) => formatBytes(g.wastedBytes) },
      {
        key: 'files',
        header: 'PATHS',
        format: (g) => g.files.map((f) => f.virtualPath).join(', '),
      },
    ],
    { emptyMessage: 'No duplicates found.' }
  );

  emitSuccess(ctx, res, `${header}\n${table}`);
}
