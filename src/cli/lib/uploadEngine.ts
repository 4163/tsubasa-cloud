import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { CliContext } from '../context.js';
import {
  buildContentRangeHeader,
  DEFAULT_CHUNK_SIZE_BYTES,
  SMALL_UPLOAD_FAST_PATH_BYTES,
  toZeroCopyUint8ArrayView,
} from './chunks.js';
import { CliError, EXIT_CODES } from './errors.js';
import {
  formatBytes,
  formatStderrEvent,
  renderProgressBar,
  resolveProgressIntervalMs,
} from './format.js';
import { toAccountRef } from './redact.js';
import { statOptional } from './remoteFiles.js';

export type UploadConflictPolicy = 'reject' | 'replace' | 'keep_both' | 'skip';

export interface LocalUploadCandidate {
  localPath: string;
  relativePath: string;
  virtualPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface UploadFileResult {
  virtualPath: string;
  localPath: string | null;
  sizeBytes: number;
  status: 'uploaded' | 'skipped';
  fileId: string | null;
  jobId: string | null;
  accountId: string | null;
  accountRef: string | null;
  fastPath: boolean;
}

interface InitUploadResponse {
  skipped: boolean;
  reason?: string;
  existingFileId?: string;
  jobId?: string;
  itemId?: string;
  fileId?: string;
  status?: string;
  accountId?: string;
  poolId: number;
  virtualPath: string;
  chunkSizeBytes?: number;
  offsetBytes?: number;
  totalBytes?: number;
}

interface ProbeUploadResponse {
  jobId: string;
  status: 'running' | 'completed';
  offsetBytes: number;
  totalBytes: number;
  sessionRestarted: boolean;
  accountId: string;
  poolId: number;
  virtualPath: string;
  chunkSizeBytes: number;
  file?: Record<string, unknown>;
}

interface ChunkUploadResponse {
  jobId: string;
  status: 'running' | 'completed';
  completed: boolean;
  offsetBytes: number;
  totalBytes: number;
  file?: Record<string, unknown>;
}

interface UploadJobDetailResponse {
  job: {
    id: string;
    kind: string;
    status: string;
    poolId: number | null;
    totalBytes: number;
    transferredBytes: number;
    metadata: Record<string, unknown> | null;
  };
}

function emitUploadProgress(
  ctx: CliContext,
  opts: {
    jobId: string | null;
    virtualPath: string;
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
        event: opts.done ? 'upload_complete' : 'upload_progress',
        jobId: opts.jobId,
        virtualPath: opts.virtualPath,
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

async function readLocalRange(
  filePath: string,
  start: number,
  length: number
): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        length - totalRead,
        start + totalRead
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }
    return totalRead === length ? buffer : buffer.subarray(0, totalRead);
  } finally {
    await handle.close();
  }
}

async function hashLocalFilePrefix(
  filePath: string,
  endExclusive: number
): Promise<ReturnType<typeof createHash>> {
  const hasher = createHash('md5');
  if (endExclusive <= 0) {
    return hasher;
  }
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath, {
      start: 0,
      end: endExclusive - 1,
    });
    stream.on('data', (chunk) => hasher.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hasher;
}

