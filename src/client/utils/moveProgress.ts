import type { AccountMoveJob, AccountMoveProgressEvent } from '../types.js';

export type { AccountMoveProgressEvent };

export function parseMoveProgressLine(rawLine: string): AccountMoveProgressEvent | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed as AccountMoveProgressEvent;
  } catch {
    return null;
  }
}

export async function readNdjsonEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: AccountMoveProgressEvent) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const event = parseMoveProgressLine(line);
        if (event) onEvent(event);
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    const trailing = parseMoveProgressLine(buffer);
    if (trailing) onEvent(trailing);
  } finally {
    reader.releaseLock();
  }
}

export function applyMoveProgressEvent(
  job: AccountMoveJob,
  event: AccountMoveProgressEvent
): AccountMoveJob {
  switch (event.type) {
    case 'start':
      return {
        ...job,
        totalFiles: event.totalFiles,
        totalBytes: event.totalBytes,
      };
    case 'file_start': {
      let changed = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId || item.status === 'moving') return item;
        changed = true;
        return { ...item, status: 'moving' as const, error: undefined };
      });
      return {
        ...job,
        items: changed ? items : job.items,
        activePath: event.virtualPath,
      };
    }
    case 'file_done': {
      let newlyCompleted = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId) return item;
        if (item.status !== 'done') newlyCompleted = true;
        return { ...item, status: 'done' as const, error: undefined };
      });
      return {
        ...job,
        items,
        completedFiles: newlyCompleted ? job.completedFiles + 1 : job.completedFiles,
        movedBytes: newlyCompleted ? job.movedBytes + event.bytesMoved : job.movedBytes,
      };
    }
    case 'file_error': {
      let newlyFailed = false;
      const items = job.items.map((item) => {
        if (item.fileId !== event.fileId) return item;
        if (item.status !== 'failed') newlyFailed = true;
        return { ...item, status: 'failed' as const, error: event.error };
      });
      return {
        ...job,
        items,
        failedFiles: newlyFailed ? job.failedFiles + 1 : job.failedFiles,
      };
    }
    case 'complete': {
      const nextStatus: AccountMoveJob['status'] =
        event.failedCount === 0
          ? 'done'
          : event.movedCount > 0
            ? 'partial'
            : 'error';
      return {
        ...job,
        status: nextStatus,
        completedFiles: event.movedCount,
        failedFiles: event.failedCount,
        movedBytes: event.movedBytes,
        activePath: null,
      };
    }
  }
}
