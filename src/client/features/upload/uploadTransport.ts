import { TSUBASA_INSTANCE_HEADER } from '../../../shared/lanAccess.js';
import { DEFAULT_CHUNK_SIZE_BYTES } from '../../../shared/storageLimits.js';
import { getActiveInstanceId } from '../../hooks/useTabLock.js';
import {
  classifySmallUploadError,
  classifyUploadChunkError,
} from '../../utils/uploadQueueModel.js';
import { readResponseError } from '../../utils/workspaceHelpers.js';

export type TransportConflictMode = 'reject' | 'replace' | 'keep_both';

function resolveInstanceHeader(override?: string | null): string | null {
  return override !== undefined ? override : getActiveInstanceId();
}

function parseJsonErrorPayload(responseText: string): { error: string | null; code: string | null } {
  try {
    const parsed = JSON.parse(responseText) as { error?: unknown; code?: unknown };
    return {
      error: typeof parsed?.error === 'string' && parsed.error.trim() ? parsed.error : null,
      code: typeof parsed?.code === 'string' && parsed.code.trim() ? parsed.code : null,
    };
  } catch {
    return { error: null, code: null };
  }
}

export interface SmallUploadXhrParams {
  file: File;
  virtualPath: string;
  poolId: number;
  targetAccountId?: string;
  conflictMode: TransportConflictMode;
  instanceId?: string | null;
  onProgress: (loaded: number, total: number) => void;
  onRegisterXhr: (xhr: XMLHttpRequest | null) => void;
}

export type SmallUploadXhrResult =
  | { outcome: 'complete' }
  | { outcome: 'aborted' }
  | { outcome: 'error'; error: string; status?: number; code?: string; retryable: boolean };

export function uploadSmallFileXhr({
  file,
  virtualPath,
  poolId,
  targetAccountId,
  conflictMode,
  instanceId,
  onProgress,
  onRegisterXhr,
}: SmallUploadXhrParams): Promise<SmallUploadXhrResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    onRegisterXhr(xhr);

    const accountParam = targetAccountId
      ? `&accountId=${encodeURIComponent(targetAccountId)}`
      : '';
    const uploadUrl =
      `/api/files/upload?virtualPath=${encodeURIComponent(virtualPath)}` +
      `&sizeBytes=${file.size}` +
      `&mimeType=${encodeURIComponent(file.type || 'application/octet-stream')}` +
      `${accountParam}` +
      `&poolId=${encodeURIComponent(String(poolId))}` +
      `&conflictMode=${encodeURIComponent(conflictMode)}`;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress(e.loaded, e.total);
      }
    };

    xhr.onload = () => {
      onRegisterXhr(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ outcome: 'complete' });
      } else {
        const parsed = parseJsonErrorPayload(xhr.responseText);
        const { retryable } = classifySmallUploadError(xhr.status, parsed.code);
        resolve({
          outcome: 'error',
          error: parsed.error ?? `Upload failed (${xhr.status})`,
          status: xhr.status,
          code: parsed.code ?? undefined,
          retryable,
        });
      }
    };

    xhr.onerror = () => {
      onRegisterXhr(null);
      resolve({ outcome: 'error', error: 'Network stream error', retryable: false });
    };

    xhr.onabort = () => {
      onRegisterXhr(null);
      resolve({ outcome: 'aborted' });
    };

    try {
      xhr.open('POST', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      const activeInstanceId = resolveInstanceHeader(instanceId);
      if (activeInstanceId) {
        xhr.setRequestHeader(TSUBASA_INSTANCE_HEADER, activeInstanceId);
      }
      xhr.send(file);
    } catch (err) {
      onRegisterXhr(null);
      resolve({
        outcome: 'error',
        error: err instanceof Error ? err.message : 'Failed to start upload',
        retryable: false,
      });
    }
  });
}

export type InitChunkedUploadOutcome =
  | { outcome: 'skipped' }
  | {
      outcome: 'ready';
      jobId: string;
      chunkSizeBytes: number;
      offsetBytes: number;
    };

