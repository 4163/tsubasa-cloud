import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  emitSuccess,
  readFlagValue,
  readStdinLines,
  resolveRemoteTarget,
  throwHttpError,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { detectHashAlgorithm } from '../lib/chunks.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import {
  formatBytes,
  formatDuration,
  formatStderrEvent,
  parseProgressIntervalMs,
  renderProgressBar,
  resolveProgressIntervalMs,
} from '../lib/format.js';

interface StatFileItem {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  driveFileId: string;
  folderId: string | null;
  isTrashed: boolean;
  trashedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface StatFolderItem {
  id: string | null;
  poolId: number;
  virtualPath: string;
  name: string;
  parentFolderId: string | null;
}

type StatResponse =
  | { kind: 'file'; item: StatFileItem }
  | { kind: 'folder'; item: StatFolderItem };

interface FindResponse {
  items: Array<{
    kind: 'folder' | 'file';
    id: string;
    poolId: number;
    virtualPath: string;
    name: string;
    sizeBytes: number | null;
  }>;
  nextCursor: string | null;
  hasMore: boolean;
}

interface PartSidecarMeta {
  fileId: string;
  driveFileId: string;
  sizeBytes: number;
  hash: string | null;
  poolId: number;
}

interface DownloadTask {
  pool: PoolInfo;
  file: StatFileItem;
  destPath: string;
}

interface DownloadResultItem {
  fileId: string;
  poolId: number;
  poolSlug: string;
  virtualPath: string;
  destPath: string;
  sizeBytes: number;
  hash: string | null;
  hashVerified: boolean;
  resumedFromBytes: number;
}

async function statRemoteItem(
  ctx: CliContext,
  poolId: number,
  virtualPath: string
): Promise<StatResponse> {
  return ctx.transport.requestJson<StatResponse>(
    `/api/items/stat?poolId=${poolId}&path=${encodeURIComponent(virtualPath)}`
  );
}

async function collectFolderFiles(
  ctx: CliContext,
  poolId: number,
  folderPath: string
): Promise<StatFileItem[]> {
  const virtualPaths: string[] = [];
  let cursor: string | undefined;

  while (true) {
    const params = new URLSearchParams({
      poolId: String(poolId),
      path: folderPath,
      recursive: 'true',
      limit: '1000',
    });
    if (cursor) {
      params.set('afterPath', cursor);
    }

    const page = await ctx.transport.requestJson<FindResponse>(
      `/api/items/find?${params.toString()}`
    );
    for (const item of page.items ?? []) {
      if (item.kind === 'file') {
        virtualPaths.push(item.virtualPath);
      }
    }
    if (!page.hasMore || !page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }

  const results: StatFileItem[] = [];
  for (const vp of virtualPaths) {
    const st = await statRemoteItem(ctx, poolId, vp);
    if (st.kind === 'file') {
      results.push(st.item);
    }
  }
  return results;
}

function toSafeRelativeSegments(relativePosixPath: string): string[] {
  return relativePosixPath
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function readPartMeta(metaPath: string): PartSidecarMeta | null {
  if (!fs.existsSync(metaPath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (
      typeof raw.fileId !== 'string' ||
      typeof raw.driveFileId !== 'string' ||
      typeof raw.sizeBytes !== 'number' ||
      typeof raw.poolId !== 'number' ||
      (raw.hash !== null && typeof raw.hash !== 'string')
    ) {
      return null;
    }
    return {
      fileId: raw.fileId,
      driveFileId: raw.driveFileId,
      sizeBytes: raw.sizeBytes,
      hash: raw.hash,
      poolId: raw.poolId,
    };
  } catch {
    return null;
  }
}

function metaMatches(meta: PartSidecarMeta, file: StatFileItem): boolean {
  return (
    meta.fileId === file.id &&
    meta.driveFileId === file.driveFileId &&
    meta.sizeBytes === file.sizeBytes &&
    meta.hash === (file.hash ?? null) &&
    meta.poolId === file.poolId
  );
}

async function computeFileHash(
  filePath: string,
  algorithm: 'md5' | 'sha256',
  onProgress?: (bytesRead: number) => void
): Promise<string> {
  const hash = createHash(algorithm);
  let bytesRead = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
      bytesRead += chunk.length;
      onProgress?.(bytesRead);
    });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex').toLowerCase();
}

function emitDownloadStart(
  ctx: CliContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    totalBytes: number;
    resumedFromBytes: number;
  }
): void {
  if (ctx.flags.quiet || !ctx.flags.json) {
    return;
  }
  ctx.stderr.write(
    formatStderrEvent({
      event: 'download_start',
      fileId: opts.fileId,
      virtualPath: opts.virtualPath,
      destPath: opts.destPath,
      partPath: opts.partPath,
      totalBytes: opts.totalBytes,
      resumedFromBytes: opts.resumedFromBytes,
    })
  );
}

function emitProgress(
  ctx: CliContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    label: string;
    currentBytes: number;
    totalBytes: number;
    speedBytesPerSec: number;
    done?: boolean;
  }
): void {
  if (ctx.flags.quiet) {
    return;
  }
  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        event: opts.done ? 'download_complete' : 'download_progress',
        fileId: opts.fileId,
        virtualPath: opts.virtualPath,
        destPath: opts.destPath,
        partPath: opts.partPath,
        currentBytes: opts.currentBytes,
        totalBytes: opts.totalBytes,
        speedBytesPerSec: Math.round(opts.speedBytesPerSec),
      })
    );
    return;
  }
  if (ctx.stderr.isTTY) {
    const bar = renderProgressBar({
      current: opts.currentBytes,
      total: opts.totalBytes,
      label: opts.label,
      speedBytesPerSec: opts.speedBytesPerSec,
    });
    ctx.stderr.write(`\r${bar}${opts.done ? '\n' : ''}`);
  } else if (opts.done) {
    ctx.stderr.write(
      `${opts.label}: ${formatBytes(opts.currentBytes)} (${Math.round(opts.speedBytesPerSec)} B/s)\n`
    );
  }
}

