import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { emitSuccess, type CliContext } from '../context.js';
import { openDownloadReader } from './downloadEngine.js';
import { localDestination, sanitizeWindowsName, type DownloadSource } from './downloadPlan.js';
import { buildCliErrorFromHttpResponse, CliError } from './errors.js';
import { formatBytes, formatStderrEvent, renderProgressBar } from './format.js';
import { writeChunkToStream } from './streamWrite.js';

interface ArchiveTicket {
  ticket: string;
  filename: string;
  fileCount: number;
  folderCount: number;
  totalBytes: number;
  contentLength: number;
}

function validateTicket(data: ArchiveTicket) {
  if (!data || typeof data.ticket !== 'string' || !/^[\w-]+$/.test(data.ticket) ||
      !Number.isSafeInteger(data.contentLength) || data.contentLength <= 0 ||
      [data.fileCount, data.folderCount, data.totalBytes].some((count) => !Number.isSafeInteger(count) || count < 0)) {
    throw new CliError('UPSTREAM_ERROR', 'Invalid archive response.');
  }
  const name = data.filename;
  if (typeof name !== 'string' || !name.trim() || sanitizeWindowsName(name) !== name) {
    throw new CliError('UPSTREAM_ERROR', 'Unsafe archive filename.');
  }
}

async function writeArchive(
  ctx: CliContext,
  response: Response,
  destPath: string,
  contentLength: number,
  onProgress: (bytes: number) => void
) {
  const { reader, release } = openDownloadReader(response, ctx.signal, destPath === '-' ? ctx.stdout : undefined);
  let tempPath: string | undefined;
  let bytesWritten = 0;
  try {
    ctx.signal?.throwIfAborted();
    const length = response.headers.get('content-length');
    if (!reader || response.status !== 200 || (length !== null && Number(length) !== contentLength)) {
      throw new CliError('UPSTREAM_ERROR', 'Unexpected archive response or length.');
    }
    let output: fs.FileHandle | undefined;
    if (destPath !== '-') {
      const dir = path.dirname(destPath);
      await fs.mkdir(dir, { recursive: true });
      const candidate = path.join(dir, `.tsubasa-${randomUUID()}.zip.tmp`);
      output = await fs.open(candidate, 'wx');
      tempPath = candidate;
    }
    try {
      while (true) {
        ctx.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        ctx.signal?.throwIfAborted();
        if (done) break;
        if (bytesWritten + value.byteLength > contentLength) {
          throw new CliError('UPSTREAM_ERROR', 'Archive exceeded its declared length.');
        }
        if (output) await output.writeFile(value);
        else await writeChunkToStream(ctx.stdout, value);
        bytesWritten += value.byteLength;
        onProgress(bytesWritten);
      }
    } finally {
      await output?.close();
    }
    if (bytesWritten !== contentLength) {
      throw new CliError('UPSTREAM_ERROR', `Archive ended after ${bytesWritten} of ${contentLength} bytes.`);
    }
    ctx.signal?.throwIfAborted();
    if (tempPath) await fs.rename(tempPath, destPath);
    return bytesWritten;
  } catch (err) {
    await reader?.cancel().catch(() => {});
    if (tempPath) await fs.rm(tempPath, { force: true });
    ctx.signal?.throwIfAborted();
    throw err;
  } finally {
    await release();
  }
}

export async function downloadArchive(
  ctx: CliContext,
  sources: readonly DownloadSource[],
  localArg: string | undefined,
  progressIntervalMs: number
): Promise<void> {
  const { id: poolId, slug: poolSlug } = sources[0].pool;
  const items = sources.map(({ pool, stat, virtualPath }) => {
    if (pool.id !== poolId) {
      throw new CliError('USAGE_ERROR', 'All --zip sources must belong to the same pool.');
    }
    if (virtualPath === '/' || !stat.item.id) {
      throw new CliError('USAGE_ERROR', 'Cannot archive a pool root.', {
        hint: `Run 'tsubasa download ${poolSlug}:/ ./dir' or pass top-level files and folders with --zip.`,
      });
    }
    return { kind: stat.kind, id: stat.item.id };
  });
  const base = localArg === '-' ? { destPath: '-', directory: false } : localDestination(localArg);
  if (ctx.flags.dryRun) {
    const targets = sources.map(({ virtualPath, stat }) => ({ kind: stat.kind, id: stat.item.id, virtualPath }));
    emitSuccess(ctx, {
      dryRun: true, mode: 'zip', poolId, poolSlug, targets,
      destPath: base.destPath, filename: null, contentLength: null,
    }, `[dry-run] archive ${targets.length} item(s) in ${poolSlug} -> ${base.destPath}${base.directory ? path.sep + '<server filename>' : ''}`);
    return;
  }

  const data = await ctx.transport.requestJson<ArchiveTicket>('/api/items/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ poolId, items }),
    signal: ctx.signal,
  });
  validateTicket(data);
  const { filename, fileCount, folderCount, totalBytes, contentLength } = data;
  const destPath = base.directory ? path.join(base.destPath, filename) : base.destPath;
  const metadata = { mode: 'zip', poolId, poolSlug, filename, destPath, fileCount, folderCount, totalBytes, contentLength };
  const response = await ctx.transport.request(`/api/items/download/${encodeURIComponent(data.ticket)}`, {
    signal: ctx.signal,
  });
  if (!response.ok) {
    const body = (await response.text()).replaceAll(data.ticket, '[redacted]');
    throw buildCliErrorFromHttpResponse(response.status, body, `Archive download failed (HTTP ${response.status}).`);
  }
  function report(event: string, bytesWritten: number) {
    if (ctx.flags.quiet) return;
    if (ctx.flags.json) {
      ctx.stderr.write(formatStderrEvent({ event, ...metadata, bytesWritten }));
    } else if (ctx.stderr.isTTY) {
      const bar = renderProgressBar({ current: bytesWritten, total: contentLength, label: filename });
      ctx.stderr.write(`\r${bar}${event === 'archive_complete' ? '\n' : ''}`);
    }
  }
  report('archive_start', 0);
  let lastTick = Date.now();
  const bytesWritten = await writeArchive(ctx, response, destPath, contentLength, (bytes) => {
    if (!progressIntervalMs) return;
    const now = Date.now();
    if (now - lastTick < progressIntervalMs) return;
    lastTick = now;
    report('archive_progress', bytes);
  });
  report('archive_complete', bytesWritten);
  if (destPath !== '-') {
    emitSuccess(ctx, { ...metadata, bytesWritten }, `Downloaded ${destPath} (${formatBytes(bytesWritten)}).`);
  }
}
