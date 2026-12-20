import {
  emitSuccess,
  parseBoundedInt,
  readFlagValue,
  readInlineFlagValue,
  requireConfirmation,
  resolveAccountArg,
  type CliContext,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { renderTable } from '../lib/format.js';
import { scrubEmailsInString, toAccountRef } from '../lib/redact.js';

type OutboxEntryRow = {
  id: string;
  accountId: string;
  poolId: number | null;
  opType: string;
  driveFileId: string | null;
  status: string;
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

interface OutboxListResponse {
  entries: OutboxEntryRow[];
  summary: {
    counts: {
      pending: number;
      processing: number;
      failed: number;
      dead: number;
    };
  };
}

const VALID_OUTBOX_STATUSES = new Set(['pending', 'processing', 'failed', 'dead']);

export async function handleOutbox(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa outbox <list|retry|drop>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (subcommand === 'list') {
    let status: string | undefined;
    let accountSelector: string | undefined;
    let limit: number | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === '--status') {
        status = readFlagValue(rest, i, '--status').trim().toLowerCase();
        i += 1;
        continue;
      }
      if (token.startsWith('--status=')) {
        status = readInlineFlagValue(token, '--status').toLowerCase();
        continue;
      }
      if (token === '--account') {
        accountSelector = readFlagValue(rest, i, '--account');
        i += 1;
        continue;
      }
      if (token.startsWith('--account=')) {
        accountSelector = readInlineFlagValue(token, '--account');
        continue;
      }
      if (token === '--limit') {
        limit = parseBoundedInt(readFlagValue(rest, i, '--limit'), '--limit', { min: 1, max: 1000 });
        i += 1;
        continue;
      }
      if (token.startsWith('--limit=')) {
        limit = parseBoundedInt(readInlineFlagValue(token, '--limit'), '--limit', { min: 1, max: 1000 });
        continue;
      }
      throw new CliError('USAGE_ERROR', `Unknown argument '${token}' for outbox list.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    if (status && !VALID_OUTBOX_STATUSES.has(status)) {
      throw new CliError(
        'VALIDATION_ERROR',
        "Flag --status must be 'pending', 'processing', 'failed', or 'dead'.",
        { exitCode: EXIT_CODES.USAGE }
      );
    }

    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (accountSelector) {
      const acc = await resolveAccountArg(ctx, accountSelector);
      params.set('accountId', acc.accountId);
    }
    if (limit !== undefined) params.set('limit', String(limit));

    const qs = params.toString();
    const res = await ctx.transport.requestJson<OutboxListResponse>(
      `/api/sync/outbox${qs ? `?${qs}` : ''}`
    );

    const entries = res.entries ?? [];
    const counts = res.summary.counts;
    const header = `Outbox: pending=${counts.pending} processing=${counts.processing} failed=${counts.failed} dead=${counts.dead}`;
    const table = renderTable(
      entries,
      [
        { key: 'id', header: 'ID' },
        { key: 'status', header: 'STATUS' },
        { key: 'opType', header: 'OP' },
        {
          key: 'accountId',
          header: 'ACCOUNT',
          format: (r) => toAccountRef(r.accountId),
        },
        { key: 'attempts', header: 'TRIES', align: 'right' },
        {
          key: 'lastError',
          header: 'LAST ERROR',
          format: (r) => {
            if (!r.lastError) return '-';
            return ctx.flags.showEmails ? r.lastError : scrubEmailsInString(r.lastError);
          },
        },
      ],
      { emptyMessage: 'No outbox entries match the filter.' }
    );

    emitSuccess(ctx, res, `${header}\n${table}`);
    return;
  }

  if (subcommand === 'retry') {
    let accountSelector: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === '--account') {
        accountSelector = readFlagValue(rest, i, '--account');
        i += 1;
        continue;
      }
      if (token.startsWith('--account=')) {
        accountSelector = readInlineFlagValue(token, '--account');
        continue;
      }
      throw new CliError('USAGE_ERROR', `Unknown argument '${token}' for outbox retry.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const account = accountSelector ? await resolveAccountArg(ctx, accountSelector) : null;
    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'outbox retry',
          accountRef: account?.accountRef ?? null,
          accountId: account?.accountId ?? null,
        },
        `[dry-run] retry outbox entries${account ? ` for ${account.accountRef}` : ''}`
      );
      return;
    }

    const res = await ctx.transport.requestJson<Record<string, unknown>>('/api/sync/outbox/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(account ? { accountId: account.accountId } : {}),
    });

    emitSuccess(ctx, res, `Queued outbox retry${account ? ` for ${account.accountRef}` : ''}.`);
    return;
  }

  if (subcommand === 'drop') {
    let force = false;
    let accountSelector: string | undefined;
    const positionals: string[] = [];

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === '--force') {
        force = true;
        continue;
      }
      if (token === '--account') {
        accountSelector = readFlagValue(rest, i, '--account');
        i += 1;
        continue;
      }
      if (token.startsWith('--account=')) {
        accountSelector = readInlineFlagValue(token, '--account');
        continue;
      }
      if (token.startsWith('-')) {
        throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for outbox drop.`, {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      positionals.push(token);
    }

    if (positionals.length > 1) {
      throw new CliError('USAGE_ERROR', 'Usage: tsubasa outbox drop [id] [--force]', {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const entryId = positionals[0];
    if (entryId && accountSelector) {
      throw new CliError('USAGE_ERROR', 'Cannot combine an explicit entry [id] with --account.', {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const account = accountSelector ? await resolveAccountArg(ctx, accountSelector) : null;

    if (ctx.flags.dryRun) {
      const listRes = await ctx.transport.requestJson<OutboxListResponse>('/api/sync/outbox?limit=1000');
      const entries = listRes.entries ?? [];
      const counts = listRes.summary.counts;
      const totalCount = counts.pending + counts.processing + counts.failed + counts.dead;
      const truncated = totalCount > entries.length;
      if (entryId) {
        const match = entries.find((e) => e.id === entryId);
        if (!match) {
          if (truncated) {
            const warning = `Outbox has ${totalCount} entries; entry '${entryId}' was not found in the first ${entries.length} inspected rows.`;
            if (!ctx.flags.json && !ctx.flags.quiet) {
              ctx.stderr.write(`Warning: ${warning}\n`);
            }
            emitSuccess(
              ctx,
              {
                dryRun: true,
                action: 'outbox drop',
                id: entryId,
                found: false,
                truncated: true,
                totalCount,
                inspectedCount: entries.length,
                force,
                warning,
              },
              `[dry-run] outbox entry ${entryId} not verified (truncated at ${entries.length}/${totalCount} rows)`
            );
            return;
          }
          throw new CliError('NOT_FOUND', `Outbox entry '${entryId}' not found.`, {
            exitCode: EXIT_CODES.NOT_FOUND,
          });
        }
        const isPending = match.status === 'pending' || match.status === 'processing';
        emitSuccess(
          ctx,
          {
            dryRun: true,
            action: 'outbox drop',
            id: entryId,
            status: match.status,
            force,
            blocked: isPending && !force,
          },
          `[dry-run] drop outbox entry ${entryId} (status=${match.status})${isPending && !force ? ' [requires --force]' : ''}`
        );
        return;
      }

      const targetStatuses = force ? (['dead', 'failed', 'pending'] as const) : (['dead', 'failed'] as const);
      const statusLabel = targetStatuses.join(', ');
      if (!account) {
        const wouldDropCount = targetStatuses.reduce((sum, s) => sum + counts[s], 0);
        emitSuccess(
          ctx,
          {
            dryRun: true,
            action: 'outbox drop',
            force,
            accountId: null,
            wouldDropCount,
          },
          `[dry-run] drop ${wouldDropCount} outbox entry(s) (${statusLabel})`
        );
        return;
      }

      const targetStatusSet = new Set<string>(targetStatuses);
      const matching = entries.filter(
        (e) => targetStatusSet.has(e.status) && e.accountId === account.accountId
      );
      const warning = truncated
        ? `Outbox has ${totalCount} entries; --account dry-run count reflects only the first ${entries.length} inspected rows.`
        : null;
      if (warning && !ctx.flags.json && !ctx.flags.quiet) {
        ctx.stderr.write(`Warning: ${warning}\n`);
      }
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'outbox drop',
          force,
          accountId: account.accountId,
          wouldDropCount: matching.length,
          ...(truncated ? { truncated: true, totalCount, inspectedCount: entries.length, warning } : {}),
        },
        `[dry-run] drop ${matching.length}${truncated ? '+' : ''} outbox entry(s) (${statusLabel})${truncated ? ' [truncated]' : ''}`
      );
      return;
    }

    const targetLabel = entryId
      ? `drop outbox entry '${entryId}'${force ? ' (with --force)' : ''}`
      : `drop ${force ? 'dead, failed, and pending' : 'dead and failed'} outbox entries${account ? ` for ${account.accountRef}` : ''}`;
    await requireConfirmation(ctx, targetLabel);

    if (entryId) {
      const qs = force ? '?force=true' : '';
      const res = await ctx.transport.requestJson<{
        deleted: boolean;
        id: string;
        status: string;
        warning: string | null;
      }>(`/api/sync/outbox/${encodeURIComponent(entryId)}${qs}`, {
        method: 'DELETE',
      });
      if (res.warning && !ctx.flags.json && !ctx.flags.quiet) {
        const safeWarning = ctx.flags.showEmails ? res.warning : scrubEmailsInString(res.warning);
        ctx.stderr.write(`Warning: ${safeWarning}\n`);
      }
      emitSuccess(ctx, res, `Dropped outbox entry ${res.id} (status=${res.status}).`);
      return;
    }

    const params = new URLSearchParams();
    if (force) params.set('force', 'true');
    if (account) params.set('accountId', account.accountId);
    const qs = params.toString();

    const res = await ctx.transport.requestJson<{
      deletedCount: number;
      droppedPendingCount: number;
      warning: string | null;
    }>(`/api/sync/outbox${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });
    if (res.warning && !ctx.flags.json && !ctx.flags.quiet) {
      const safeWarning = ctx.flags.showEmails ? res.warning : scrubEmailsInString(res.warning);
      ctx.stderr.write(`Warning: ${safeWarning}\n`);
    }
    emitSuccess(
      ctx,
      res,
      `Dropped ${res.deletedCount} outbox entry(s)${res.droppedPendingCount > 0 ? ` (${res.droppedPendingCount} pending)` : ''}.`
    );
    return;
  }

  throw new CliError(
    'USAGE_ERROR',
    `Unknown outbox subcommand '${subcommand}'. Expected list, retry, or drop.`,
    { exitCode: EXIT_CODES.USAGE }
  );
}
