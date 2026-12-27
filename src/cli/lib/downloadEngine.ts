import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CliContext, PoolInfo } from '../context.js';
import { detectHashAlgorithm } from './chunks.js';
import { CliError, EXIT_CODES, throwHttpError } from './errors.js';
import {
  formatBytes,
  formatDuration,
  formatStderrEvent,
  renderProgressBar,
} from './format.js';
import type { StatFileItem } from './remoteFiles.js';
import { writeChunkToStream } from './streamWrite.js';

interface PartSidecarMeta {
  fileId: string;
  driveFileId: string;
  sizeBytes: number;
  hash: string | null;
  poolId: number;
}

export interface DownloadTask {
  pool: PoolInfo;
  file: StatFileItem;
  destPath: string;
}

export interface DownloadQueueContext {
  fields: { queueIndex: number; queueTotal: number; remotePath: string };
  reportBytes?: (bytes: number) => void;
}

interface DownloadContext extends CliContext {
  queue?: DownloadQueueContext;
}

export interface DownloadResultItem {
  fileId: string;
  poolId: number;
  poolSlug: string;
  virtualPath: string;
  destPath: string;
  sizeBytes: number;
  hash: string | null;
  hashVerified: boolean;
  hashAlgorithm: ReturnType<typeof detectHashAlgorithm>;
  skipped: boolean;
  resumedFromBytes: number;
}

class HashMismatchError extends CliError {}
class InterruptedDownload extends CliError {}

