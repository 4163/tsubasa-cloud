import {
  emitSuccess,
  requireConfirmation,
  resolvePoolArg,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatBytes, renderTable } from '../lib/format.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from '../lib/redact.js';

interface StoredShareLink {
  batchFolderName: string;
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  driveFolderId: string;
  webViewLink: string;
  filesCount: number;
  bytesAllocated: number;
}

export async function handleShare(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa share <list|clear>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (subcommand === 'list') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for share list.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const pool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
    const qs = pool ? `?poolId=${pool.id}` : '';
    const res = await ctx.transport.requestJson<{ links: StoredShareLink[] }>(
      `/api/share/links${qs}`
    );

    const links = (res.links ?? []).map((link) => {
      const accountRef = toAccountRef(link.accountId);
      if (ctx.flags.showEmails) {
        return { accountRef, ...link };
      }
      return {
        accountRef,
        ...link,
        accountEmail: maskEmail(link.accountEmail),
        accountDisplayName: scrubEmailsInString(link.accountDisplayName),
      };
    });

    const table = renderTable(
      links,
      [
        { key: 'batchFolderName', header: 'BATCH' },
        { key: 'accountRef', header: 'REF' },
        { key: 'accountEmail', header: 'EMAIL' },
        { key: 'filesCount', header: 'FILES', align: 'right' },
        { key: 'bytesAllocated', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.bytesAllocated) },
        { key: 'webViewLink', header: 'LINK' },
      ],
      { emptyMessage: 'No active Share Pool links found.' }
    );

    emitSuccess(ctx, { links }, table);
    return;
  }

  if (subcommand === 'clear') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for share clear.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const poolsRes = await ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools');
    const sharePool = (poolsRes.pools ?? []).find((p) => p.isSharePool);
    if (!sharePool) {
      throw new CliError('POOL_NOT_FOUND', 'Share Pool does not exist.', {
        exitCode: EXIT_CODES.NOT_FOUND,
      });
    }

    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'share clear',
          sharePoolId: sharePool.id,
          filesCount: sharePool.fileCount,
          totalBytes: sharePool.totalBytes,
        },
        `[dry-run] clear Share Pool (id=${sharePool.id}, files=${sharePool.fileCount}, size=${formatBytes(sharePool.totalBytes)})`
      );
      return;
    }

    await requireConfirmation(
      ctx,
      `clear all items and links from Share Pool (id=${sharePool.id})`
    );

    const res = await ctx.transport.requestJson<{
      sharePoolId: number;
      filesRemoved: number;
      foldersRemoved: number;
      bytesReclaimed: number;
      warnings: string[];
    }>(`/api/pools/${sharePool.id}/clear-share`, { method: 'POST' });

    if (res.warnings?.length && !ctx.flags.json && !ctx.flags.quiet) {
      for (const warning of res.warnings) {
        ctx.stderr.write(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}\n`);
      }
    }

    emitSuccess(
      ctx,
      res,
      `Cleared Share Pool: removed ${res.filesRemoved} file(s), ${res.foldersRemoved} folder(s), reclaimed ${formatBytes(res.bytesReclaimed)}.`
    );
    return;
  }

  throw new CliError(
    'USAGE_ERROR',
    `Unknown share subcommand '${subcommand}'. Expected list or clear.`,
    { exitCode: EXIT_CODES.USAGE }
  );
}
