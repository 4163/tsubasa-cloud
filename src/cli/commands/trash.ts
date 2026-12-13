import {
  emitSuccess,
  formatTimestamp,
  readStdinLines,
  requireConfirmation,
  resolvePoolArg,
  type CliContext,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatAccountCell, formatBytes, renderTable } from '../lib/format.js';

type TrashedFileRow = {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  accountId: string;
  trashedAt: number | null;
};

export async function handleTrash(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa trash <list|restore|purge>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (subcommand === 'list') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for trash list.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const pool = await resolvePoolArg(ctx);
    const res = await ctx.transport.requestJson<{ files: TrashedFileRow[] }>(
      `/api/trash?poolId=${pool.id}`
    );
    const files = res.files ?? [];
    const table = renderTable(
      files,
      [
        { key: 'id', header: 'ID' },
        { key: 'virtualPath', header: 'PATH' },
        { key: 'sizeBytes', header: 'SIZE', align: 'right', format: (f) => formatBytes(f.sizeBytes) },
        {
          key: 'accountId',
          header: 'ACCOUNT',
          format: (f) => formatAccountCell(f.accountId, ctx.flags.showEmails),
        },
        { key: 'trashedAt', header: 'TRASHED', format: (f) => formatTimestamp(f.trashedAt) },
      ],
      { emptyMessage: `Trash is empty in pool '${pool.slug}'.` }
    );
    emitSuccess(ctx, { poolId: pool.id, poolSlug: pool.slug, files }, table);
    return;
  }

  if (subcommand === 'restore') {
    let useStdin = false;
    const positionals: string[] = [];
    for (const token of rest) {
      if (token === '--stdin') {
        useStdin = true;
        continue;
      }
      if (token.startsWith('-')) {
        throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for trash restore.`, {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      positionals.push(token);
    }
    const stdinLines = useStdin ? await readStdinLines() : [];
    const ids = [...positionals, ...stdinLines];
    if (ids.length === 0) {
      throw new CliError('USAGE_ERROR', 'Usage: tsubasa trash restore <ids...>', {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        { dryRun: true, action: 'trash restore', ids },
        `[dry-run] restore ${ids.length} trashed file(s)`
      );
      return;
    }

    const restored: unknown[] = [];
    for (const id of ids) {
      const item = await ctx.transport.requestJson(`/api/files/${encodeURIComponent(id)}/restore`, {
        method: 'POST',
      });
      restored.push(item);
    }
    emitSuccess(ctx, { restored }, `Restored ${restored.length} file(s).`);
    return;
  }

  if (subcommand === 'purge') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for trash purge.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const pool = await resolvePoolArg(ctx);

    if (ctx.flags.dryRun) {
      const res = await ctx.transport.requestJson<{ files: TrashedFileRow[] }>(
        `/api/trash?poolId=${pool.id}`
      );
      const files = res.files ?? [];
      const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'trash purge',
          poolId: pool.id,
          poolSlug: pool.slug,
          filesToPurge: files.length,
          bytesToReclaim: totalBytes,
        },
        `[dry-run] purge ${files.length} trashed file(s) (${formatBytes(totalBytes)}) from pool '${pool.slug}'`
      );
      return;
    }

    await requireConfirmation(
      ctx,
      `permanently purge all trashed files in pool '${pool.slug}' (id=${pool.id})`
    );
    const report = await ctx.transport.requestJson<{ filesPurged: number; bytesReclaimed: number }>(
      `/api/trash/empty?poolId=${pool.id}`,
      { method: 'DELETE' }
    );
    emitSuccess(
      ctx,
      { poolId: pool.id, poolSlug: pool.slug, ...report },
      `Purged ${report.filesPurged} file(s), reclaimed ${formatBytes(report.bytesReclaimed)}.`
    );
    return;
  }

  throw new CliError(
    'USAGE_ERROR',
    `Unknown trash subcommand '${subcommand}'. Expected list, restore, or purge.`,
    { exitCode: EXIT_CODES.USAGE }
  );
}