export async function uploadSmallLocalFile(
  ctx: CliContext,
  poolId: number,
  candidate: LocalUploadCandidate,
  conflictMode: UploadConflictPolicy
): Promise<UploadFileResult> {
  if (conflictMode === 'skip') {
    const existing = await statOptional(ctx, poolId, candidate.virtualPath);
    if (existing && existing.kind === 'file') {
      return {
        virtualPath: candidate.virtualPath,
        localPath: candidate.localPath,
        sizeBytes: candidate.sizeBytes,
        status: 'skipped',
        fileId: existing.item.id,
        jobId: null,
        accountId: null,
        accountRef: null,
        fastPath: true,
      };
    }
  }

  const effectiveConflict = conflictMode === 'skip' ? 'reject' : conflictMode;
  const startedAt = Date.now();

  const bodyStream =
    candidate.sizeBytes === 0
      ? null
      : (Readable.toWeb(fs.createReadStream(candidate.localPath)) as ReadableStream<Uint8Array>);

  const params = new URLSearchParams({
    virtualPath: candidate.virtualPath,
    sizeBytes: String(candidate.sizeBytes),
    poolId: String(poolId),
    conflictMode: effectiveConflict,
  });

  const init: RequestInit & { duplex?: string } = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
    },
    ...(bodyStream ? { body: bodyStream as NonNullable<RequestInit['body']>, duplex: 'half' } : {}),
  };

  const saved = await ctx.transport.requestJson<{
    id: string;
    virtualPath: string;
    accountId: string;
    sizeBytes: number;
  }>(`/api/files/upload?${params.toString()}`, init);

  const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
  emitUploadProgress(ctx, {
    jobId: null,
    virtualPath: saved.virtualPath,
    label: path.basename(candidate.localPath),
    currentBytes: saved.sizeBytes,
    totalBytes: saved.sizeBytes,
    speedBytesPerSec: saved.sizeBytes / elapsedSec,
    done: true,
  });

  return {
    virtualPath: saved.virtualPath,
    localPath: candidate.localPath,
    sizeBytes: saved.sizeBytes,
    status: 'uploaded',
    fileId: saved.id,
    jobId: null,
    accountId: saved.accountId,
    accountRef: toAccountRef(saved.accountId),
    fastPath: true,
  };
}

function createStdinReader(sizeBytes: number) {
  const input = process.stdin[Symbol.asyncIterator]();
  let received = 0;
  let retained = Buffer.alloc(0);
  let retainedStart = 0;
  let ended = false;

  return async (start: number, length: number) => {
    if (start < retainedStart || start > received) {
      throw new CliError('RUNTIME_ERROR', `Cannot replay stdin at byte ${start}. Run the upload again.`);
    }
    const end = start + length;
    const parts: Buffer[] = [retained.subarray(start - retainedStart)];
    while (!ended && (received < end || end === sizeBytes)) {
      const { value, done } = await input.next();
      if (done) {
        ended = true;
        break;
      }
      const buf = typeof value === 'string' ? Buffer.from(value) : value;
      received += buf.byteLength;
      if (received > sizeBytes) {
        throw new CliError(
          'VALIDATION_ERROR',
          `Stdin stream exceeded declared --size ${sizeBytes} bytes (received at least ${received} bytes).`
        );
      }
      parts.push(buf);
    }
    if (received < end) {
      throw new CliError('VALIDATION_ERROR', `Stdin stream ended at ${received} bytes, expected --size ${sizeBytes}.`);
    }
    retained = parts.length === 1 ? retained.subarray(start - retainedStart) : Buffer.concat(parts);
    retainedStart = start;
    return retained.subarray(0, length);
  };
}

