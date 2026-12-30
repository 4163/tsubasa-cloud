import crypto from 'node:crypto';
import { CHUNK_ALIGNMENT_BYTES, DEFAULT_CHUNK_SIZE_BYTES } from '../../../shared/storageLimits.js';
import { recordTransferSync } from '../../storage/index.js';
import { getAccessToken } from '../core/client.js';
import { buildDriveMediaDownloadUrl, buildDriveUploadFilesUrl, scaleDriveDelayMs } from '../core/endpoint.js';
import {
  classifyImportDriveError,
  ImportDriveError,
  isAuthInvalidError,
  isRetryableDriveError,
  UploadValidationError,
} from '../core/errors.js';
import type { AcquiredSourceDriveClient } from '../core/sourceAuth.js';

const MAX_STREAM_CHUNK_RETRIES = 4;
const MAX_SOURCE_DOWNLOAD_RETRIES = 4;
const DRIVE_308_RANGE_RE = /bytes=\d+-(\d+)/i;

interface HttpDriveError extends Error {
  status: number;
  response: {
    status: number;
    headers: Headers;
    data?: unknown;
  };
}

function buildHttpDriveError(message: string, res: Response, rawBody: string): HttpDriveError {
  let parsedData: unknown;
  try {
    parsedData = rawBody ? JSON.parse(rawBody) : undefined;
  } catch {
    parsedData = undefined;
  }
  const err = new Error(message) as HttpDriveError;
  err.status = res.status;
  err.response = {
    status: res.status,
    headers: res.headers,
    data: parsedData,
  };
  return err;
}

function parseRetryAfterHeaderMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const targetMs = Date.parse(raw);
  return Number.isFinite(targetMs) ? Math.max(0, targetMs - Date.now()) : undefined;
}

function parseDrive308Offset(rangeHeader: string | null): number {
  if (!rangeHeader) {
    return 0;
  }
  const match = DRIVE_308_RANGE_RE.exec(rangeHeader);
  if (!match) {
    return 0;
  }
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : 0;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeBackoffMs(attempt: number, headers?: Headers): number {
  const retryAfter = headers ? parseRetryAfterHeaderMs(headers) : undefined;
  const rawDelay =
    retryAfter !== undefined
      ? Math.min(retryAfter, 60_000)
      : Math.round(500 * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5));
  return scaleDriveDelayMs(rawDelay);
}

interface CompletedDriveFileResponse {
  id: string;
  size?: string;
  md5Checksum?: string;
}

function parseCompletedResponse(
  driveData: CompletedDriveFileResponse,
  streamedMd5: string,
  streamedBytes: number
): { id: string; size: number | null; md5Checksum: string | null; streamedMd5: string; streamedBytes: number } {
  const parsedSize = driveData.size !== undefined ? Number(driveData.size) : null;
  return {
    id: driveData.id,
    size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
    md5Checksum: driveData.md5Checksum ? driveData.md5Checksum.toLowerCase() : null,
    streamedMd5,
    streamedBytes,
  };
}

function throwClassifiedSourceError(err: HttpDriveError): never {
  const code = classifyImportDriveError(err, 'source');
  if (
    code === 'SOURCE_AUTH_REQUIRED' ||
    code === 'SOURCE_QUOTA_EXCEEDED' ||
    code === 'DRIVE_RATE_LIMITED'
  ) {
    throw new ImportDriveError(code, err.message, {
      httpStatus: code === 'SOURCE_AUTH_REQUIRED' ? 401 : undefined,
      retryAfterMs: parseRetryAfterHeaderMs(err.response.headers),
    });
  }
  throw err;
}