export async function initChunkedUpload(params: {
  file: File;
  virtualPath: string;
  poolId: number;
  targetAccountId?: string;
  conflictMode: TransportConflictMode;
  instanceId?: string | null;
  signal?: AbortSignal;
}): Promise<InitChunkedUploadOutcome> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const activeInstanceId = resolveInstanceHeader(params.instanceId);
  if (activeInstanceId) {
    headers[TSUBASA_INSTANCE_HEADER] = activeInstanceId;
  }
  const res = await fetch('/api/transfers/upload', {
    method: 'POST',
    signal: params.signal,
    headers,
    body: JSON.stringify({
      virtualPath: params.virtualPath,
      sizeBytes: params.file.size,
      mimeType: params.file.type || 'application/octet-stream',
      poolId: params.poolId,
      targetAccountId: params.targetAccountId,
      mtimeMs: Math.round(params.file.lastModified),
      chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES,
      conflictMode: params.conflictMode,
    }),
  });

  if (!res.ok) {
    throw new Error(await readResponseError(res, `Failed to start upload (${res.status})`));
  }

  const data = (await res.json()) as
    | { skipped: true }
    | {
        skipped: false;
        jobId: string;
        chunkSizeBytes?: number;
        offsetBytes?: number;
      };

  if (data.skipped) {
    return { outcome: 'skipped' };
  }

  return {
    outcome: 'ready',
    jobId: data.jobId,
    chunkSizeBytes:
      typeof data.chunkSizeBytes === 'number' && data.chunkSizeBytes > 0
        ? data.chunkSizeBytes
        : DEFAULT_CHUNK_SIZE_BYTES,
    offsetBytes: typeof data.offsetBytes === 'number' && data.offsetBytes >= 0 ? data.offsetBytes : 0,
  };
}

export type ProbeChunkedUploadOutcome =
  | { outcome: 'completed' }
  | {
      outcome: 'ready';
      offsetBytes: number;
      chunkSizeBytes: number;
      sessionRestarted: boolean;
      needsLocalMd5?: boolean;
    }
  | { outcome: 'reinit_required' }
  | { outcome: 'error'; error: string; status?: number; code?: string; retryable: boolean };

export async function probeChunkedUpload(params: {
  jobId: string;
  sizeBytes: number;
  mtimeMs: number;
  localMd5?: string;
  instanceId?: string | null;
  signal?: AbortSignal;
}): Promise<ProbeChunkedUploadOutcome> {
  const query = new URLSearchParams({
    sizeBytes: String(params.sizeBytes),
    mtimeMs: String(Math.round(params.mtimeMs)),
  });
  if (params.localMd5) {
    query.set('localMd5', params.localMd5);
  }

  const headers: Record<string, string> = {};
  const activeInstanceId = resolveInstanceHeader(params.instanceId);
  if (activeInstanceId) {
    headers[TSUBASA_INSTANCE_HEADER] = activeInstanceId;
  }

  let res: Response;
  try {
    res = await fetch(
      `/api/transfers/${encodeURIComponent(params.jobId)}/probe?${query.toString()}`,
      {
        method: 'GET',
        headers,
        signal: params.signal,
      }
    );
  } catch (err) {
    if (params.signal?.aborted) {
      throw err;
    }
    return {
      outcome: 'error',
      error: 'Network error while probing upload',
      retryable: true,
    };
  }

  if (!res.ok) {
    let code: string | null = null;
    let message = `Failed to resume upload (${res.status})`;
    try {
      const parsed = (await res.json()) as { error?: unknown; code?: unknown };
      if (typeof parsed.code === 'string') code = parsed.code;
      if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error;
    } catch {
    }
    if (res.status === 404 || code === 'NOT_FOUND' || code === 'JOB_NOT_ACTIVE' || code === 'UPLOAD_JOB_STATE') {
      return { outcome: 'reinit_required' };
    }
    const { retryable } = classifyUploadChunkError(res.status, code);
    return {
      outcome: 'error',
      error: message,
      status: res.status,
      code: code ?? undefined,
      retryable,
    };
  }

  const data = (await res.json()) as {
    status: 'running' | 'completed';
    offsetBytes?: number;
    chunkSizeBytes?: number;
    sessionRestarted?: boolean;
    needsLocalMd5?: boolean;
  };

  if (data.status === 'completed') {
    return { outcome: 'completed' };
  }

  return {
    outcome: 'ready',
    offsetBytes: typeof data.offsetBytes === 'number' && data.offsetBytes >= 0 ? data.offsetBytes : 0,
    chunkSizeBytes:
      typeof data.chunkSizeBytes === 'number' && data.chunkSizeBytes > 0
        ? data.chunkSizeBytes
        : DEFAULT_CHUNK_SIZE_BYTES,
    sessionRestarted: Boolean(data.sessionRestarted),
    needsLocalMd5: typeof data.needsLocalMd5 === 'boolean' ? data.needsLocalMd5 : undefined,
  };
}

export type UploadChunkXhrOutcome =
  | { outcome: 'chunk_ok'; offsetBytes: number; completed: boolean; needsLocalMd5?: boolean }
  | { outcome: 'session_expired' }
  | { outcome: 'aborted' }
  | {
      outcome: 'error';
      error: string;
      status?: number;
      code?: string;
      retryable: boolean;
      ambiguous: boolean;
    };

