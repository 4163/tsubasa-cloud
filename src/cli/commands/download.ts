import fs from 'node:fs';
import path from 'node:path';
import {
  emitSuccess,
  readFlagValue,
  readStdinLines,
  resolveRemoteTarget,
  type CliContext,
} from '../context.js';
import {
  downloadFileResumable,
  downloadToStdout,
  resumableBytes,
  type DownloadResultItem,
  type DownloadTask,
} from '../lib/downloadEngine.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import {
  formatBytes,
  parseProgressIntervalMs,
  resolveProgressIntervalMs,
} from '../lib/format.js';
import {
  listFolderDescendants,
  statRequired,
  type StatFileItem,
} from '../lib/remoteFiles.js';

function toSafeRelativeSegments(relativePosixPath: string): string[] {
  return relativePosixPath
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

async function collectFolderFiles(
  ctx: CliContext,
  poolId: number,
  folderPath: string
): Promise<StatFileItem[]> {
  const entries = await listFolderDescendants(ctx, poolId, folderPath, { kind: 'file' });
  const results: StatFileItem[] = [];
  for (const entry of entries) {
    const st = await statRequired(ctx, poolId, entry.virtualPath);
    if (st.kind === 'file') {
      results.push(st.item);
    }
  }
  return results;
}

interface ParsedDownloadArgs {
  useStdin: boolean;
  verifyOnly: boolean;
  progressIntervalOverrideMs?: number;
  remotePaths: string[];
  localArg?: string;
}

export function parseDownloadArgs(args: readonly string[]): ParsedDownloadArgs {
  let useStdin = false;
  let verifyOnly = false;
  let progressIntervalOverrideMs: number | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--stdin') {
      useStdin = true;
      continue;
    }
    if (token === '--verify-only') {
      verifyOnly = true;
      continue;
    }
    if (token === '-r' || token === '--recursive') {
      continue;
    }
    if (token === '--progress-interval') {
      progressIntervalOverrideMs = parseProgressIntervalMs(
        readFlagValue(args, i, '--progress-interval'),
        '--progress-interval'
      );
      i += 1;
      continue;
    }
    if (token.startsWith('--progress-interval=')) {
      progressIntervalOverrideMs = parseProgressIntervalMs(
        token.slice('--progress-interval='.length),
        '--progress-interval'
      );
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for download.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (useStdin && positionals.length > 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa download --stdin [local-dir]');
  }
  if (!useStdin && positionals.length === 0) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa download <remote-path> [local-path]');
  }
  const localArg = useStdin || positionals.length > 1 ? positionals.pop() : undefined;
  if (verifyOnly && localArg === '-') {
    throw new CliError('USAGE_ERROR', '--verify-only requires a local file or directory.');
  }
  return { useStdin, verifyOnly, progressIntervalOverrideMs, remotePaths: positionals, localArg };
}

