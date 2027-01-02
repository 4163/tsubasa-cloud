import type { FolderGrantRole, ViewerProgressEvent, ViewerResult, ViewerStreamEvent } from '../../shared/folderViewerShare.js';
import type { CliContext } from '../context.js';
import { CliError, mapErrorCodeToExitCode } from './errors.js';
import { DEFAULT_JSON_PROGRESS_INTERVAL_MS, DEFAULT_TTY_PROGRESS_INTERVAL_MS, formatStderrEvent } from './format.js';

type ViewerOutput = Pick<CliContext, 'flags' | 'stderr'>;

function invalidResponse(): CliError {
  return new CliError('UPSTREAM_ERROR', 'The server returned an invalid or incomplete folder sharing response.', {
    exitCode: mapErrorCodeToExitCode('UPSTREAM_ERROR', 502),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isViewerResult(value: unknown, expectedDryRun: boolean): value is ViewerResult {
  if (!isRecord(value) || value.dryRun !== expectedDryRun ||
      typeof value.planKey !== 'string' || !/^[0-9a-f]{64}$/.test(value.planKey) ||
      !Array.isArray(value.targets) || !value.targets.length || !Array.isArray(value.permissions) ||
      !Array.isArray(value.warnings) || value.warnings.some(w => w !== 'WHOLE_DRIVE_FOLDER' && w !== 'POOL_ROOT')) return false;

  const unconfirmed = new Set<string>();
  for (const [index, target] of value.targets.entries()) {
    if (!isRecord(target) || target.index !== index || !Array.isArray(target.folderIds) || !target.folderIds.length) return false;
    for (const id of target.folderIds) {
      if (typeof id !== 'string' || id === 'root' || !/^[A-Za-z0-9_-]+$/.test(id) || unconfirmed.has(id)) return false;
      unconfirmed.add(id);
    }
  }
  for (const permission of value.permissions) {
    if (!isRecord(permission) || typeof permission.folderId !== 'string' || !unconfirmed.delete(permission.folderId)) return false;
    const { status } = permission;
    if (status === 'existing') continue;
    if (expectedDryRun ? status !== 'would_grant' : status !== 'granted' && status !== 'reconciled') return false;
  }
  return unconfirmed.size === 0;
}

function isViewerEvent(value: unknown, dryRun: boolean): value is ViewerStreamEvent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case 'result':
      return isViewerResult(value.result, dryRun);
    case 'error':
      return isCount(value.status) && value.status >= 400 && value.status < 600 &&
        isText(value.code) && isText(value.error) && (value.hint === undefined || isText(value.hint));
    case 'progress':
      return value.dryRun === dryRun && (value.phase === 'verifying' || (!dryRun && value.phase === 'granting')) &&
        isCount(value.completed) && isCount(value.total) && value.completed <= value.total &&
        isCount(value.failed) && value.failed <= value.completed &&
        isCount(value.elapsedMs) && isCount(value.idleMs) &&
        (value.heartbeat === undefined || value.heartbeat === true);
    default:
      return false;
  }
}

function progressLine(event: ViewerProgressEvent, role: FolderGrantRole): string {
  const { phase, dryRun, completed, total, failed, heartbeat, idleMs } = event;
  const action = phase === 'granting' ? `Granting ${role === 'writer' ? 'Editor' : 'Viewer'} access`
    : dryRun ? 'Checking Drive folders' : 'Checking Drive folders before granting';
  const failures = phase === 'granting' && failed ? `, ${failed} failed` : '';
  const waiting = heartbeat ? ` (waiting on Drive, ${Math.floor(idleMs / 1000)}s)` : '';
  return `${action}: ${completed}/${total}${failures}${waiting}`;
}

function folderProgress({ flags, stderr }: ViewerOutput, role: FolderGrantRole) {
  const tty = !flags.json && stderr.isTTY;
  const interval = tty ? DEFAULT_TTY_PROGRESS_INTERVAL_MS : DEFAULT_JSON_PROGRESS_INTERVAL_MS;
  let last: ViewerProgressEvent | undefined;
  let lastAt = 0;
  let partialLine = false;

  function report(event: ViewerProgressEvent) {
    if (flags.quiet) return;
    const { phase, dryRun, completed, total, failed, elapsedMs, idleMs, heartbeat } = event;
    const now = performance.now();
    const final = completed === total;
    if (last?.phase === phase && completed !== 0 && !final && !heartbeat &&
        failed <= last.failed && now - lastAt < interval) return;
    last = event;
    lastAt = now;
    if (flags.json) {
      stderr.write(formatStderrEvent({
        event: role === 'writer' ? 'folder_editor_progress' : 'folder_viewer_progress',
        phase, dryRun, completed, total, failed, elapsedMs, idleMs,
        ...(heartbeat ? { heartbeat: true } : {}),
      }));
      return;
    }
    const line = progressLine(event, role);
    if (!tty) {
      stderr.write(`${line}\n`);
      return;
    }
    const width = Math.max(1, (stderr.columns || 80) - 1);
    stderr.write(`\r${line.slice(0, width)}\x1b[K${final ? '\n' : ''}`);
    partialLine = !final;
  }

  function finish() {
    if (partialLine) stderr.write('\n');
  }

  return { report, finish };
}

export async function readFolderViewerResponse(
  ctx: ViewerOutput, response: Response, expectedDryRun: boolean, role: FolderGrantRole = 'reader',
): Promise<ViewerResult> {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/x-ndjson')) {
    const result: unknown = await response.json().catch(() => null);
    if (!isViewerResult(result, expectedDryRun)) throw invalidResponse();
    return result;
  }

  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const progress = folderProgress(ctx, role);
  let terminal: Exclude<ViewerStreamEvent, { type: 'progress' }> | undefined;
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        if (terminal) throw invalidResponse();
        const event: unknown = JSON.parse(line);
        if (!isViewerEvent(event, expectedDryRun)) throw invalidResponse();
        if (event.type === 'progress') progress.report(event);
        else terminal = event;
      }
      if (done) break;
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw invalidResponse();
  } finally {
    reader.releaseLock();
    progress.finish();
  }
  if (!terminal) throw invalidResponse();
  if (terminal.type === 'error') {
    throw new CliError(terminal.code, terminal.error, {
      exitCode: mapErrorCodeToExitCode(terminal.code, terminal.status), details: terminal.details, hint: terminal.hint,
    });
  }
  return terminal.result;
}
