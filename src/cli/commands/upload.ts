import fs from 'node:fs';
import path from 'node:path';
import {
  emitSuccess,
  normalizePosixPath,
  readFlagValue,
  resolveRemoteTarget,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  validateTransferMemoryBudget,
} from '../lib/chunks.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import {
  formatAccountCell,
  formatBytes,
  parseProgressIntervalMs,
  renderTable,
} from '../lib/format.js';
import { toAccountRef } from '../lib/redact.js';
import { statOptional } from '../lib/remoteFiles.js';
import {
  uploadFromStdin,
  uploadLocalCandidates,
  type LocalUploadCandidate,
  type UploadConflictPolicy,
} from '../lib/uploadEngine.js';

interface UploadPlanDecision {
  relativePath: string;
  virtualPath: string;
  sizeBytes: number;
  status:
    | 'ok'
    | 'skip'
    | 'reject_ceiling'
    | 'reject_headroom'
    | 'reject_quota_24h'
    | 'conflict';
  accountId: string | null;
  reason: string;
  existingFileId?: string;
  existingSizeBytes?: number;
  headroomBeforeBytes?: number;
  headroomAfterBytes?: number;
}

interface UploadPlanSummary {
  poolId: number;
  canProceed: boolean;
  totalFiles: number;
  plannedFiles: number;
  skippedFiles: number;
  rejectedFiles: number;
  conflictFiles: number;
  totalBytes: number;
  plannedBytes: number;
  replacedBytes: number;
  netStorageDeltaBytes: number;
  accountAllocations: Record<string, { filesCount: number; bytesAllocated: number }>;
  items: UploadPlanDecision[];
}

const VALID_CONFLICTS = new Set<UploadConflictPolicy>([
  'reject',
  'replace',
  'keep_both',
  'skip',
]);

function parseByteSizeFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?$/i.exec(trimmed);
  if (!match) {
    throw new CliError('USAGE_ERROR', `Invalid byte size '${raw}' for ${flagName}.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  const num = Number(match[1]);
  const unit = (match[2] ?? 'b').toLowerCase();
  const mult =
    unit === 'b'
      ? 1
      : unit === 'k' || unit === 'kb' || unit === 'kib'
        ? 1024
        : unit === 'm' || unit === 'mb' || unit === 'mib'
          ? 1024 * 1024
          : 1024 * 1024 * 1024;
  const bytes = Math.round(num * mult);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new CliError('USAGE_ERROR', `Invalid byte size '${raw}' for ${flagName}.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return bytes;
}

function collectLocalFiles(
  localPath: string,
  destVirtualBase: string,
  destIsExplicitFolder: boolean,
  recursive: boolean
): LocalUploadCandidate[] {
  const resolved = path.resolve(process.cwd(), localPath);
  if (!fs.existsSync(resolved)) {
    throw new CliError('NOT_FOUND', `Local path not found: ${resolved}`, {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const fileName = path.basename(resolved);
    const virtualPath =
      destVirtualBase === '/'
        ? `/${fileName}`
        : destIsExplicitFolder
          ? normalizePosixPath(path.posix.join(destVirtualBase, fileName))
          : destVirtualBase;
    return [
      {
        localPath: resolved,
        relativePath: fileName,
        virtualPath,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      },
    ];
  }

  if (!stat.isDirectory()) {
    throw new CliError('USAGE_ERROR', `Unsupported local path type: ${resolved}`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (!recursive) {
    throw new CliError(
      'USAGE_ERROR',
      `'${localPath}' is a directory; pass -r / --recursive to upload directories.`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const results: LocalUploadCandidate[] = [];
  const rootName = path.basename(resolved);
  const remoteBase =
    destVirtualBase === '/'
      ? `/${rootName}`
      : destIsExplicitFolder
        ? normalizePosixPath(path.posix.join(destVirtualBase, rootName))
        : destVirtualBase;

  const walk = (dirPath: string, relDir: string): void => {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, nextRel);
      } else if (entry.isFile()) {
        const fileStat = fs.statSync(fullPath);
        results.push({
          localPath: fullPath,
          relativePath: nextRel,
          virtualPath: normalizePosixPath(path.posix.join(remoteBase, nextRel)),
          sizeBytes: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
        });
      }
    }
  };

  walk(resolved, '');
  return results;
}

function formatPlanPayload(
  ctx: CliContext,
  pool: PoolInfo,
  summary: UploadPlanSummary
): Record<string, unknown> {
  const allocations: Record<string, { accountRef: string; filesCount: number; bytesAllocated: number }> = {};
  for (const [accId, stats] of Object.entries(summary.accountAllocations)) {
    const ref = toAccountRef(accId);
    const key = ctx.flags.showEmails ? accId : ref;
    allocations[key] = {
      accountRef: ref,
      filesCount: stats.filesCount,
      bytesAllocated: stats.bytesAllocated,
    };
  }

  return {
    dryRun: true,
    poolId: pool.id,
    poolSlug: pool.slug,
    canProceed: summary.canProceed,
    totalFiles: summary.totalFiles,
    plannedFiles: summary.plannedFiles,
    skippedFiles: summary.skippedFiles,
    rejectedFiles: summary.rejectedFiles,
    conflictFiles: summary.conflictFiles,
    totalBytes: summary.totalBytes,
    plannedBytes: summary.plannedBytes,
    replacedBytes: summary.replacedBytes,
    netStorageDeltaBytes: summary.netStorageDeltaBytes,
    accountAllocations: allocations,
    items: summary.items,
  };
}

function renderPlanHuman(ctx: CliContext, pool: PoolInfo, summary: UploadPlanSummary): string {
  const header = [
    `[dry-run] Upload plan for pool '${pool.slug}' (id=${pool.id}): ${summary.canProceed ? 'READY' : 'BLOCKED'}`,
    `Files: total=${summary.totalFiles} planned=${summary.plannedFiles} skipped=${summary.skippedFiles} conflicts=${summary.conflictFiles} rejected=${summary.rejectedFiles}`,
    `Bytes: total=${formatBytes(summary.totalBytes)} planned=${formatBytes(summary.plannedBytes)} netDelta=${formatBytes(summary.netStorageDeltaBytes)}`,
  ];

  const table = renderTable(
    summary.items.map((item) => ({ ...item })),
    [
      { key: 'status', header: 'STATUS' },
      { key: 'virtualPath', header: 'DEST' },
      { key: 'sizeBytes', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.sizeBytes) },
      {
        key: 'accountId',
        header: 'TARGET',
        format: (r) => formatAccountCell(r.accountId, ctx.flags.showEmails),
      },
      { key: 'reason', header: 'NOTE' },
    ],
    { emptyMessage: 'No files to upload.' }
  );

  return `${header.join('\n')}\n\n${table}`;
}

async function runUploadImpl(
  ctx: CliContext,
  args: string[],
  forceDryRun: boolean
): Promise<void> {
  let recursive = false;
  let conflictMode: UploadConflictPolicy = 'reject';
  let chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES;
  let concurrency = 2;
  let declaredSize: number | undefined;
  let progressIntervalOverrideMs: number | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-r' || token === '--recursive') {
      recursive = true;
      continue;
    }
    if (token === '--conflict') {
      const val = readFlagValue(args, i, '--conflict').toLowerCase() as UploadConflictPolicy;
      if (!VALID_CONFLICTS.has(val)) {
        throw new CliError(
          'USAGE_ERROR',
          "Flag --conflict must be 'reject', 'replace', 'keep_both', or 'skip'.",
          { exitCode: EXIT_CODES.USAGE }
        );
      }
      conflictMode = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--conflict=')) {
      const val = token.slice('--conflict='.length).toLowerCase() as UploadConflictPolicy;
      if (!VALID_CONFLICTS.has(val)) {
        throw new CliError(
          'USAGE_ERROR',
          "Flag --conflict must be 'reject', 'replace', 'keep_both', or 'skip'.",
          { exitCode: EXIT_CODES.USAGE }
        );
      }
      conflictMode = val;
      continue;
    }
    if (token === '--chunk-size') {
      chunkSizeBytes = parseByteSizeFlag(readFlagValue(args, i, '--chunk-size'), '--chunk-size');
      i += 1;
      continue;
    }
    if (token.startsWith('--chunk-size=')) {
      chunkSizeBytes = parseByteSizeFlag(token.slice('--chunk-size='.length), '--chunk-size');
      continue;
    }
    if (token === '--concurrency') {
      concurrency = Number(readFlagValue(args, i, '--concurrency'));
      i += 1;
      continue;
    }
    if (token.startsWith('--concurrency=')) {
      concurrency = Number(token.slice('--concurrency='.length));
      continue;
    }
    if (token === '--size') {
      declaredSize = parseByteSizeFlag(readFlagValue(args, i, '--size'), '--size');
      i += 1;
      continue;
    }
    if (token.startsWith('--size=')) {
      declaredSize = parseByteSizeFlag(token.slice('--size='.length), '--size');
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
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for upload.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  const budgetCheck = validateTransferMemoryBudget(chunkSizeBytes, concurrency);
  if (!budgetCheck.ok) {
    throw new CliError('VALIDATION_ERROR', budgetCheck.error, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (positionals.length < 2) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa upload <local-path...> <remote-dest> [-r] [--conflict <mode>]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const remoteDestRaw = positionals[positionals.length - 1];
  const localInputs = positionals.slice(0, -1);
  const isStdin = localInputs.length === 1 && localInputs[0] === '-';
  if (!isStdin && localInputs.includes('-')) {
    throw new CliError(
      'USAGE_ERROR',
      "Stdin source ('-') must be the only source argument.",
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const { pool, path: destVirtualBase } = await resolveRemoteTarget(ctx, remoteDestRaw);
  if (pool.isSharePool) {
    throw new CliError('SHARE_POOL_READ_ONLY', 'Uploading directly to Share Pool is disabled.', {
      exitCode: EXIT_CODES.CONFLICT,
    });
  }

  const dryRun = forceDryRun || ctx.flags.dryRun;

  if (isStdin) {
    if (declaredSize === undefined) {
      throw new CliError('USAGE_ERROR', "Flag --size <bytes> is required when uploading from '-'.", {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (destVirtualBase === '/') {
      throw new CliError(
        'USAGE_ERROR',
        'Remote destination must include a filename when uploading from stdin.',
        { exitCode: EXIT_CODES.USAGE }
      );
    }

    if (dryRun) {
      const plan = await ctx.transport.requestJson<UploadPlanSummary>('/api/transfers/upload/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolId: pool.id,
          conflictMode,
          items: [
            {
              relativePath: path.posix.basename(destVirtualBase),
              virtualPath: destVirtualBase,
              sizeBytes: declaredSize,
            },
          ],
        }),
      });
      emitSuccess(ctx, formatPlanPayload(ctx, pool, plan), renderPlanHuman(ctx, pool, plan));
      return;
    }

    const res = await uploadFromStdin(
      ctx,
      pool.id,
      destVirtualBase,
      declaredSize,
      conflictMode,
      chunkSizeBytes,
      progressIntervalOverrideMs
    );
    emitSuccess(
      ctx,
      res,
      `${res.status === 'skipped' ? 'Skipped' : 'Uploaded'} ${pool.slug}:${res.virtualPath} (${formatBytes(res.sizeBytes)})`
    );
    return;
  }

  const existingDestStat = await statOptional(ctx, pool.id, destVirtualBase);
  const destEndsWithSlash = remoteDestRaw.endsWith('/');
  const multipleInputs = localInputs.length > 1;
  const destIsFolder =
    destVirtualBase === '/' ||
    destEndsWithSlash ||
    multipleInputs ||
    existingDestStat?.kind === 'folder';

  const candidates: LocalUploadCandidate[] = [];
  for (const input of localInputs) {
    candidates.push(...collectLocalFiles(input, destVirtualBase, destIsFolder, recursive));
  }

  if (candidates.length === 0) {
    throw new CliError('USAGE_ERROR', 'No local files found to upload.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (dryRun) {
    const plan = await ctx.transport.requestJson<UploadPlanSummary>('/api/transfers/upload/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: pool.id,
        conflictMode,
        items: candidates.map((c) => ({
          relativePath: c.relativePath,
          virtualPath: c.virtualPath,
          sizeBytes: c.sizeBytes,
        })),
      }),
    });
    emitSuccess(ctx, formatPlanPayload(ctx, pool, plan), renderPlanHuman(ctx, pool, plan));
    return;
  }

  const results = await uploadLocalCandidates(ctx, {
    poolId: pool.id,
    candidates,
    conflictMode,
    chunkSizeBytes,
    concurrency,
    progressIntervalMs: progressIntervalOverrideMs,
  });

  const uploadedCount = results.filter((r) => r.status === 'uploaded').length;
  const skippedCount = results.filter((r) => r.status === 'skipped').length;
  const totalBytes = results.reduce((sum, r) => sum + (r.status === 'uploaded' ? r.sizeBytes : 0), 0);

  const payload =
    results.length === 1
      ? results[0]
      : {
          poolId: pool.id,
          poolSlug: pool.slug,
          uploadedCount,
          skippedCount,
          totalBytes,
          files: results,
        };

  emitSuccess(
    ctx,
    payload,
    `Uploaded ${uploadedCount} file(s) (${formatBytes(totalBytes)})${skippedCount > 0 ? `, skipped ${skippedCount}` : ''}.`
  );
}

export async function handleUpload(ctx: CliContext, args: string[]): Promise<void> {
  return runUploadImpl(ctx, args, false);
}

export async function handlePlanUpload(ctx: CliContext, args: string[]): Promise<void> {
  return runUploadImpl(ctx, args, true);
}
