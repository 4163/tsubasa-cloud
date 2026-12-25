import { DEFAULT_CHUNK_SIZE_BYTES } from '../../../shared/storageLimits.js';
import { readResponseError } from '../../utils/workspaceHelpers.js';

export type TransportConflictMode = 'reject' | 'replace' | 'keep_both';

export interface SmallUploadXhrParams {
  file: File;
  virtualPath: string;
  poolId: number;
  targetAccountId?: string;
  conflictMode: TransportConflictMode;
  onProgress: (loaded: number, total: number) => void;
  onRegisterXhr: (xhr: XMLHttpRequest | null) => void;
}

export type SmallUploadXhrResult =
  | { outcome: 'complete' }
  | { outcome: 'aborted' }
  | { outcome: 'error'; error: string };

function parseXhrErrorMessage(responseText: string, fallback: string): string {
  try {
    const parsed = JSON.parse(responseText) as { error?: unknown };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error;
    }
  } catch {
  }
  return fallback;
}

export function uploadSmallFileXhr({
  file,
  virtualPath,
  poolId,
  targetAccountId,
  conflictMode,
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
        resolve({
          outcome: 'error',
          error: parseXhrErrorMessage(xhr.responseText, `Upload failed (${xhr.status})`),
        });
      }
    };

    xhr.onerror = () => {
      onRegisterXhr(null);
      resolve({ outcome: 'error', error: 'Network stream error' });
    };

    xhr.onabort = () => {
      onRegisterXhr(null);
      resolve({ outcome: 'aborted' });
    };

    try {
      xhr.open('POST', uploadUrl, true);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.send(file);
    } catch (err) {
      onRegisterXhr(null);
      resolve({
        outcome: 'error',
        error: err instanceof Error ? err.message : 'Failed to start upload',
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
  signal?: AbortSignal;
}): Promise<InitChunkedUploadOutcome> {
  const res = await fetch('/api/transfers/upload', {
    method: 'POST',
    signal: params.signal,
    headers: { 'Content-Type': 'application/json' },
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
    }
  | { outcome: 'reinit_required' }
  | { outcome: 'error'; error: string };

export async function probeChunkedUpload(params: {
  jobId: string;
  sizeBytes: number;
  mtimeMs: number;
  localMd5?: string;
  signal?: AbortSignal;
}): Promise<ProbeChunkedUploadOutcome> {
  const query = new URLSearchParams({
    sizeBytes: String(params.sizeBytes),
    mtimeMs: String(Math.round(params.mtimeMs)),
  });
  if (params.localMd5) {
    query.set('localMd5', params.localMd5);
  }

  const res = await fetch(
    `/api/transfers/${encodeURIComponent(params.jobId)}/probe?${query.toString()}`,
    {
      method: 'GET',
      signal: params.signal,
    }
  );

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
    return { outcome: 'error', error: message };
  }

  const data = (await res.json()) as {
    status: 'running' | 'completed';
    offsetBytes?: number;
    chunkSizeBytes?: number;
    sessionRestarted?: boolean;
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
  };
}

export type UploadChunkXhrOutcome =
  | { outcome: 'chunk_ok'; offsetBytes: number; completed: boolean }
  | { outcome: 'session_expired' }
  | { outcome: 'aborted' }
  | { outcome: 'error'; error: string };

export function uploadChunkXhr(params: {
  jobId: string;
  chunkBlob: Blob;
  start: number;
  end: number;
  total: number;
  mimeType: string;
  localMd5?: string;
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
          };
          const completed = Boolean(parsed.completed || parsed.status === 'completed');
          const offsetBytes =
            typeof parsed.offsetBytes === 'number' && parsed.offsetBytes >= 0
              ? parsed.offsetBytes
              : params.end + 1;
          resolve({ outcome: 'chunk_ok', offsetBytes, completed });
          return;
        } catch {
          resolve({ outcome: 'chunk_ok', offsetBytes: params.end + 1, completed: params.end + 1 >= params.total });
          return;
        }
      }

      let code: string | null = null;
      let errMsg = `Chunk upload failed (${xhr.status})`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: unknown; code?: unknown };
        if (typeof parsed.code === 'string') code = parsed.code;
        if (typeof parsed.error === 'string' && parsed.error.trim()) errMsg = parsed.error;
      } catch {
      }
      if (xhr.status === 410 || code === 'SESSION_EXPIRED') {
        resolve({ outcome: 'session_expired' });
        return;
      }
      resolve({ outcome: 'error', error: errMsg });
    };

    xhr.onerror = () => {
      params.onRegisterXhr(null);
      resolve({ outcome: 'error', error: 'Network stream error' });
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
      xhr.send(params.chunkBlob);
    } catch (err) {
      params.onRegisterXhr(null);
      resolve({
        outcome: 'error',
        error: err instanceof Error ? err.message : 'Failed to send upload chunk',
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

export async function cancelServerUploadJob(jobId: string): Promise<void> {
  try {
    await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    });
  } catch {
  }
}