function emitVerifyStart(
  ctx: CliContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    label: string;
    algorithm: 'md5' | 'sha256' | null;
    totalBytes: number;
  }
): void {
  if (ctx.flags.quiet) {
    return;
  }
  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        event: 'verify_start',
        fileId: opts.fileId,
        virtualPath: opts.virtualPath,
        destPath: opts.destPath,
        partPath: opts.partPath,
        algorithm: opts.algorithm,
        totalBytes: opts.totalBytes,
      })
    );
    return;
  }
  if (!ctx.stderr.isTTY && opts.algorithm) {
    ctx.stderr.write(`Verifying ${opts.label} (${opts.algorithm})...\n`);
  }
}

function emitVerifyProgress(
  ctx: CliContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    label: string;
    algorithm: 'md5' | 'sha256';
    currentBytes: number;
    totalBytes: number;
    speedBytesPerSec: number;
  }
): void {
  if (ctx.flags.quiet) {
    return;
  }
  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        event: 'verify_progress',
        fileId: opts.fileId,
        virtualPath: opts.virtualPath,
        destPath: opts.destPath,
        partPath: opts.partPath,
        algorithm: opts.algorithm,
        currentBytes: opts.currentBytes,
        totalBytes: opts.totalBytes,
        speedBytesPerSec: Math.round(opts.speedBytesPerSec),
      })
    );
    return;
  }
  if (ctx.stderr.isTTY) {
    const bar = renderProgressBar({
      current: opts.currentBytes,
      total: opts.totalBytes,
      label: `Verifying ${opts.label}`,
      speedBytesPerSec: opts.speedBytesPerSec,
    });
    ctx.stderr.write(`\r${bar}`);
  }
}

