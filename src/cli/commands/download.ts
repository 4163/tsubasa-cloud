import fs from 'node:fs';
import { addAbortSignal } from 'node:stream';
import {
  emitSuccess,
  parseBoundedInt,
  readFlagValue,
  readInlineFlagValue,
  readStdinLines,
  type CliContext,
} from '../context.js';
import { downloadArchive } from '../lib/archiveDownload.js';
import { downloadToStdout, resumableBytes } from '../lib/downloadEngine.js';
import { planDownloads, resolveDownloadSources } from '../lib/downloadPlan.js';
import { runDownloadQueue } from '../lib/downloadQueue.js';
import { CliError } from '../lib/errors.js';
import { formatBytes, parseProgressIntervalMs, resolveProgressIntervalMs } from '../lib/format.js';

interface ParsedDownloadArgs {
  useStdin: boolean;
  verifyOnly: boolean;
  progressIntervalOverrideMs?: number;
  remotePaths: string[];
  localArg?: string;
  zip: boolean;
  concurrency: number;
  keepGoing: boolean;
}

export function parseDownloadArgs(args: readonly string[], json = false): ParsedDownloadArgs {
  let useStdin = false;
  let verifyOnly = false;
  let progressIntervalOverrideMs: number | undefined;
  let output: string | undefined;
  let zip = false;
  let concurrency = 1;
  let keepGoing = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--stdin') {
      useStdin = true;
    } else if (token === '--verify-only') {
      verifyOnly = true;
    } else if (token === '--zip') {
      zip = true;
    } else if (token === '--keep-going') {
      keepGoing = true;
    } else if (token === '-r' || token === '--recursive') {
      continue;
    } else if (token === '-o' || token === '--output' || token.startsWith('--output=')) {
      if (output !== undefined) throw new CliError('USAGE_ERROR', 'Specify --output only once.');
      if (token.startsWith('--output=')) {
        output = readInlineFlagValue(token, '--output');
      } else {
        output = args[i + 1] === '-' ? '-' : readFlagValue(args, i, token);
        i++;
      }
      if (!output.trim()) throw new CliError('USAGE_ERROR', '--output requires a destination.');
    } else if (token === '--concurrency' || token.startsWith('--concurrency=')) {
      const raw = token === '--concurrency'
        ? readFlagValue(args, i++, token)
        : readInlineFlagValue(token, '--concurrency');
      concurrency = parseBoundedInt(raw, '--concurrency', { min: 1, max: 8 });
    } else if (token === '--progress-interval' || token.startsWith('--progress-interval=')) {
      const raw = token === '--progress-interval'
        ? readFlagValue(args, i++, token)
        : readInlineFlagValue(token, '--progress-interval');
      progressIntervalOverrideMs = parseProgressIntervalMs(raw);
    } else if (token.startsWith('-') && token !== '-') {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for download.`);
    } else {
      positionals.push(token);
    }
  }

  if (useStdin && output !== undefined && positionals.length) {
    throw new CliError('USAGE_ERROR', 'With --stdin, choose either --output or a positional destination.');
  }
  if (useStdin && positionals.length > 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa download --stdin [destination]');
  }
  if (!useStdin && !positionals.length) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa download <remote-path> [local-path]');
  }
  const localArg = output ?? (useStdin || positionals.length > 1 ? positionals.pop() : undefined);
  if (zip && verifyOnly) throw new CliError('USAGE_ERROR', '--zip cannot be combined with --verify-only.');
  if (zip && keepGoing) throw new CliError('USAGE_ERROR', '--zip cannot be combined with --keep-going.');
  if (zip && concurrency > 1) throw new CliError('USAGE_ERROR', '--zip uses a single stream. Omit --concurrency.');
  if (localArg === '-' && verifyOnly) {
    throw new CliError('USAGE_ERROR', '--verify-only requires a local file or directory.');
  }
  if (localArg === '-' && json) {
    throw new CliError('USAGE_ERROR', "Cannot combine stdout download ('-') with --json.");
  }
  return {
    useStdin, verifyOnly, progressIntervalOverrideMs, remotePaths: positionals, localArg,
    zip, concurrency, keepGoing,
  };
}

export async function handleDownload(ctx: CliContext, args: string[]): Promise<void> {
  const options = parseDownloadArgs(args, ctx.flags.json);
  const { useStdin, verifyOnly, remotePaths, localArg, zip } = options;
  const isStdoutTarget = localArg === '-';
  if (isStdoutTarget && zip && ctx.stdout.isTTY) {
    throw new CliError('USAGE_ERROR', 'Refusing to write ZIP bytes to a terminal. Redirect stdout or use -o.');
  }
  ctx.signal?.throwIfAborted();
  if (useStdin && ctx.signal && !process.stdin.isTTY) addAbortSignal(ctx.signal, process.stdin);
  const remoteInputs = useStdin ? await readStdinLines() : remotePaths;
  if (!remoteInputs.length) {
    throw new CliError('USAGE_ERROR', 'At least one remote path is required for download.');
  }
  if (isStdoutTarget && !zip && remoteInputs.length > 1) {
    throw new CliError('USAGE_ERROR', "Stdout download ('-') only supports a single remote file without --zip.");
  }

  const catalog: CliContext = {
    ...ctx,
    transport: {
      ...ctx.transport,
      requestJson: (url, init) => ctx.transport.requestJson(url, { ...init, signal: ctx.signal }),
    },
  };
  const resolvedSources = await resolveDownloadSources(catalog, remoteInputs);
  ctx.signal?.throwIfAborted();
  const progressIntervalMs = resolveProgressIntervalMs(ctx.flags, options.progressIntervalOverrideMs);
  if (zip) return downloadArchive(ctx, resolvedSources, localArg, progressIntervalMs);

  if (isStdoutTarget) {
    const only = resolvedSources[0];
    if (only.stat.kind !== 'file') {
      throw new CliError(
        'USAGE_ERROR',
        `Cannot stream folder '${only.virtualPath}' to stdout ('-').`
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

  const { tasks, directories } = await planDownloads(catalog, resolvedSources, localArg, useStdin);
  ctx.signal?.throwIfAborted();
  const folderCount = directories.length;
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
      { dryRun: true, action, count: preview.length, folderCount, totalBytes, files: preview },
      `[dry-run] ${action} ${preview.length} file(s) (${formatBytes(totalBytes)})`
    );
    return;
  }

  if (!verifyOnly) {
    for (const dir of directories) fs.mkdirSync(dir, { recursive: true });
  }
  const downloaded = await runDownloadQueue(ctx, tasks, { ...options, progressIntervalMs });
  const totalBytes = downloaded.reduce((sum, d) => sum + d.sizeBytes, 0);
  const summaryPayload =
    downloaded.length === 1 && resolvedSources.length === 1 && resolvedSources[0].stat.kind === 'file'
      ? downloaded[0]
      : { count: downloaded.length, folderCount, totalBytes, files: downloaded };

  const skipped = downloaded.filter((file) => file.skipped).length;
  const summary = verifyOnly
    ? `Verified ${downloaded.length} file(s) (${formatBytes(totalBytes)}).`
    : skipped > 0
      ? `Already present and verified ${skipped} file(s). Downloaded ${downloaded.length - skipped} file(s).`
      : `Downloaded ${downloaded.length} file(s) (${formatBytes(totalBytes)}).`;
  emitSuccess(ctx, summaryPayload, summary);
}