export async function handleDownload(ctx: CliContext, args: string[]): Promise<void> {
  const { useStdin, verifyOnly, progressIntervalOverrideMs, remotePaths, localArg } =
    parseDownloadArgs(args);
  const remoteInputs = useStdin ? await readStdinLines() : remotePaths;

  if (remoteInputs.length === 0) {
    throw new CliError('USAGE_ERROR', 'At least one remote path is required for download.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const isStdoutTarget = localArg === '-';
  if (isStdoutTarget) {
    if (ctx.flags.json) {
      throw new CliError(
        'USAGE_ERROR',
        "Cannot combine stdout download ('-') with --json.",
        { exitCode: EXIT_CODES.USAGE }
      );
    }
    if (remoteInputs.length > 1) {
      throw new CliError(
        'USAGE_ERROR',
        "Stdout download ('-') only supports a single remote file.",
        { exitCode: EXIT_CODES.USAGE }
      );
    }
  }

  const resolvedSources = await Promise.all(
    remoteInputs.map(async (raw) => {
      const target = await resolveRemoteTarget(ctx, raw);
      const stat = await statRequired(ctx, target.pool.id, target.path);
      return { pool: target.pool, virtualPath: target.path, stat };
    })
  );

  if (isStdoutTarget) {
    const only = resolvedSources[0];
    if (only.stat.kind !== 'file') {
      throw new CliError(
        'USAGE_ERROR',
        `Cannot stream folder '${only.virtualPath}' to stdout ('-').`,
        { exitCode: EXIT_CODES.USAGE }
      );
    }
    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'download',
          fileId: only.stat.item.id,
          virtualPath: only.virtualPath,
          dest: '-',
          sizeBytes: only.stat.item.sizeBytes,
        },
        `[dry-run] download ${only.pool.slug}:${only.virtualPath} -> stdout (${formatBytes(only.stat.item.sizeBytes)})`
      );
      return;
    }
    await downloadToStdout(ctx, only.stat.item);
    return;
  }

  const tasks: DownloadTask[] = [];
  const multipleSources = resolvedSources.length > 1;
  const resolvedLocalBase = localArg ? path.resolve(process.cwd(), localArg) : process.cwd();
  const localLooksLikeDir =
    useStdin ||
    !localArg ||
    localArg.endsWith('/') ||
    localArg.endsWith('\\') ||
    (fs.existsSync(resolvedLocalBase) && fs.statSync(resolvedLocalBase).isDirectory());

  for (const src of resolvedSources) {
    if (src.stat.kind === 'file') {
      let destPath: string;
      if (!localArg) {
        destPath = path.resolve(process.cwd(), src.stat.item.name);
      } else if (multipleSources || localLooksLikeDir) {
        destPath = path.join(resolvedLocalBase, src.stat.item.name);
      } else {
        destPath = resolvedLocalBase;
      }
      tasks.push({ pool: src.pool, file: src.stat.item, destPath });
      continue;
    }

    const folderFiles = await collectFolderFiles(ctx, src.pool.id, src.virtualPath);
    const folderBaseName =
      src.virtualPath === '/' ? src.pool.slug : path.posix.basename(src.virtualPath);
    const rootDestDir = !localArg
      ? path.resolve(process.cwd(), folderBaseName)
      : multipleSources || localLooksLikeDir
        ? path.join(resolvedLocalBase, folderBaseName)
        : resolvedLocalBase;

    const prefix = src.virtualPath === '/' ? '/' : `${src.virtualPath}/`;
    for (const file of folderFiles) {
      const relPosix = file.virtualPath.startsWith(prefix)
        ? file.virtualPath.slice(prefix.length)
        : file.name;
      const segments = toSafeRelativeSegments(relPosix);
      const destPath = path.join(rootDestDir, ...(segments.length > 0 ? segments : [file.name]));
      tasks.push({ pool: src.pool, file, destPath });
    }
  }

  if (ctx.flags.dryRun) {
    const preview = tasks.map((t) => {
      return {
        fileId: t.file.id,
        poolId: t.pool.id,
        poolSlug: t.pool.slug,
        virtualPath: t.file.virtualPath,
        destPath: t.destPath,
        sizeBytes: t.file.sizeBytes,
        resumeFromBytes: verifyOnly ? 0 : resumableBytes(t),
      };
    });
    const totalBytes = preview.reduce((sum, item) => sum + item.sizeBytes, 0);
    const action = verifyOnly ? 'verify' : 'download';
    emitSuccess(
      ctx,
      { dryRun: true, action, count: preview.length, totalBytes, files: preview },
      `[dry-run] ${action} ${preview.length} file(s) (${formatBytes(totalBytes)})`
    );
    return;
  }

  const progressIntervalMs = resolveProgressIntervalMs(
    { json: ctx.flags.json },
    progressIntervalOverrideMs
  );
  const downloaded: DownloadResultItem[] = [];
  for (const task of tasks) {
    downloaded.push(await downloadFileResumable(ctx, task, progressIntervalMs, verifyOnly));
  }

  const totalBytes = downloaded.reduce((sum, d) => sum + d.sizeBytes, 0);
  const summaryPayload =
    downloaded.length === 1 && !multipleSources && resolvedSources[0].stat.kind === 'file'
      ? downloaded[0]
      : { count: downloaded.length, totalBytes, files: downloaded };

  const skipped = downloaded.filter((file) => file.skipped).length;
  const summary = verifyOnly
    ? `Verified ${downloaded.length} file(s) (${formatBytes(totalBytes)}).`
    : skipped > 0
      ? `Already present and verified ${skipped} file(s). Downloaded ${downloaded.length - skipped} file(s).`
      : `Downloaded ${downloaded.length} file(s) (${formatBytes(totalBytes)}).`;
  emitSuccess(ctx, summaryPayload, summary);
}
