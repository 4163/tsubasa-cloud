import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

export interface PartSidecarMeta {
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

export interface DownloadResultItem {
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

export function readPartMeta(metaPath: string): PartSidecarMeta | null {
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

export function metaMatches(meta: PartSidecarMeta, file: StatFileItem): boolean {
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

export async function downloadToStdout(ctx: CliContext, file: StatFileItem): Promise<void> {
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

export async function downloadFileResumable(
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
  let streamError: Error | null = null;
  writeStream.on('error', (err) => {
    streamError ??= err;
  });

  try {
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          if (streamError) {
            throw streamError;
          }
          const { done, value } = await reader.read();
          if (streamError) {
            throw streamError;
          }
          if (done) break;
          if (value && value.byteLength > 0) {
            await writeChunkToStream(writeStream, value);
            if (streamError) {
              throw streamError;
            }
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

    if (streamError) {
      throw streamError;
    }

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        writeStream.off('error', onError);
        writeStream.off('finish', onFinish);
        writeStream.off('close', onClose);
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onFinish = () => {
        if (streamError) {
          cleanup();
          reject(streamError);
        }
      };
      const onClose = () => {
        cleanup();
        if (streamError) {
          reject(streamError);
          return;
        }
        if (!writeStream.writableFinished) {
          reject(new Error(`Write stream for '${partPath}' closed before finishing.`));
          return;
        }
        resolve();
      };

      if (writeStream.closed || writeStream.destroyed) {
        onClose();
        return;
      }

      writeStream.once('error', onError);
      writeStream.once('finish', onFinish);
      writeStream.once('close', onClose);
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
