import fs from 'node:fs';
import path from 'node:path';
import { emitSuccess, type CliContext } from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { formatBytes } from '../lib/format.js';

function resolveRealPathOrAncestor(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;

  try {
    return realpathFn(resolved);
  } catch {
  }

  const tailSegments: string[] = [];
  let current = resolved;

  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    tailSegments.unshift(path.basename(current));
    current = parent;

    try {
      const realAncestor = realpathFn(current);
      return path.join(realAncestor, ...tailSegments);
    } catch {
      continue;
    }
  }
}

function canonicalizePath(targetPath: string): string {
  const canonical = path.normalize(resolveRealPathOrAncestor(targetPath));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export async function handleDb(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (subcommand !== 'backup') {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa db backup <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (ctx.flags.server?.trim() || process.env.TSUBASA_API_URL?.trim()) {
    throw new CliError(
      'USAGE_ERROR',
      'db backup cannot run against a remote --server target; run it locally on the database host.',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const positionals: string[] = [];
  for (const token of rest) {
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for db backup.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length !== 1 || !positionals[0].trim()) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa db backup <dest>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const destPath = path.resolve(process.cwd(), positionals[0]);
  const sourceDbPath = path.resolve(ctx.transport.dbPath);

  if (canonicalizePath(destPath) === canonicalizePath(sourceDbPath)) {
    throw new CliError(
      'USAGE_ERROR',
      'Backup destination cannot be the active SQLite database file.',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  if (!fs.existsSync(sourceDbPath)) {
    throw new CliError('NOT_FOUND', `Source database not found at ${sourceDbPath}.`, {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  if (ctx.flags.dryRun) {
    emitSuccess(
      ctx,
      { dryRun: true, action: 'db backup', sourceDbPath, destPath },
      `[dry-run] backup SQLite database to ${destPath}`
    );
    return;
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  await ctx.transport.backupDatabase(destPath);

  const stats = fs.statSync(destPath);
  emitSuccess(
    ctx,
    { ok: true, sourceDbPath, destPath, sizeBytes: stats.size },
    `Backed up SQLite database to ${destPath} (${formatBytes(stats.size)}).`
  );
}