export function uploadChunkXhr(params: {
  jobId: string;
  chunkBlob: Blob;
  start: number;
  end: number;
  total: number;
  mimeType: string;
  localMd5?: string;
  instanceId?: string | null;
  onProgress: (chunkLoaded: number) => void;
  onRegisterXhr: (xhr: XMLHttpRequest | null) => void;
}): Promise<UploadChunkXhrOutcome> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    params.onRegisterXhr(xhr);

    const url = `/api/transfers/${encodeURIComponent(params.jobId)}/chunk`;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        params.onProgress(e.loaded);
      }
    };

    xhr.onload = () => {
      params.onRegisterXhr(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed = JSON.parse(xhr.responseText) as {
            status?: string;
            completed?: boolean;
            offsetBytes?: number;
            needsLocalMd5?: boolean;
          };
          const completed = Boolean(parsed.completed || parsed.status === 'completed');
          const offsetBytes =
            typeof parsed.offsetBytes === 'number' && parsed.offsetBytes >= 0
              ? parsed.offsetBytes
              : params.end + 1;
          resolve({
            outcome: 'chunk_ok',
            offsetBytes,
            completed,
            needsLocalMd5: typeof parsed.needsLocalMd5 === 'boolean' ? parsed.needsLocalMd5 : undefined,
          });
          return;
        } catch {
          resolve({ outcome: 'chunk_ok', offsetBytes: params.end + 1, completed: params.end + 1 >= params.total });
          return;
        }
      }

      const parsed = parseJsonErrorPayload(xhr.responseText);
      const errMsg = parsed.error ?? `Chunk upload failed (${xhr.status})`;
      if (xhr.status === 410 || parsed.code === 'SESSION_EXPIRED' || parsed.code === 'UPLOAD_SESSION_EXPIRED') {
        resolve({ outcome: 'session_expired' });
        return;
      }
      const { retryable, ambiguous } = classifyUploadChunkError(xhr.status, parsed.code);
      resolve({
        outcome: 'error',
        error: errMsg,
        status: xhr.status,
        code: parsed.code ?? undefined,
        retryable,
        ambiguous,
      });
    };

    xhr.onerror = () => {
      params.onRegisterXhr(null);
      const { retryable, ambiguous } = classifyUploadChunkError(undefined);
      resolve({ outcome: 'error', error: 'Network stream error', retryable, ambiguous });
    };

    xhr.onabort = () => {
      params.onRegisterXhr(null);
      resolve({ outcome: 'aborted' });
    };

    try {
      xhr.open('PUT', url, true);
      xhr.setRequestHeader('Content-Type', params.mimeType || 'application/octet-stream');
      if (params.total > 0) {
        xhr.setRequestHeader('Content-Range', `bytes ${params.start}-${params.end}/${params.total}`);
      }
      if (params.localMd5) {
        xhr.setRequestHeader('X-Tsubasa-Local-Md5', params.localMd5);
      }
      const activeInstanceId = resolveInstanceHeader(params.instanceId);
      if (activeInstanceId) {
        xhr.setRequestHeader(TSUBASA_INSTANCE_HEADER, activeInstanceId);
      }
      xhr.send(params.chunkBlob);
    } catch (err) {
      params.onRegisterXhr(null);
      resolve({
        outcome: 'error',
        error: err instanceof Error ? err.message : 'Failed to send upload chunk',
        retryable: false,
        ambiguous: false,
      });
    }
  });
}

export type PauseServerUploadOutcome =
  | { outcome: 'paused'; offsetBytes?: number }
  | { outcome: 'completed' }
  | { outcome: 'not_active' }
  | { outcome: 'network_error' };

export async function pauseServerUploadJob(jobId: string): Promise<PauseServerUploadOutcome> {
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/pause`, {
      method: 'POST',
    });
    if (res.ok) {
      const data = (await res.json()) as {
        status?: string;
        offsetBytes?: number;
      };
      if (data.status === 'completed') {
        return { outcome: 'completed' };
      }
      return {
        outcome: 'paused',
        offsetBytes:
          typeof data.offsetBytes === 'number' && data.offsetBytes >= 0
            ? data.offsetBytes
            : undefined,
      };
    }
    if (res.status === 404 || res.status === 409) {
      return { outcome: 'not_active' };
    }
    return { outcome: 'network_error' };
  } catch {
    return { outcome: 'network_error' };
  }
}

export function pauseServerUploadJobKeepalive(jobId: string): void {
  const url = `/api/jobs/${encodeURIComponent(jobId)}/pause`;
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    if (navigator.sendBeacon(url)) {
      return;
    }
  }
  void fetch(url, {
    method: 'POST',
    keepalive: true,
  }).catch(() => {
  });
}

export async function cancelServerUploadJob(jobId: string): Promise<void> {
  try {
    await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
  } catch {
  }
}