async function openSourceDownloadStream(params: {
  sourceAuth: AcquiredSourceDriveClient;
  sourceDriveFileId: string;
  startOffset: number;
  totalBytes: number;
  signal?: AbortSignal;
}): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const { sourceAuth, sourceDriveFileId, startOffset, totalBytes, signal } = params;

  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let sourceAccessToken: string | null | undefined;
    try {
      const sourceTokenRes = await sourceAuth.client.getAccessToken();
      sourceAccessToken = sourceTokenRes.token;
    } catch (tokenErr) {
      if (signal?.aborted) {
        throw tokenErr;
      }
      if (isAuthInvalidError(tokenErr) || !isRetryableDriveError(tokenErr)) {
        throw new ImportDriveError(
          'SOURCE_AUTH_REQUIRED',
          `Source Drive authentication failed: ${tokenErr instanceof Error ? tokenErr.message : String(tokenErr)}`,
          { httpStatus: 401 }
        );
      }
      if (attempt < MAX_SOURCE_DOWNLOAD_RETRIES) {
        await sleepAbortable(computeBackoffMs(attempt), signal);
        continue;
      }
      throw tokenErr;
    }
    if (!sourceAccessToken) {
      throw new ImportDriveError(
        'SOURCE_AUTH_REQUIRED',
        'Failed to obtain source Drive access token for streaming import',
        { httpStatus: 401 }
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${sourceAccessToken}`,
    };
    if (startOffset > 0) {
      headers.Range = `bytes=${startOffset}-${totalBytes - 1}`;
    }

    let sourceRes: Response;
    try {
      sourceRes = await fetch(
        buildDriveMediaDownloadUrl(sourceDriveFileId, { supportsAllDrives: true }),
        {
          method: 'GET',
          headers,
          signal,
        }
      );
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (attempt < MAX_SOURCE_DOWNLOAD_RETRIES) {
        await sleepAbortable(computeBackoffMs(attempt), signal);
        continue;
      }
      throw err;
    }

    if (sourceRes.ok && sourceRes.body) {
      if (startOffset > 0 && sourceRes.status !== 206) {
        await sourceRes.body.cancel().catch(() => {});
        throw new Error(
          `Source Drive did not honor Range resume at offset ${startOffset} (status ${sourceRes.status})`
        );
      }
      return sourceRes.body.getReader();
    }

    const errText = await sourceRes.text().catch(() => '');
    const httpErr = buildHttpDriveError(
      `Source Drive download failed (${sourceRes.status}) for ${sourceDriveFileId}: ${errText}`,
      sourceRes,
      errText
    );
    if (isRetryableDriveError(httpErr) && attempt < MAX_SOURCE_DOWNLOAD_RETRIES && !signal?.aborted) {
      await sleepAbortable(computeBackoffMs(attempt, sourceRes.headers), signal);
      continue;
    }
    throwClassifiedSourceError(httpErr);
  }
}

async function probeTargetUploadOffset(params: {
  uploadLocation: string;
  targetAccountId: string;
  signal?: AbortSignal;
}): Promise<
  | { kind: 'completed'; data: CompletedDriveFileResponse }
  | { kind: 'offset'; offsetBytes: number }
> {
  const targetAccessToken = await getAccessToken(params.targetAccountId);
  const probeRes = await fetch(params.uploadLocation, {
    method: 'PUT',
    signal: params.signal,
    headers: {
      Authorization: `Bearer ${targetAccessToken}`,
      'Content-Length': '0',
      'Content-Range': 'bytes */*',
    },
  });

  if (probeRes.status === 200 || probeRes.status === 201) {
    const data = (await probeRes.json()) as CompletedDriveFileResponse;
    return { kind: 'completed', data };
  }
  if (probeRes.status === 308) {
    return { kind: 'offset', offsetBytes: parseDrive308Offset(probeRes.headers.get('Range')) };
  }

  const errText = await probeRes.text().catch(() => '');
  throw buildHttpDriveError(
    `Target Drive streaming upload probe failed (${probeRes.status}): ${errText}`,
    probeRes,
    errText
  );
}

async function openTargetResumableSession(params: {
  targetAccountId: string;
  targetRemoteFolderId: string;
  destFileName: string;
  mimeType: string;
  sizeBytes: number;
  appProperties: Record<string, string>;
  signal?: AbortSignal;
}): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    params.signal?.throwIfAborted();
    const targetAccessToken = await getAccessToken(params.targetAccountId);

    let initRes: Response;
    try {
      initRes = await fetch(
        buildDriveUploadFilesUrl('resumable', 'id,name,size,md5Checksum'),
        {
          method: 'POST',
          signal: params.signal,
          headers: {
            Authorization: `Bearer ${targetAccessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': params.mimeType,
            'X-Upload-Content-Length': String(params.sizeBytes),
          },
          body: JSON.stringify({
            name: params.destFileName,
            parents: [params.targetRemoteFolderId],
            appProperties: params.appProperties,
          }),
        }
      );
    } catch (err) {
      if (params.signal?.aborted) {
        throw err;
      }
      if (attempt < MAX_STREAM_CHUNK_RETRIES) {
        await sleepAbortable(computeBackoffMs(attempt), params.signal);
        continue;
      }
      throw err;
    }

    if (initRes.ok) {
      const uploadLocation = initRes.headers.get('Location');
      if (!uploadLocation) {
        throw new Error('Target Drive did not return resumable upload Location header');
      }
      return uploadLocation;
    }

    const errText = await initRes.text().catch(() => '');
    const httpErr = buildHttpDriveError(
      `Target Drive resumable init failed (${initRes.status}): ${errText}`,
      initRes,
      errText
    );
    if (isRetryableDriveError(httpErr) && attempt < MAX_STREAM_CHUNK_RETRIES && !params.signal?.aborted) {
      await sleepAbortable(computeBackoffMs(attempt, initRes.headers), params.signal);
      continue;
    }
    throw httpErr;
  }
}