async function streamUploadChunks(
  ctx: CliContext,
  opts: {
    jobId: string;
    localPath: string | null;
    virtualPath: string;
    totalBytes: number;
    chunkSizeBytes: number;
    initialOffset: number;
    progressIntervalMs?: number;
  }
): Promise<ChunkUploadResponse> {
  const { jobId, localPath, totalBytes } = opts;
  const progressIntervalMs = resolveProgressIntervalMs({ json: ctx.flags.json }, opts.progressIntervalMs);
  const base = `/api/transfers/${encodeURIComponent(jobId)}`;
  const readStdin = localPath ? null : createStdinReader(totalBytes);
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let offset = opts.initialOffset;
  let highWater = offset;
  let stalled = 0;
  let hasher = localPath ? await hashLocalFilePrefix(localPath, offset) : createHash('md5');

  async function probe(localMd5?: string): Promise<ChunkUploadResponse> {
    const stats = localPath ? fs.statSync(localPath) : null;
    const params = new URLSearchParams({ sizeBytes: String(stats?.size ?? totalBytes) });
    if (stats) params.set('mtimeMs', String(Math.round(stats.mtimeMs)));
    if (localMd5) params.set('localMd5', localMd5);
    const result = await ctx.transport.requestJson<ProbeUploadResponse>(`${base}/probe?${params}`);
    return { ...result, completed: result.status === 'completed' };
  }

  while (true) {
    const length = Math.min(opts.chunkSizeBytes, totalBytes - offset);
    const end = offset + length;
    const chunk = localPath
      ? await readLocalRange(localPath, offset, length)
      : await readStdin!(offset, length);
    if (chunk.byteLength !== length) {
      throw new CliError('LOCAL_FILE_CHANGED', `Local file '${localPath}' shrank unexpectedly during upload.`, {
        exitCode: EXIT_CODES.CONFLICT,
      });
    }

    const nextHash = hasher.copy().update(chunk);
    const finalMd5 = end === totalBytes ? nextHash.copy().digest('hex') : undefined;
    let res: ChunkUploadResponse;
    if (offset === totalBytes && totalBytes > 0) {
      res = await probe(finalMd5);
    } else {
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Range': buildContentRangeHeader(offset, Math.max(0, end - 1), totalBytes),
      };
      if (finalMd5) headers['X-Tsubasa-Local-Md5'] = finalMd5;
      try {
        res = await ctx.transport.requestJson<ChunkUploadResponse>(`${base}/chunk`, {
          method: 'PUT',
          headers,
          body: length ? toZeroCopyUint8ArrayView(chunk) : undefined,
        });
      } catch (err) {
        if (!(err instanceof CliError) ||
            !['UPLOAD_SESSION_EXPIRED', 'JOB_NOT_ACTIVE', 'SERVER_UNREACHABLE'].includes(err.code)) {
          throw err;
        }
        res = await probe(finalMd5);
      }
    }

    for (let attempt = 0; !res.completed && res.offsetBytes === totalBytes; attempt++) {
      if (attempt === 3) {
        throw new CliError('RUNTIME_ERROR', `Drive did not confirm completion of upload job '${jobId}'.`);
      }
      res = await probe(finalMd5);
    }
    const confirmed = res.offsetBytes;
    if (!Number.isSafeInteger(confirmed) || confirmed < 0 || confirmed > totalBytes ||
        (res.completed && (res.status !== 'completed' || confirmed !== totalBytes))) {
      throw new CliError('RUNTIME_ERROR', `Invalid upload response for job '${jobId}'.`);
    }
    if (!res.completed) {
      if (confirmed > highWater) {
        highWater = confirmed;
        stalled = 0;
      } else if (confirmed <= offset && ++stalled >= 4) {
        throw new CliError('RUNTIME_ERROR', `Upload job '${jobId}' stalled at byte ${confirmed}.`);
      }
      if (confirmed === end) {
        hasher = nextHash;
      } else if (localPath) {
        hasher = await hashLocalFilePrefix(localPath, confirmed);
      } else if (confirmed >= offset && confirmed < end) {
        hasher.update(chunk.subarray(0, confirmed - offset));
      } else {
        throw new CliError('RUNTIME_ERROR', `Cannot replay stdin at byte ${confirmed}. Run the upload again.`);
      }
    }

    offset = confirmed;
    const now = Date.now();
    if (res.completed || (progressIntervalMs > 0 && now - lastProgressAt >= progressIntervalMs)) {
      const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
      emitUploadProgress(ctx, {
        jobId,
        virtualPath: opts.virtualPath,
        label: localPath ? path.basename(localPath) : path.posix.basename(opts.virtualPath),
        currentBytes: offset,
        totalBytes,
        speedBytesPerSec: Math.max(0, offset - opts.initialOffset) / elapsedSec,
        done: res.completed,
      });
      lastProgressAt = now;
    }
    if (res.completed) return res;
  }
}