function emitVerifyComplete(
  ctx: CliContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    label: string;
    algorithm: 'md5' | 'sha256' | null;
    currentBytes: number;
    totalBytes: number;
    speedBytesPerSec: number;
    hashVerified: boolean;
    durationMs: number;
  }
): void {
  if (ctx.flags.quiet) {
    return;
  }
  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        event: 'verify_complete',
        fileId: opts.fileId,
        virtualPath: opts.virtualPath,
        destPath: opts.destPath,
        partPath: opts.partPath,
        algorithm: opts.algorithm,
        currentBytes: opts.currentBytes,
        totalBytes: opts.totalBytes,
        speedBytesPerSec: Math.round(opts.speedBytesPerSec),
        hashVerified: opts.hashVerified,
        durationMs: opts.durationMs,
      })
    );
    return;
  }
  if (!opts.algorithm) {
    return;
  }
  if (ctx.stderr.isTTY) {
    const bar = renderProgressBar({
      current: opts.currentBytes,
      total: opts.totalBytes,
      label: `Verifying ${opts.label}`,
      speedBytesPerSec: opts.speedBytesPerSec,
    });
    ctx.stderr.write(`\r${bar}\n`);
  } else {
    ctx.stderr.write(
      `Verified ${opts.label} (${opts.algorithm}, ${formatDuration(opts.durationMs)})\n`
    );
  }
}

async function writeChunkToStream(
  stream: NodeJS.WritableStream,
  chunk: Uint8Array
): Promise<void> {
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stream.off('drain', onDrain);
        stream.off('error', onError);
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
    });
  }
}