export async function streamExternalFileToTarget(params: {
  sourceAuth: AcquiredSourceDriveClient;
  sourceDriveFileId: string;
  targetAccountId: string;
  poolId: number;
  targetRemoteFolderId: string;
  destFileName: string;
  mimeType: string;
  sizeBytes: number;
  appProperties: Record<string, string>;
  chunkSizeBytes?: number;
  signal?: AbortSignal;
}): Promise<{ id: string; size: number | null; md5Checksum: string | null; streamedMd5: string; streamedBytes: number }> {
  const { signal, sizeBytes } = params;
  signal?.throwIfAborted();

  const chunkSizeBytes = params.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
  if (
    !Number.isSafeInteger(chunkSizeBytes) ||
    chunkSizeBytes <= 0 ||
    chunkSizeBytes % CHUNK_ALIGNMENT_BYTES !== 0
  ) {
    throw new UploadValidationError(
      `Stream chunkSizeBytes must be a positive multiple of ${CHUNK_ALIGNMENT_BYTES} bytes`
    );
  }

  const uploadLocation = await openTargetResumableSession({
    targetAccountId: params.targetAccountId,
    targetRemoteFolderId: params.targetRemoteFolderId,
    destFileName: params.destFileName,
    mimeType: params.mimeType,
    sizeBytes,
    appProperties: params.appProperties,
    signal,
  });

  const md5Hasher = crypto.createHash('md5');

  if (sizeBytes === 0) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const targetAccessToken = await getAccessToken(params.targetAccountId);
      let emptyRes: Response;
      try {
        emptyRes = await fetch(uploadLocation, {
          method: 'PUT',
          signal,
          headers: {
            Authorization: `Bearer ${targetAccessToken}`,
            'Content-Length': '0',
            'Content-Type': params.mimeType,
          },
          body: Buffer.alloc(0),
        });
      } catch (err) {
        if (signal?.aborted || attempt >= MAX_STREAM_CHUNK_RETRIES) {
          throw err;
        }
        await sleepAbortable(computeBackoffMs(attempt), signal);
        continue;
      }

      if (emptyRes.ok) {
        const driveData = (await emptyRes.json()) as CompletedDriveFileResponse;
        return parseCompletedResponse(driveData, md5Hasher.digest('hex').toLowerCase(), 0);
      }

      const errText = await emptyRes.text().catch(() => '');
      const httpErr = buildHttpDriveError(
        `Target Drive 0-byte upload failed (${emptyRes.status}): ${errText}`,
        emptyRes,
        errText
      );
      if (isRetryableDriveError(httpErr) && attempt < MAX_STREAM_CHUNK_RETRIES && !signal?.aborted) {
        await sleepAbortable(computeBackoffMs(attempt, emptyRes.headers), signal);
        continue;
      }
      throw httpErr;
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let leftover: Buffer = Buffer.alloc(0);
  let sourceStreamOffset = 0;
  let hashedUpTo = 0;
  let uploadedOffset = 0;
  let completed = false;

  const closeReader = async () => {
    const active = reader;
    reader = null;
    if (active) {
      await active.cancel().catch(() => {});
    }
  };

  const readNextChunkFromSource = async (expectedStart: number, targetLen: number): Promise<Buffer> => {
    if (sourceStreamOffset !== expectedStart) {
      await closeReader();
      leftover = Buffer.alloc(0);
      sourceStreamOffset = expectedStart;
    }

    const pieces: Buffer[] = [];
    let collected = 0;

    if (leftover.byteLength > 0) {
      const take = Math.min(leftover.byteLength, targetLen);
      pieces.push(leftover.subarray(0, take));
      leftover = leftover.subarray(take);
      collected += take;
      sourceStreamOffset += take;
    }

    let sourceRetries = 0;
    while (collected < targetLen) {
      signal?.throwIfAborted();
      if (!reader) {
        reader = await openSourceDownloadStream({
          sourceAuth: params.sourceAuth,
          sourceDriveFileId: params.sourceDriveFileId,
          startOffset: sourceStreamOffset,
          totalBytes: sizeBytes,
          signal,
        });
      }

      let result: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;
      try {
        result = await reader.read();
      } catch (err) {
        await closeReader();
        if (signal?.aborted) {
          throw err;
        }
        if (sourceRetries < MAX_SOURCE_DOWNLOAD_RETRIES) {
          sourceRetries += 1;
          await sleepAbortable(computeBackoffMs(sourceRetries - 1), signal);
          continue;
        }
        throw err;
      }

      if (result.done) {
        await closeReader();
        throw new UploadValidationError(
          `Source Drive stream ended early at ${sourceStreamOffset} of ${sizeBytes} bytes`
        );
      }

      const buf = Buffer.from(result.value.buffer, result.value.byteOffset, result.value.byteLength);
      if (sourceStreamOffset + buf.byteLength > sizeBytes) {
        await closeReader();
        throw new UploadValidationError(
          `Source Drive stream exceeded expected size (${sourceStreamOffset + buf.byteLength} > ${sizeBytes} bytes)`
        );
      }

      const needed = targetLen - collected;
      if (buf.byteLength <= needed) {
        pieces.push(buf);
        collected += buf.byteLength;
        sourceStreamOffset += buf.byteLength;
      } else {
        pieces.push(buf.subarray(0, needed));
        leftover = buf.subarray(needed);
        collected += needed;
        sourceStreamOffset += needed;
      }
    }

    if (sourceStreamOffset === sizeBytes && reader) {
      const trailing = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (!trailing.done && trailing.value && trailing.value.byteLength > 0) {
        await closeReader();
        throw new UploadValidationError(
          `Source Drive stream exceeded expected size (${sizeBytes + trailing.value.byteLength} > ${sizeBytes} bytes)`
        );
      }
      await closeReader();
    }

    const chunk = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, collected);
    const chunkEnd = expectedStart + chunk.byteLength;
    if (chunkEnd > hashedUpTo) {
      const hashStart = Math.max(0, hashedUpTo - expectedStart);
      md5Hasher.update(chunk.subarray(hashStart));
      hashedUpTo = chunkEnd;
    }
    return chunk;
  };

  try {
    while (uploadedOffset < sizeBytes) {
      signal?.throwIfAborted();
      const chunkStart = uploadedOffset;
      const desiredLen = Math.min(chunkSizeBytes, sizeBytes - chunkStart);
      const chunkBuffer = await readNextChunkFromSource(chunkStart, desiredLen);
      const chunkEndOffset = chunkStart + chunkBuffer.byteLength;

      let sendStart = chunkStart;
      let retryAttempt = 0;

      while (sendStart < chunkEndOffset) {
        signal?.throwIfAborted();
        const slice = chunkBuffer.subarray(sendStart - chunkStart);
        const payload = new Uint8Array(slice.byteLength);
        payload.set(slice);
        const sendEnd = sendStart + payload.byteLength - 1;
        const targetAccessToken = await getAccessToken(params.targetAccountId);

        let uploadRes: Response | null = null;
        let lastUploadErr: unknown = null;
        try {
          uploadRes = await fetch(uploadLocation, {
            method: 'PUT',
            signal,
            headers: {
              Authorization: `Bearer ${targetAccessToken}`,
              'Content-Type': params.mimeType,
              'Content-Length': String(payload.byteLength),
              'Content-Range': `bytes ${sendStart}-${sendEnd}/${sizeBytes}`,
            },
            body: payload,
          });
        } catch (err) {
          if (signal?.aborted) {
            throw err;
          }
          lastUploadErr = err;
        }

        if (uploadRes) {
          if (uploadRes.status === 200 || uploadRes.status === 201) {
            const driveData = (await uploadRes.json()) as CompletedDriveFileResponse;
            uploadedOffset = sizeBytes;
            completed = true;
            return parseCompletedResponse(driveData, md5Hasher.digest('hex').toLowerCase(), sizeBytes);
          }

          if (uploadRes.status === 308) {
            const confirmed = Math.min(sizeBytes, parseDrive308Offset(uploadRes.headers.get('Range')));
            uploadedOffset = confirmed;
            if (confirmed >= chunkEndOffset) {
              sendStart = confirmed;
              break;
            }
            if (confirmed > sendStart) {
              sendStart = confirmed;
              retryAttempt = 0;
              continue;
            }
            if (confirmed < chunkStart) {
              sendStart = chunkEndOffset;
              break;
            }
            if (retryAttempt >= MAX_STREAM_CHUNK_RETRIES) {
              throw new Error(
                `Target Drive streaming upload stalled at offset ${confirmed} of ${sizeBytes}`
              );
            }
            await sleepAbortable(computeBackoffMs(retryAttempt), signal);
            retryAttempt += 1;
            continue;
          }

          const errText = await uploadRes.text().catch(() => '');
          const httpErr = buildHttpDriveError(
            `Target Drive streaming upload failed (${uploadRes.status}): ${errText}`,
            uploadRes,
            errText
          );
          lastUploadErr = httpErr;

          if (!isRetryableDriveError(httpErr) || retryAttempt >= MAX_STREAM_CHUNK_RETRIES || signal?.aborted) {
            throw httpErr;
          }

          await sleepAbortable(computeBackoffMs(retryAttempt, uploadRes.headers), signal);
        } else {
          if (retryAttempt >= MAX_STREAM_CHUNK_RETRIES || signal?.aborted) {
            const cause =
              lastUploadErr instanceof Error
                ? (lastUploadErr as Error & { cause?: unknown }).cause
                : undefined;
            if (cause instanceof Error) {
              throw cause;
            }
            throw lastUploadErr;
          }
          await sleepAbortable(computeBackoffMs(retryAttempt), signal);
        }

        retryAttempt += 1;
        let probe:
          | { kind: 'completed'; data: CompletedDriveFileResponse }
          | { kind: 'offset'; offsetBytes: number }
          | null = null;
        while (probe === null) {
          try {
            probe = await probeTargetUploadOffset({
              uploadLocation,
              targetAccountId: params.targetAccountId,
              signal,
            });
          } catch (probeErr) {
            if (signal?.aborted) {
              throw probeErr;
            }
            if (!isRetryableDriveError(probeErr)) {
              throw probeErr;
            }
            if (retryAttempt >= MAX_STREAM_CHUNK_RETRIES) {
              throw lastUploadErr ?? probeErr;
            }
            await sleepAbortable(computeBackoffMs(retryAttempt), signal);
            retryAttempt += 1;
          }
        }
        if (probe.kind === 'completed') {
          uploadedOffset = sizeBytes;
          completed = true;
          return parseCompletedResponse(probe.data, md5Hasher.digest('hex').toLowerCase(), sizeBytes);
        }
        uploadedOffset = Math.min(sizeBytes, probe.offsetBytes);
        if (uploadedOffset >= chunkEndOffset) {
          sendStart = uploadedOffset;
          break;
        }
        if (uploadedOffset < chunkStart) {
          sendStart = chunkEndOffset;
          break;
        }
        sendStart = uploadedOffset;
      }
    }

    throw new Error(`Target Drive streaming upload ended without completion response at ${uploadedOffset}/${sizeBytes}`);
  } catch (err) {
    if (!completed && uploadedOffset > 0) {
      recordTransferSync(params.targetAccountId, 'upload', uploadedOffset, Date.now(), params.poolId);
    }
    throw err;
  } finally {
    await closeReader();
  }
}