const RETRY_DELAYS_MS = [250, 500];
const INTERRUPTED_BODY_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function downloadResult(
  { pool, file, destPath }: DownloadTask,
  hashVerified: boolean,
  resumedFromBytes: number,
  skipped = false
): DownloadResultItem {
  return {
    fileId: file.id,
    poolId: pool.id,
    poolSlug: pool.slug,
    virtualPath: file.virtualPath,
    destPath,
    sizeBytes: file.sizeBytes,
    hash: file.hash,
    hashAlgorithm: detectHashAlgorithm(file.hash),
    hashVerified,
    skipped,
    resumedFromBytes,
  };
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

export function resumableBytes({ file, destPath }: DownloadTask): number {
  const meta = readPartMeta(`${destPath}.part.meta.json`);
  if (!meta || !metaMatches(meta, file)) return 0;
  const part = fs.statSync(`${destPath}.part`, { throwIfNoEntry: false });
  return part?.isFile() && part.size <= file.sizeBytes ? part.size : 0;
}

async function computeFileHash(
  filePath: string,
  algorithm: 'md5' | 'sha256',
  signal?: AbortSignal,
  onProgress?: (bytesRead: number) => void
): Promise<string> {
  const hash = createHash(algorithm);
  let bytesRead = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { signal });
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
  ctx: DownloadContext,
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
      ...ctx.queue?.fields,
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
  ctx: DownloadContext,
  opts: {
    fileId: string;
    virtualPath: string;
    destPath: string;
    partPath: string;
    label: string;
    currentBytes: number;
    totalBytes: number;
    speedBytesPerSec: number;
    ts: number;
    done?: boolean;
  }
): void {
  if (ctx.flags.quiet) {
    return;
  }
  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        ...ctx.queue?.fields,
        event: opts.done ? 'download_complete' : 'download_progress',
        ts: opts.ts,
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
  if (ctx.queue?.reportBytes) {
    ctx.queue.reportBytes(opts.currentBytes);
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
  ctx: DownloadContext,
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
        ...ctx.queue?.fields,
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
  ctx: DownloadContext,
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
        ...ctx.queue?.fields,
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
  if (ctx.queue?.reportBytes) {
    ctx.queue.reportBytes(opts.currentBytes);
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
  ctx: DownloadContext,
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
        ...ctx.queue?.fields,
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
  if (!opts.algorithm || ctx.queue?.reportBytes) {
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

export function openDownloadReader(response: Response, signal?: AbortSignal, stdout?: NodeJS.WriteStream) {
  const reader = response.body?.getReader();
  let cancellation: Promise<void> | undefined;
  const abort = () => {
    cancellation = reader?.cancel(signal?.reason).catch(() => {});
    if (stdout?.writableNeedDrain) stdout.destroy();
  };
  if (reader) {
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }
  return {
    reader,
    async release() {
      signal?.removeEventListener('abort', abort);
      await cancellation;
      reader?.releaseLock();
    },
  };
}

async function readDownloadChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  file: StatFileItem,
  signal?: AbortSignal
) {
  try {
    signal?.throwIfAborted();
    const chunk = await reader.read();
    signal?.throwIfAborted();
    return chunk;
  } catch (err) {
    if (!(err instanceof Error) || err.name === 'AbortError' || err instanceof CliError) throw err;
    const cause = err.cause instanceof Error ? err.cause : err;
    const code = 'code' in cause ? cause.code : undefined;
    if (code ? !INTERRUPTED_BODY_CODES.has(String(code)) : err.message !== 'terminated') throw err;
    throw new InterruptedDownload(
      'UPSTREAM_ERROR',
      `Connection lost while downloading '${file.virtualPath}'.`,
      {
        cause: err,
        hint: 'Run the download again. Use a local destination to resume interrupted transfers.',
      }
    );
  }
}

export async function downloadToStdout(ctx: CliContext, file: StatFileItem): Promise<void> {
  const response = await ctx.transport.request(
    `/api/files/${encodeURIComponent(file.id)}/download?poolId=${file.poolId}`,
    { signal: ctx.signal }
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
    await response.body?.cancel().catch(() => {});
    throw new CliError(
      'RUNTIME_ERROR',
      `Unsupported hash format '${expectedHash}' for '${file.virtualPath}'.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const hasher = hashAlgo ? createHash(hashAlgo) : null;
  let actualBytes = 0;

  const { reader, release } = openDownloadReader(response, ctx.signal, ctx.stdout);
  if (reader) {
    try {
      while (true) {
        const { done, value } = await readDownloadChunk(reader, file, ctx.signal);
        if (done) break;
        if (value && value.byteLength > 0) {
          actualBytes += value.byteLength;
          hasher?.update(value);
          await writeChunkToStream(ctx.stdout, value);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      await release();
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

async function verifyLocalFile(
  ctx: DownloadContext,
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
      `Size mismatch for '${partPath}': expected ${expectedSize} bytes, got ${actualSize} bytes.`,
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
    if (!ctx.flags.quiet && !ctx.flags.json && !ctx.queue?.reportBytes) {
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
    ctx.signal,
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
  if (actualHash !== expectedHash.trim().toLowerCase()) {
    throw new HashMismatchError(
      'RUNTIME_ERROR',
      `Hash mismatch for '${partPath}': expected ${expectedHash}, got ${actualHash}.`,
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

async function checkDestination(
  ctx: DownloadContext,
  task: DownloadTask,
  progressIntervalMs: number,
  verifyOnly: boolean
): Promise<DownloadResultItem | null> {
  const { file, destPath } = task;
  const dest = fs.statSync(destPath, { throwIfNoEntry: false });
  if (!dest?.isFile()) {
    if (!verifyOnly) return null;
    throw new CliError('FILE_NOT_FOUND', `No local file at '${destPath}'.`);
  }
  if (!detectHashAlgorithm(file.hash)) {
    if (!verifyOnly) return null;
    throw new CliError(
      'RUNTIME_ERROR',
      `No supported checksum for '${file.virtualPath}'. Expected MD5 or SHA-256.`
    );
  }
  if (!verifyOnly && dest.size !== file.sizeBytes) return null;
  try {
    await verifyLocalFile(ctx, destPath, destPath, file, file.sizeBytes, file.hash, progressIntervalMs);
  } catch (err) {
    if (!verifyOnly && err instanceof HashMismatchError) return null;
    throw err;
  }
  return downloadResult(task, true, 0, true);
}

export async function downloadFileResumable(
  context: CliContext,
  task: DownloadTask,
  progressIntervalMs: number,
  verifyOnly = false,
  queue?: DownloadQueueContext
): Promise<DownloadResultItem> {
  const ctx: DownloadContext = queue ? { ...context, queue } : context;
  ctx.signal?.throwIfAborted();
  const existing = await checkDestination(ctx, task, progressIntervalMs, verifyOnly);
  ctx.signal?.throwIfAborted();
  if (existing) return existing;

  const { file, destPath } = task;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadAttempt(ctx, task, progressIntervalMs);
    } catch (err) {
      ctx.signal?.throwIfAborted();
      if (
        !(err instanceof InterruptedDownload) &&
        !(err instanceof CliError && err.code === 'SERVER_UNREACHABLE')
      ) {
        throw err;
      }
      const resumedFromBytes = resumableBytes(task);
      const details = {
        fileId: file.id,
        virtualPath: file.virtualPath,
        destPath,
        partPath: `${destPath}.part`,
        totalBytes: file.sizeBytes,
        resumedFromBytes,
      };
      const delayMs = RETRY_DELAYS_MS[attempt - 1];
      if (delayMs === undefined) {
        throw new CliError(
          'UPSTREAM_ERROR',
          `Download of '${file.virtualPath}' interrupted after ${attempt} attempts.`,
          {
            cause: err,
            details: { ...details, attempts: attempt },
            hint: resumedFromBytes > 0
              ? `Saved ${resumedFromBytes} bytes in '${details.partPath}'. Run the same command to resume.`
              : 'No partial data was saved. Check the connection and run the same command again.',
          }
        );
      }
      if (!ctx.flags.quiet && !ctx.queue?.reportBytes) {
        const maxAttempts = RETRY_DELAYS_MS.length + 1;
        ctx.stderr.write(
          ctx.flags.json
            ? formatStderrEvent({
                ...ctx.queue?.fields,
                event: 'download_retry', ...details, attempt: attempt + 1, maxAttempts, delayMs,
              })
            : `Retrying '${file.virtualPath}' from byte ${resumedFromBytes} in ${delayMs} ms (attempt ${attempt + 1}/${maxAttempts}).\n`
        );
      }
      await delay(delayMs, undefined, { signal: ctx.signal });
    }
  }
}

async function downloadAttempt(
  ctx: DownloadContext,
  task: DownloadTask,
  progressIntervalMs: number
): Promise<DownloadResultItem> {
  const { file, destPath } = task;
  const partPath = `${destPath}.part`;
  const metaPath = `${partPath}.meta.json`;
  let resumeOffset = resumableBytes(task);
  if (resumeOffset > 0 && resumeOffset === file.sizeBytes) {
    try {
      const verified = await verifyLocalFile(
        ctx, destPath, partPath, file, file.sizeBytes, file.hash, progressIntervalMs
      );
      ctx.signal?.throwIfAborted();
      fs.renameSync(partPath, destPath);
      fs.rmSync(metaPath, { force: true });
      return downloadResult(task, verified, resumeOffset);
    } catch (err) {
      if (!(err instanceof HashMismatchError)) throw err;
      fs.rmSync(partPath);
      resumeOffset = 0;
    }
  }

  const sidecar: PartSidecarMeta = {
    fileId: file.id,
    driveFileId: file.driveFileId,
    sizeBytes: file.sizeBytes,
    hash: file.hash ?? null,
    poolId: file.poolId,
  };

  const headers: Record<string, string> = {};
  // Skip Range header for 0-byte files so Drive never returns HTTP 416.
  if (file.sizeBytes > 0 && resumeOffset > 0) {
    headers.Range = `bytes=${resumeOffset}-`;
  }

  const response = await ctx.transport.request(
    `/api/files/${encodeURIComponent(file.id)}/download?poolId=${file.poolId}`,
    { headers, signal: ctx.signal }
  );

  if (!response.ok) {
    await throwHttpError(response, 'Download failed.');
  }

  const headerFileId = response.headers.get('x-tsubasa-file-id')?.trim();
  if (headerFileId && headerFileId !== file.id) {
    await response.body?.cancel().catch(() => {});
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

  if (expectedSize !== file.sizeBytes || expectedHash?.toLowerCase() !== file.hash?.trim().toLowerCase()) {
    await response.body?.cancel().catch(() => {});
    throw new CliError('RUNTIME_ERROR', `Download metadata changed for '${file.virtualPath}'.`);
  }

  const appendMode = response.status === 206 && resumeOffset > 0;
  if (appendMode) {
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
      rangeEnd !== expectedSize - 1 ||
      (rangeTotal !== null && rangeTotal !== expectedSize)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new CliError(
        'RUNTIME_ERROR',
        `Server returned unexpected Content-Range '${contentRange}' while resuming '${file.virtualPath}' at byte ${resumeOffset} (expected size ${expectedSize}).`,
        { exitCode: EXIT_CODES.RUNTIME }
      );
    }
  } else if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new CliError(
      'RUNTIME_ERROR',
      `Unexpected HTTP ${response.status} while resuming '${file.virtualPath}' at byte ${resumeOffset}.`,
      { exitCode: EXIT_CODES.RUNTIME }
    );
  }

  const effectiveOffset = appendMode ? resumeOffset : 0;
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

  const { reader, release } = openDownloadReader(response, ctx.signal);
  try {
    ctx.signal?.throwIfAborted();
    const output = await fs.promises.open(partPath, appendMode ? 'a' : 'w');
    try {
      fs.writeFileSync(metaPath, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
      let lastProgressBytes = currentBytes;
      while (reader) {
        const { done, value } = await readDownloadChunk(reader, file, ctx.signal);
        if (done) break;
        if (value.byteLength === 0) continue;
        await output.writeFile(value);
        currentBytes += value.byteLength;
        if (progressIntervalMs === 0) continue;
        const now = Date.now();
        const intervalMs = now - lastProgressAt;
        if (intervalMs < progressIntervalMs) continue;
        emitProgress(ctx, {
          fileId: file.id,
          virtualPath: file.virtualPath,
          destPath,
          partPath,
          label: file.name,
          currentBytes,
          totalBytes: expectedSize,
          speedBytesPerSec: (currentBytes - lastProgressBytes) * 1000 / intervalMs,
          ts: now,
        });
        lastProgressAt = now;
        lastProgressBytes = currentBytes;
      }
    } finally {
      await output.close();
    }
  } catch (err) {
    await reader?.cancel().catch(() => {});
    throw err;
  } finally {
    await release();
  }

  ctx.signal?.throwIfAborted();
  const completedAt = Date.now();
  const totalElapsedSec = Math.max(0.001, (completedAt - startedAt) / 1000);
  emitProgress(ctx, {
    fileId: file.id,
    virtualPath: file.virtualPath,
    destPath,
    partPath,
    label: file.name,
    currentBytes,
    totalBytes: expectedSize,
    speedBytesPerSec: (currentBytes - effectiveOffset) / totalElapsedSec,
    ts: completedAt,
    done: true,
  });

  const hashVerified = await verifyLocalFile(
    ctx, destPath, partPath, file, expectedSize, expectedHash, progressIntervalMs
  );
  ctx.signal?.throwIfAborted();
  fs.renameSync(partPath, destPath);
  fs.rmSync(metaPath, { force: true });
  return downloadResult(task, hashVerified, effectiveOffset);
}