async function downloadToStdout(ctx: CliContext, file: StatFileItem): Promise<void> {
  const response = await ctx.transport.request(
    `/api/files/${encodeURIComponent(file.id)}/download?poolId=${file.poolId}`
  );
  if (!response.ok) {
    await throwHttpError(response, 'Download failed.');
  }

  const headerSizeRaw = response.headers.get('x-tsubasa-size');
  const expectedSize =
    headerSizeRaw !== null && /^\d+$/.test(headerSizeRaw.trim())
      ? Number(headerSizeRaw.trim())
      : file.sizeBytes;
  const expectedHash = response.headers.get('x-tsubasa-hash')?.trim() || file.hash || null;
  const hashAlgo = detectHashAlgorithm(expectedHash);

  if (expectedHash && !hashAlgo) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Unsupported hash format '${expectedHash}' for '${file.virtualPath}'.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const hasher = hashAlgo ? createHash(hashAlgo) : null;
  let actualBytes = 0;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          actualBytes += value.byteLength;
          hasher?.update(value);
          await writeChunkToStream(ctx.stdout, value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  if (actualBytes !== expectedSize) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Byte count mismatch for '${file.virtualPath}': expected ${expectedSize}, received ${actualBytes}.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  if (hasher && expectedHash) {
    const actualHash = hasher.digest('hex').toLowerCase();
    if (actualHash !== expectedHash.toLowerCase()) {
      throw new CliError(
        'RUNTIME_ERROR',
        `Hash mismatch for '${file.virtualPath}': expected ${expectedHash}, got ${actualHash}.`,
        { exitCode: EXIT_CODES.RUNTIME }
      );
    }
  } else if (!expectedHash && !ctx.flags.quiet) {
    ctx.stderr.write(
      `Warning: '${file.virtualPath}' has no stored hash; verified byte count (${actualBytes} B) only.\n`
    );
  }
}

async function verifyCompletedPart(
  ctx: CliContext,
  destPath: string,
  partPath: string,
  file: StatFileItem,
  expectedSize: number,
  expectedHash: string | null,
  progressIntervalMs: number
): Promise<boolean> {
  const actualSize = fs.statSync(partPath).size;
  if (actualSize !== expectedSize) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Downloaded size mismatch for '${file.virtualPath}': expected ${expectedSize} bytes, got ${actualSize} bytes.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  if (!expectedHash) {
    emitVerifyStart(ctx, {
      fileId: file.id,
      virtualPath: file.virtualPath,
      destPath,
      partPath,
      label: file.name,
      algorithm: null,
      totalBytes: actualSize,
    });
    if (!ctx.flags.quiet && !ctx.flags.json) {
      ctx.stderr.write(
        `Warning: '${file.virtualPath}' has no stored hash; verified byte count (${actualSize} B) only.\n`
      );
    }
    emitVerifyComplete(ctx, {
      fileId: file.id,
      virtualPath: file.virtualPath,
      destPath,
      partPath,
      label: file.name,
      algorithm: null,
      currentBytes: actualSize,
      totalBytes: actualSize,
      speedBytesPerSec: 0,
      hashVerified: false,
      durationMs: 0,
    });
    return false;
  }

  const algo = detectHashAlgorithm(expectedHash);
  if (!algo) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Unsupported hash format '${expectedHash}' for '${file.virtualPath}'.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const verifyStartedAt = Date.now();
  let lastVerifyProgressAt = verifyStartedAt;

  emitVerifyStart(ctx, {
    fileId: file.id,
    virtualPath: file.virtualPath,
    destPath,
    partPath,
    label: file.name,
    algorithm: algo,
    totalBytes: expectedSize,
  });

  const actualHash = await computeFileHash(
    partPath,
    algo,
    progressIntervalMs > 0 && expectedSize > 0
      ? (verifiedBytes) => {
          const now = Date.now();
          if (now - lastVerifyProgressAt >= progressIntervalMs) {
            const elapsedSec = Math.max(0.001, (now - verifyStartedAt) / 1000);
            emitVerifyProgress(ctx, {
              fileId: file.id,
              virtualPath: file.virtualPath,
              destPath,
              partPath,
              label: file.name,
              algorithm: algo,
              currentBytes: verifiedBytes,
              totalBytes: expectedSize,
              speedBytesPerSec: verifiedBytes / elapsedSec,
            });
            lastVerifyProgressAt = now;
          }
        }
      : undefined
  );
  if (actualHash !== expectedHash.toLowerCase()) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Hash mismatch for '${file.virtualPath}': expected ${expectedHash}, got ${actualHash}.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const durationMs = Math.max(0, Date.now() - verifyStartedAt);
  const totalElapsedSec = Math.max(0.001, durationMs / 1000);
  emitVerifyComplete(ctx, {
    fileId: file.id,
    virtualPath: file.virtualPath,
    destPath,
    partPath,
    label: file.name,
    algorithm: algo,
    currentBytes: expectedSize,
    totalBytes: expectedSize,
    speedBytesPerSec: expectedSize / totalElapsedSec,
    hashVerified: true,
    durationMs,
  });

  return true;
}

async function downloadFileResumable(
  ctx: CliContext,
  task: DownloadTask,
  progressIntervalMs: number
): Promise<DownloadResultItem> {
  const { pool, file, destPath } = task;
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });

  const partPath = `${destPath}.part`;
  const metaPath = `${destPath}.part.meta.json`;

  let resumeOffset = 0;
  const existingMeta = readPartMeta(metaPath);
  if (existingMeta && metaMatches(existingMeta, file) && fs.existsSync(partPath)) {
    const partSize = fs.statSync(partPath).size;
    if (file.sizeBytes > 0 && partSize > 0 && partSize < file.sizeBytes) {
      resumeOffset = partSize;
    } else if (file.sizeBytes > 0 && partSize === file.sizeBytes) {
      let alreadyValid = false;
      try {
        const hashVerified = await verifyCompletedPart(
          ctx,
          destPath,
          partPath,
          file,
          file.sizeBytes,
          file.hash ?? null,
          progressIntervalMs
        );
        alreadyValid = true;
        fs.renameSync(partPath, destPath);
        fs.rmSync(metaPath, { force: true });
        return {
          fileId: file.id,
          poolId: pool.id,
          poolSlug: pool.slug,
          virtualPath: file.virtualPath,
          destPath,
          sizeBytes: file.sizeBytes,
          hash: file.hash ?? null,
          hashVerified,
          resumedFromBytes: file.sizeBytes,
        };
      } catch (err) {
        if (alreadyValid) {
          throw err;
        }
        fs.rmSync(partPath, { force: true });
        resumeOffset = 0;
      }
    }
  }

  const sidecar: PartSidecarMeta = {
    fileId: file.id,
    driveFileId: file.driveFileId,
    sizeBytes: file.sizeBytes,
    hash: file.hash ?? null,
    poolId: file.poolId,
  };
  fs.writeFileSync(metaPath, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');

  const headers: Record<string, string> = {};
  // Skip Range header for 0-byte files so Drive never returns HTTP 416.
  if (file.sizeBytes > 0 && resumeOffset > 0) {
    headers.Range = `bytes=${resumeOffset}-`;
  }

  const response = await ctx.transport.request(
    `/api/files/${encodeURIComponent(file.id)}/download?poolId=${file.poolId}`,
    { headers }
  );

  if (!response.ok) {
    await throwHttpError(response, 'Download failed.');
  }

  const headerFileId = response.headers.get('x-tsubasa-file-id')?.trim();
  if (headerFileId && headerFileId !== file.id) {
    throw new CliError(
      'RUNTIME_ERROR',
      `Server returned file ID '${headerFileId}' when requesting '${file.id}'.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const headerSizeRaw = response.headers.get('x-tsubasa-size')?.trim();
  const expectedSize =
    headerSizeRaw && /^\d+$/.test(headerSizeRaw) ? Number(headerSizeRaw) : file.sizeBytes;
  const expectedHash = response.headers.get('x-tsubasa-hash')?.trim() || file.hash || null;

  let effectiveOffset = resumeOffset;
  let appendMode = false;

  if (resumeOffset > 0 && response.status === 206) {
    const contentRange = response.headers.get('content-range')?.trim() ?? '';
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
    if (!match) {
      await response.body?.cancel().catch(() => {});
      throw new CliError(
        'RUNTIME_ERROR',
        `Server returned HTTP 206 without a valid Content-Range header ('${contentRange || 'missing'}') while resuming '${file.virtualPath}' at byte ${resumeOffset}.`,
        { exitCode: EXIT_CODES.RUNTIME }
      );
    }
    const rangeStart = Number(match[1]);
    const rangeEnd = Number(match[2]);
    const rangeTotal = match[3] === '*' ? null : Number(match[3]);
    if (
      !Number.isSafeInteger(rangeStart) ||
      !Number.isSafeInteger(rangeEnd) ||
      rangeStart !== resumeOffset ||
      rangeEnd < rangeStart ||
      (rangeTotal !== null && rangeTotal !== expectedSize)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new CliError(
        'RUNTIME_ERROR',
        `Server returned unexpected Content-Range '${contentRange}' while resuming '${file.virtualPath}' at byte ${resumeOffset} (expected size ${expectedSize}).`,
        { exitCode: EXIT_CODES.RUNTIME }
      );
    }
    appendMode = true;
  } else if (resumeOffset > 0 && response.status === 200) {
    // If a resumed request returns HTTP 200 instead of 206, truncate .part to 0 bytes before writing.
    if (fs.existsSync(partPath)) {
      fs.truncateSync(partPath, 0);
    }
    effectiveOffset = 0;
    appendMode = false;
  } else if (resumeOffset > 0) {
    await response.body?.cancel().catch(() => {});
    throw new CliError(
      'RUNTIME_ERROR',
      `Unexpected HTTP ${response.status} while resuming '${file.virtualPath}' at byte ${resumeOffset}.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  let currentBytes = effectiveOffset;
  const startedAt = Date.now();
  let lastProgressAt = startedAt;

  emitDownloadStart(ctx, {
    fileId: file.id,
    virtualPath: file.virtualPath,
    destPath,
    partPath,
    totalBytes: expectedSize,
    resumedFromBytes: effectiveOffset,
  });

  const writeStream = fs.createWriteStream(partPath, {
    flags: appendMode ? 'a' : 'w',
  });

  try {
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writeChunkToStream(writeStream, value);
            currentBytes += value.byteLength;
            if (progressIntervalMs > 0) {
              const now = Date.now();
              if (now - lastProgressAt >= progressIntervalMs) {
                const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
                const speed = (currentBytes - effectiveOffset) / elapsedSec;
                emitProgress(ctx, {
                  fileId: file.id,
                  virtualPath: file.virtualPath,
                  destPath,
                  partPath,
                  label: file.name,
                  currentBytes,
                  totalBytes: expectedSize,
                  speedBytesPerSec: speed,
                });
                lastProgressAt = now;
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    await new Promise<void>((resolve, reject) => {
      writeStream.once('error', reject);
      writeStream.once('finish', resolve);
      writeStream.end();
    });
  } catch (err) {
    writeStream.destroy();
    throw err;
  }

  const totalElapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
  emitProgress(ctx, {
    fileId: file.id,
    virtualPath: file.virtualPath,
    destPath,
    partPath,
    label: file.name,
    currentBytes,
    totalBytes: expectedSize,
    speedBytesPerSec: (currentBytes - effectiveOffset) / totalElapsedSec,
    done: true,
  });

  const hashVerified = await verifyCompletedPart(
    ctx,
    destPath,
    partPath,
    file,
    expectedSize,
    expectedHash,
    progressIntervalMs
  );

  fs.renameSync(partPath, destPath);
  fs.rmSync(metaPath, { force: true });

  return {
    fileId: file.id,
    poolId: pool.id,
    poolSlug: pool.slug,
    virtualPath: file.virtualPath,
    destPath,
    sizeBytes: expectedSize,
    hash: expectedHash,
    hashVerified,
    resumedFromBytes: effectiveOffset,
  };
}

export async function handleDownload(ctx: CliContext, args: string[]): Promise<void> {
  let useStdin = false;
  let progressIntervalOverrideMs: number | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--stdin') {
      useStdin = true;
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

  const stdinLines = useStdin ? await readStdinLines() : [];
  let remoteInputs: string[] = [];
  let localArg: string | undefined;

  if (useStdin) {
    if (positionals.length > 1) {
      throw new CliError('USAGE_ERROR', 'Usage: tsubasa download --stdin [local-dir]', {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    remoteInputs = stdinLines;
    localArg = positionals[0];
  } else {
    if (positionals.length === 0) {
      throw new CliError('USAGE_ERROR', 'Usage: tsubasa download <remote-path> [local-path]', {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    if (positionals.length === 1) {
      remoteInputs = [positionals[0]];
    } else if (positionals.length === 2) {
      remoteInputs = [positionals[0]];
      localArg = positionals[1];
    } else {
      remoteInputs = positionals.slice(0, -1);
      localArg = positionals[positionals.length - 1];
    }
  }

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
      const stat = await statRemoteItem(ctx, target.pool.id, target.path);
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
      const partPath = `${t.destPath}.part`;
      const meta = readPartMeta(`${t.destPath}.part.meta.json`);
      const partSize =
        meta && metaMatches(meta, t.file) && fs.existsSync(partPath)
          ? fs.statSync(partPath).size
          : 0;
      return {
        fileId: t.file.id,
        poolId: t.pool.id,
        poolSlug: t.pool.slug,
        virtualPath: t.file.virtualPath,
        destPath: t.destPath,
        sizeBytes: t.file.sizeBytes,
        resumeFromBytes: partSize > 0 && partSize <= t.file.sizeBytes ? partSize : 0,
      };
    });
    const totalBytes = preview.reduce((sum, item) => sum + item.sizeBytes, 0);
    emitSuccess(
      ctx,
      { dryRun: true, action: 'download', count: preview.length, totalBytes, files: preview },
      `[dry-run] download ${preview.length} file(s) (${formatBytes(totalBytes)})`
    );
    return;
  }

  const progressIntervalMs = resolveProgressIntervalMs(
    { json: ctx.flags.json },
    progressIntervalOverrideMs
  );
  const downloaded: DownloadResultItem[] = [];
  for (const task of tasks) {
    downloaded.push(await downloadFileResumable(ctx, task, progressIntervalMs));
  }

  const totalBytes = downloaded.reduce((sum, d) => sum + d.sizeBytes, 0);
  const summaryPayload =
    downloaded.length === 1 && !multipleSources && resolvedSources[0].stat.kind === 'file'
      ? downloaded[0]
      : { count: downloaded.length, totalBytes, files: downloaded };

  emitSuccess(
    ctx,
    summaryPayload,
    `Downloaded ${downloaded.length} file(s) (${formatBytes(totalBytes)}).`
  );
}
