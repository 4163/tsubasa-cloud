import type { CliContext } from '../context.js';
import { downloadFileResumable, type DownloadResultItem, type DownloadTask } from './downloadEngine.js';
import { CliError, isAbortError, toCliErrorEnvelope, type ExitCode } from './errors.js';
import { formatBytes, formatStderrEvent } from './format.js';

interface QueueOptions {
  concurrency: number;
  keepGoing: boolean;
  verifyOnly: boolean;
  progressIntervalMs: number;
}

interface ItemFailure {
  queueIndex: number;
  fileId: string;
  remotePath: string;
  destPath: string;
  code: string;
  exitCode: ExitCode;
  message: string;
}

function aggregateProgress(ctx: CliContext, tasks: readonly DownloadTask[], options: QueueOptions) {
  if (options.concurrency === 1 || !tasks.length || ctx.flags.json || ctx.flags.quiet || !ctx.stderr.isTTY) {
    return;
  }
  const total = tasks.reduce((sum, task) => sum + task.file.sizeBytes, 0);
  const active = new Map<number, number>();
  let finished = 0;
  let completedBytes = 0;
  let lastUpdate = 0;

  function render(final = false) {
    const now = Date.now();
    if (!final && lastUpdate && (!options.progressIntervalMs || now - lastUpdate < options.progressIntervalMs)) return;
    lastUpdate = now;
    let bytes = completedBytes;
    for (const current of active.values()) bytes += current;
    const action = options.verifyOnly ? 'Verify' : 'Download';
    const line = `${action} ${finished}/${tasks.length} | ${active.size} active | ${formatBytes(bytes)} / ${formatBytes(total)}`;
    const width = Math.max(1, (ctx.stderr.columns || 80) - 1);
    ctx.stderr.write(`\r${line.slice(0, width)}\x1b[K${final ? '\n' : ''}`);
  }

  return {
    start(index: number) {
      active.set(index, 0);
      render();
      return (bytes: number) => {
        active.set(index, Math.max(bytes, active.get(index) ?? 0));
        render();
      };
    },
    settle(index: number, success: boolean) {
      active.delete(index);
      if (success) completedBytes += tasks[index].file.sizeBytes;
      finished++;
      render();
    },
    finish: () => render(true),
  };
}

export async function runDownloadQueue(
  ctx: CliContext,
  tasks: readonly DownloadTask[],
  options: QueueOptions
): Promise<DownloadResultItem[]> {
  const results = new Array<DownloadResultItem>(tasks.length);
  const failures: ItemFailure[] = [];
  const progress = aggregateProgress(ctx, tasks, options);
  let nextIndex = 0;
  let interrupted: unknown;
  let singleError: unknown;
  let skipped = 0;

  function emit(event: string, fields: Record<string, unknown>) {
    if (ctx.flags.json && !ctx.flags.quiet) {
      ctx.stderr.write(formatStderrEvent({ event, ...fields }));
    }
  }

  async function worker() {
    while (nextIndex < tasks.length && !ctx.signal?.aborted && !interrupted) {
      if (!options.keepGoing && failures.length) return;
      const queueIndex = nextIndex++;
      const task = tasks[queueIndex];
      const fields = { queueIndex, queueTotal: tasks.length, remotePath: task.file.virtualPath };
      const item = { ...fields, fileId: task.file.id, destPath: task.destPath };
      emit('download_dispatched', item);
      try {
        const result = await downloadFileResumable(ctx, task, options.progressIntervalMs, options.verifyOnly, {
          fields,
          reportBytes: progress?.start(queueIndex),
        });
        results[queueIndex] = result;
        if (result.skipped) skipped++;
        emit('download_item_complete', {
          ...item,
          status: result.skipped ? 'skipped' : 'downloaded',
          skipped: result.skipped,
          hashVerified: result.hashVerified,
        });
      } catch (err) {
        if (isAbortError(err) || ctx.signal?.aborted) {
          interrupted ??= ctx.signal?.reason ?? err;
          return;
        }
        if (tasks.length === 1) singleError = err;
        const { code, exitCode, message } = toCliErrorEnvelope(err, ctx.flags).error;
        const failure = { ...item, code, exitCode, message };
        failures.push(failure);
        emit('download_item_failed', failure);
      } finally {
        progress?.settle(queueIndex, !!results[queueIndex]);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(options.concurrency, tasks.length) }, worker));
  } finally {
    progress?.finish();
  }
  ctx.signal?.throwIfAborted();
  if (interrupted) throw interrupted;
  if (!failures.length) return results;
  if (tasks.length === 1) throw singleError;

  failures.sort((a, b) => a.queueIndex - b.queueIndex);
  const first = failures[0];
  const details = {
    requested: tasks.length,
    succeeded: nextIndex - failures.length - skipped,
    skipped,
    failed: failures.length,
    notStarted: tasks.length - nextIndex,
    failures,
  };
  throw new CliError(first.code,
    `${details.failed} of ${details.requested} failed, ${details.notStarted} not started. ${first.message}`,
    { exitCode: first.exitCode, details }
  );
}