export async function resumeLocalUploadJob(
  ctx: CliContext,
  jobId: string
): Promise<Record<string, unknown>> {
  const detail = await ctx.transport.requestJson<UploadJobDetailResponse>(
    `/api/jobs/${encodeURIComponent(jobId)}`
  );
  const job = detail.job;
  if (job.kind !== 'upload') {
    throw new CliError('USAGE_ERROR', `Job '${jobId}' is '${job.kind}', not an upload job.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const localPath = typeof job.metadata?.localPath === 'string' ? job.metadata.localPath : null;
  if (!localPath) {
    throw new CliError(
      'USAGE_ERROR',
      `Upload job '${jobId}' has no localPath (stdin uploads cannot be resumed).`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }
  if (!fs.existsSync(localPath)) {
    throw new CliError('NOT_FOUND', `Local source file no longer exists: ${localPath}`, {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  const stats = fs.statSync(localPath);
  const probe = await ctx.transport.requestJson<ProbeUploadResponse>(
    `/api/transfers/${encodeURIComponent(jobId)}/probe?sizeBytes=${stats.size}&mtimeMs=${Math.round(stats.mtimeMs)}`
  );

  if (probe.status === 'completed') {
    return {
      jobId: probe.jobId,
      status: 'completed',
      virtualPath: probe.virtualPath,
      totalBytes: probe.totalBytes,
      offsetBytes: probe.totalBytes,
      alreadyCompleted: true,
      file: probe.file ?? null,
    };
  }

  const chunkResult = await streamUploadChunks(ctx, {
    jobId: probe.jobId,
    localPath,
    virtualPath: probe.virtualPath,
    totalBytes: probe.totalBytes,
    chunkSizeBytes: probe.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES,
    initialOffset: probe.offsetBytes,
  });

  return {
    jobId: chunkResult.jobId,
    status: chunkResult.status,
    virtualPath: chunkResult.file?.virtualPath ?? probe.virtualPath,
    totalBytes: chunkResult.totalBytes,
    offsetBytes: chunkResult.offsetBytes,
    sessionRestarted: probe.sessionRestarted,
    accountId: probe.accountId,
    accountRef: toAccountRef(probe.accountId),
    file: chunkResult.file ?? null,
  };
}

export async function uploadResumableLocalFile(
  ctx: CliContext,
  poolId: number,
  candidate: LocalUploadCandidate,
  conflictMode: UploadConflictPolicy,
  chunkSizeBytes: number,
  progressIntervalMs?: number
): Promise<UploadFileResult> {
  const initRes = await ctx.transport.requestJson<InitUploadResponse>('/api/transfers/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      virtualPath: candidate.virtualPath,
      sizeBytes: candidate.sizeBytes,
      poolId,
      localPath: candidate.localPath,
      mtimeMs: candidate.mtimeMs,
      chunkSizeBytes,
      conflictMode,
    }),
  });

  if (initRes.skipped) {
    return {
      virtualPath: initRes.virtualPath,
      localPath: candidate.localPath,
      sizeBytes: candidate.sizeBytes,
      status: 'skipped',
      fileId: initRes.existingFileId ?? null,
      jobId: null,
      accountId: null,
      accountRef: null,
      fastPath: false,
    };
  }

  const jobId = initRes.jobId as string;
  const chunkRes = await streamUploadChunks(ctx, {
    jobId,
    localPath: candidate.localPath,
    virtualPath: initRes.virtualPath,
    totalBytes: candidate.sizeBytes,
    chunkSizeBytes: initRes.chunkSizeBytes ?? chunkSizeBytes,
    initialOffset: initRes.offsetBytes ?? 0,
    progressIntervalMs,
  });

  const fileObj = chunkRes.file as { id?: string; virtualPath?: string; accountId?: string } | undefined;
  const accountId = fileObj?.accountId ?? initRes.accountId ?? null;
  return {
    virtualPath: fileObj?.virtualPath ?? initRes.virtualPath,
    localPath: candidate.localPath,
    sizeBytes: candidate.sizeBytes,
    status: 'uploaded',
    fileId: fileObj?.id ?? initRes.fileId ?? null,
    jobId,
    accountId,
    accountRef: accountId ? toAccountRef(accountId) : null,
    fastPath: false,
  };
}

export async function uploadLocalCandidates(
  ctx: CliContext,
  opts: {
    poolId: number;
    candidates: readonly LocalUploadCandidate[];
    conflictMode: UploadConflictPolicy;
    chunkSizeBytes: number;
    concurrency: number;
    progressIntervalMs?: number;
  }
): Promise<UploadFileResult[]> {
  const results: UploadFileResult[] = new Array(opts.candidates.length);
  let nextIdx = 0;
  const workerCount = Math.min(opts.concurrency, opts.candidates.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= opts.candidates.length) {
          return;
        }
        const candidate = opts.candidates[idx];
        if (candidate.sizeBytes <= SMALL_UPLOAD_FAST_PATH_BYTES) {
          results[idx] = await uploadSmallLocalFile(ctx, opts.poolId, candidate, opts.conflictMode);
        } else {
          results[idx] = await uploadResumableLocalFile(
            ctx,
            opts.poolId,
            candidate,
            opts.conflictMode,
            opts.chunkSizeBytes,
            opts.progressIntervalMs
          );
        }
      }
    })
  );

  return results;
}

export async function uploadFromStdin(
  ctx: CliContext,
  poolId: number,
  virtualPath: string,
  sizeBytes: number,
  conflictMode: UploadConflictPolicy,
  chunkSizeBytes: number,
  progressIntervalMs?: number
): Promise<UploadFileResult> {
  if (sizeBytes <= SMALL_UPLOAD_FAST_PATH_BYTES) {
    if (conflictMode === 'skip') {
      const existing = await statOptional(ctx, poolId, virtualPath);
      if (existing && existing.kind === 'file') {
        return {
          virtualPath,
          localPath: null,
          sizeBytes,
          status: 'skipped',
          fileId: existing.item.id,
          jobId: null,
          accountId: null,
          accountRef: null,
          fastPath: true,
        };
      }
    }

    const effectiveConflict = conflictMode === 'skip' ? 'reject' : conflictMode;
    const params = new URLSearchParams({
      virtualPath,
      sizeBytes: String(sizeBytes),
      poolId: String(poolId),
      conflictMode: effectiveConflict,
    });
    const bodyStream =
      sizeBytes === 0
        ? null
        : (Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);

    const saved = await ctx.transport.requestJson<{
      id: string;
      virtualPath: string;
      accountId: string;
      sizeBytes: number;
    }>(`/api/files/upload?${params.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      ...(bodyStream ? { body: bodyStream as NonNullable<RequestInit['body']>, duplex: 'half' } : {}),
    } as RequestInit);

    return {
      virtualPath: saved.virtualPath,
      localPath: null,
      sizeBytes: saved.sizeBytes,
      status: 'uploaded',
      fileId: saved.id,
      jobId: null,
      accountId: saved.accountId,
      accountRef: toAccountRef(saved.accountId),
      fastPath: true,
    };
  }

  const initRes = await ctx.transport.requestJson<InitUploadResponse>('/api/transfers/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      virtualPath,
      sizeBytes,
      poolId,
      chunkSizeBytes,
      conflictMode,
    }),
  });

  if (initRes.skipped) {
    return {
      virtualPath: initRes.virtualPath,
      localPath: null,
      sizeBytes,
      status: 'skipped',
      fileId: initRes.existingFileId ?? null,
      jobId: null,
      accountId: null,
      accountRef: null,
      fastPath: false,
    };
  }

  const jobId = initRes.jobId as string;
  let finalRes: ChunkUploadResponse;
  try {
    finalRes = await streamUploadChunks(ctx, {
      jobId,
      localPath: null,
      virtualPath: initRes.virtualPath,
      totalBytes: sizeBytes,
      chunkSizeBytes: initRes.chunkSizeBytes ?? chunkSizeBytes,
      initialOffset: 0,
      progressIntervalMs,
    });
  } catch (err) {
    process.stdin.destroy();
    await ctx.transport
      .request(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })
      .catch(() => {});
    throw err;
  }

  const fileObj = finalRes.file as { id?: string; virtualPath?: string; accountId?: string } | undefined;
  const accountId = fileObj?.accountId ?? initRes.accountId ?? null;
  return {
    virtualPath: fileObj?.virtualPath ?? initRes.virtualPath,
    localPath: null,
    sizeBytes,
    status: 'uploaded',
    fileId: fileObj?.id ?? initRes.fileId ?? null,
    jobId,
    accountId,
    accountRef: accountId ? toAccountRef(accountId) : null,
    fastPath: false,
  };
}
