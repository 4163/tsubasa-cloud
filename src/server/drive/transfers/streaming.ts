import path from 'node:path';
import crypto, { randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { SMALL_UPLOAD_FAST_PATH_BYTES } from '../../../shared/storageLimits.js';
import { db } from '../../db/index.js';
import { files, type FileRecord } from '../../db/schema.js';
import {
  FileExceedsCeilingError,
  MAX_SINGLE_FILE_BYTES,
  recordTransfer,
  recordTransferSync,
  selectPlacementForFile,
  validateTargetPlacement,
} from '../../storage/index.js';
import { buildTsubasaAppProperties } from '../core/appProperties.js';
import { getAccessToken, getDriveClient } from '../core/client.js';
import { buildDriveMediaDownloadUrl, buildDriveUploadFilesUrl } from '../core/endpoint.js';
import {
  ItemNotFoundError,
  normalizeMd5,
  UploadAbortedError,
  UploadConflictError,
  UploadIntegrityError,
  UploadValidationError,
  withDriveRetry,
} from '../core/errors.js';
import { releaseInFlightUploadPath, tryClaimInFlightUploadPath } from '../core/localIndex.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { readBoundedErrorBody } from './downloadErrorBody.js';
import {
  acquireChunkMemoryBudget,
  registerActiveDirectUpload,
} from './uploadBudget.js';
import {
  buildDriveMultipartBody,
  commitUploadedFileToSqlite,
  deleteRemoteDriveFileWithFallback,
  resolveUploadConflictAndPath,
  resolveUploadPoolIdSync,
  selectOrValidateAndReserveUploadAccount,
  validateUploadPath,
  type ResumableSessionInfo,
  type UploadConflictMode,
  type UploadOptions,
} from './uploadCommit.js';

// Accept single byte ranges only; multi-range headers fall back to HTTP 200 per RFC 9110
// so multipart/byteranges bodies are never mis-framed under the file's Content-Type.
const VALID_RANGE_HEADER_RE = /^bytes=(?:\d+-\d*|\d*-\d+)$/i;

interface PreparedUploadTarget {
  fileId: string;
  accountId: string;
  poolId: number;
  virtualPath: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  conflictMode: UploadConflictMode;
  remoteParentFolderId: string;
  accessToken: string;
  uploadToken: string;
  releaseCapacity: () => void;
  metadata: {
    name: string;
    parents: string[];
    appProperties: Record<string, string>;
  };
}

async function prepareUploadTarget(
  options: UploadOptions,
  reserveInFlight = false
): Promise<PreparedUploadTarget> {
  const { sizeBytes, mimeType = 'application/octet-stream', hash, conflictMode = 'reject' } = options;

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new UploadValidationError(`Invalid upload sizeBytes: ${sizeBytes}`);
  }
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    throw new FileExceedsCeilingError(sizeBytes);
  }

  const initialVirtualPath = validateUploadPath(options.virtualPath);
  const poolId = resolveUploadPoolIdSync(options.poolId, options.targetAccountId);
  const resolved = resolveUploadConflictAndPath({
    poolId,
    initialVirtualPath,
    conflictMode,
  });
  if (resolved.skipped) {
    throw new UploadConflictError(
      `A file named "${path.posix.basename(initialVirtualPath)}" already exists at ${initialVirtualPath}`
    );
  }

  const { virtualPath, existingActive } = resolved;
  const uploadToken = randomUUID();
  let releaseCapacity: () => void = () => {};
  let accountId: string;

  if (reserveInFlight) {
    if (!tryClaimInFlightUploadPath(poolId, virtualPath, uploadToken)) {
      throw new UploadConflictError(
        `An upload for "${path.posix.basename(virtualPath)}" is already in progress at ${virtualPath}`
      );
    }
    try {
      const reserved = selectOrValidateAndReserveUploadAccount({
        poolId,
        virtualPath,
        sizeBytes,
        conflictMode,
        targetAccountId: options.targetAccountId,
        existingActiveAccountId: existingActive?.account_id,
      });
      accountId = reserved.accountId;
      releaseCapacity = reserved.releaseCapacity;
    } catch (err) {
      releaseInFlightUploadPath(poolId, virtualPath, uploadToken);
      throw err;
    }
  } else {
    if (options.targetAccountId) {
      await validateTargetPlacement(options.targetAccountId, sizeBytes, Date.now(), poolId);
      accountId = options.targetAccountId;
    } else if (conflictMode === 'replace' && existingActive) {
      try {
        await validateTargetPlacement(existingActive.account_id, sizeBytes, Date.now(), poolId);
        accountId = existingActive.account_id;
      } catch {
        const decision = await selectPlacementForFile(
          { virtualPath, sizeBytes },
          undefined,
          Date.now(),
          undefined,
          poolId
        );
        accountId = decision.accountId;
      }
    } else {
      const decision = await selectPlacementForFile(
        { virtualPath, sizeBytes },
        undefined,
        Date.now(),
        undefined,
        poolId
      );
      accountId = decision.accountId;
    }
  }

  try {
    const rootFolderId = await getAccountRootFolderId(accountId);
    const drive = getDriveClient(accountId);
    const folderDir = path.posix.dirname(virtualPath);
    const remoteParentFolderId = await ensureRemoteFolderHierarchy(drive, rootFolderId, folderDir);

    const accessToken = await getAccessToken(accountId);
    const fileName = path.posix.basename(virtualPath);
    const fileId = randomUUID();

    return {
      fileId,
      accountId,
      poolId,
      virtualPath,
      fileName,
      sizeBytes,
      mimeType,
      conflictMode,
      remoteParentFolderId,
      accessToken,
      uploadToken,
      releaseCapacity,
      metadata: {
        name: fileName,
        parents: [remoteParentFolderId],
        appProperties: buildTsubasaAppProperties({
          virtualId: fileId,
          checksum: hash,
        }),
      },
    };
  } catch (err) {
    releaseCapacity();
    if (reserveInFlight) {
      releaseInFlightUploadPath(poolId, virtualPath, uploadToken);
    }
    throw err;
  }
}

async function createResumableSession(
  target: PreparedUploadTarget,
  signal?: AbortSignal
): Promise<string> {
  const initRes = await fetch(
    buildDriveUploadFilesUrl('resumable', 'id,name,size,md5Checksum,sha256Checksum'),
    {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${target.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': target.mimeType,
        'X-Upload-Content-Length': String(target.sizeBytes),
      },
      body: JSON.stringify(target.metadata),
    }
  );

  if (!initRes.ok) {
    const errorBody = await initRes.text();
    throw new Error(`Google Drive resumable init rejected: ${initRes.status} ${errorBody}`);
  }

  const uploadLocation = initRes.headers.get('Location');
  if (!uploadLocation) {
    throw new Error('Google Drive did not return a resumable upload location URL');
  }

  return uploadLocation;
}

export async function initiateResumableUpload(
  options: UploadOptions
): Promise<ResumableSessionInfo> {
  const target = await prepareUploadTarget(options);
  const uploadLocation = await createResumableSession(target);

  return {
    fileId: target.fileId,
    accountId: target.accountId,
    poolId: target.poolId,
    virtualPath: target.virtualPath,
    sizeBytes: target.sizeBytes,
    mimeType: target.mimeType,
    uploadLocation,
  };
}

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal
): Promise<Buffer> {
  if (!stream) {
    return Buffer.alloc(0);
  }
  if (signal?.aborted) {
    await stream.cancel().catch(() => {});
    throw new UploadAbortedError('Upload request aborted');
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let abortRead: (() => void) | null = null;
  const onAbort = () => {
    abortRead?.();
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) {
        throw new UploadAbortedError('Upload request aborted');
      }
      const { done, value } = signal
        ? await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
            abortRead = () => reject(new UploadAbortedError('Upload request aborted'));
            reader.read().then(
              (result) => {
                abortRead = null;
                resolve(result);
              },
              (err) => {
                abortRead = null;
                reject(err);
              }
            );
          })
        : await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    abortRead = null;
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function executeStreamingUpload(
  options: UploadOptions,
  bodyStream: ReadableStream | null,
  signal?: AbortSignal
): Promise<FileRecord> {
  const ownerInstanceId = options.ownerInstanceId ?? null;
  if (ownerInstanceId && options.isOwnerInstanceActive && !options.isOwnerInstanceActive(ownerInstanceId)) {
    throw new UploadAbortedError('Upload owner instance is no longer active');
  }

  const directHandle = registerActiveDirectUpload(ownerInstanceId, signal);
  const effectiveSignal = directHandle.signal;
  let target: PreparedUploadTarget;
  try {
    target = await prepareUploadTarget(options, true);
  } catch (err) {
    directHandle.unregister();
    throw err;
  }

  let releaseChunkBudget: (() => void) | undefined;

  try {
    if (effectiveSignal.aborted) {
      throw new UploadAbortedError('Upload request aborted');
    }
    if (ownerInstanceId && options.isOwnerInstanceActive && !options.isOwnerInstanceActive(ownerInstanceId)) {
      throw new UploadAbortedError('Upload owner instance is no longer active');
    }
    if (target.sizeBytes > 0 && !bodyStream) {
      throw new UploadValidationError(
        `Upload size mismatch for "${target.virtualPath}": expected ${target.sizeBytes} bytes, received 0`
      );
    }

    let actualBytes = 0;
    const md5Hasher = crypto.createHash('md5');
    const countingStream = bodyStream
      ? bodyStream.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              actualBytes += chunk.byteLength;
              if (actualBytes > MAX_SINGLE_FILE_BYTES) {
                controller.error(new FileExceedsCeilingError(actualBytes));
                return;
              }
              if (actualBytes > target.sizeBytes || (target.sizeBytes === 0 && actualBytes > 0)) {
                controller.error(
                  new UploadValidationError(
                    `Upload stream exceeded declared sizeBytes (${target.sizeBytes})`
                  )
                );
                return;
              }
              md5Hasher.update(chunk);
              controller.enqueue(chunk);
            },
          })
        )
      : null;

    let uploadRes: Response;
    if (target.sizeBytes <= SMALL_UPLOAD_FAST_PATH_BYTES) {
      releaseChunkBudget = await acquireChunkMemoryBudget(target.sizeBytes, effectiveSignal);
      const payloadBuffer = await readStreamToBuffer(countingStream, effectiveSignal);
      if (payloadBuffer.byteLength !== target.sizeBytes) {
        throw new UploadValidationError(
          `Upload size mismatch for "${target.virtualPath}": expected ${target.sizeBytes} bytes, received ${payloadBuffer.byteLength}`
        );
      }
      const { boundary, bodyBuffer } = buildDriveMultipartBody(
        target.metadata,
        target.mimeType,
        payloadBuffer
      );

      uploadRes = await fetch(
        buildDriveUploadFilesUrl('multipart', 'id,name,size,md5Checksum,sha256Checksum'),
        {
          method: 'POST',
          signal: effectiveSignal,
          headers: {
            Authorization: `Bearer ${target.accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
            'Content-Length': String(bodyBuffer.byteLength),
          },
          body: bodyBuffer,
        }
      );
    } else {
      const uploadLocation = await createResumableSession(target, effectiveSignal);
      const requestInit: RequestInit & { duplex?: string } = {
        method: 'PUT',
        signal: effectiveSignal,
        headers: {
          'Content-Length': String(target.sizeBytes),
          'Content-Type': target.mimeType,
        },
        duplex: 'half',
        body: countingStream ?? Buffer.alloc(0),
      };

      try {
        uploadRes = await fetch(uploadLocation, requestInit);
      } catch (err) {
        if (actualBytes > 0) {
          try {
            recordTransferSync(target.accountId, 'upload', actualBytes, Date.now(), target.poolId);
          } catch (logErr) {
            console.warn(`Failed to record aborted resumable upload bytes for ${target.accountId}:`, logErr);
          }
        }
        const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
        if (causeCode === 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH') {
          throw new UploadValidationError(
            `Upload stream byte count (${actualBytes}) does not match declared sizeBytes (${target.sizeBytes})`
          );
        }
        throw err;
      }
    }

    if (uploadRes.status === 308) {
      if (target.sizeBytes > SMALL_UPLOAD_FAST_PATH_BYTES && actualBytes > 0) {
        try {
          recordTransferSync(target.accountId, 'upload', actualBytes, Date.now(), target.poolId);
        } catch (logErr) {
          console.warn(`Failed to record incomplete resumable upload bytes for ${target.accountId}:`, logErr);
        }
      }
      const errText = await uploadRes.text().catch(() => '');
      throw new Error(`Google Drive resumable upload incomplete (308): ${errText}`);
    }

    if (!uploadRes.ok) {
      if (target.sizeBytes > SMALL_UPLOAD_FAST_PATH_BYTES && actualBytes > 0) {
        try {
          recordTransferSync(target.accountId, 'upload', actualBytes, Date.now(), target.poolId);
        } catch (logErr) {
          console.warn(`Failed to record failed resumable upload bytes for ${target.accountId}:`, logErr);
        }
      }
      const errText = await uploadRes.text();
      throw new Error(`Google Drive stream upload failed: ${uploadRes.status} ${errText}`);
    }

    const driveData = (await uploadRes.json()) as {
      id: string;
      name: string;
      size?: string;
      md5Checksum?: string;
      sha256Checksum?: string;
    };

    const finalBytes = bodyStream ? actualBytes : 0;
    if (finalBytes !== target.sizeBytes) {
      if (finalBytes > 0) {
        try {
          recordTransferSync(target.accountId, 'upload', finalBytes, Date.now(), target.poolId);
        } catch {
        }
      }
      if (driveData.id) {
        await deleteRemoteDriveFileWithFallback(target.accountId, target.poolId, target.fileId, driveData.id);
      }
      throw new UploadValidationError(
        `Upload stream byte count (${finalBytes}) does not match declared sizeBytes (${target.sizeBytes})`
      );
    }

    const localMd5 = md5Hasher.digest('hex').toLowerCase();
    const declaredMd5 = normalizeMd5(options.hash);
    const driveMd5 = driveData.md5Checksum?.toLowerCase() ?? null;
    const driveSize = driveData.size !== undefined ? Number(driveData.size) : null;

    if (
      (declaredMd5 && declaredMd5 !== localMd5) ||
      (driveMd5 && driveMd5 !== localMd5) ||
      (driveSize !== null && (!Number.isFinite(driveSize) || driveSize !== target.sizeBytes))
    ) {
      if (finalBytes > 0) {
        try {
          recordTransferSync(target.accountId, 'upload', finalBytes, Date.now(), target.poolId);
        } catch {
        }
      }
      if (driveData.id) {
        await deleteRemoteDriveFileWithFallback(target.accountId, target.poolId, target.fileId, driveData.id);
      }
      throw new UploadIntegrityError(
        `Drive checksum/size mismatch for "${target.virtualPath}": local md5=${localMd5} size=${target.sizeBytes}, remote md5=${driveMd5} size=${driveSize}`
      );
    }

    const resolvedHash = options.hash || driveMd5 || localMd5 || driveData.sha256Checksum || null;

    try {
      return commitUploadedFileToSqlite({
        fileId: target.fileId,
        poolId: target.poolId,
        virtualPath: target.virtualPath,
        fileName: target.fileName,
        sizeBytes: finalBytes,
        mimeType: target.mimeType,
        resolvedHash,
        accountId: target.accountId,
        driveFileId: driveData.id,
        conflictMode: target.conflictMode,
      });
    } catch (commitErr) {
      if (finalBytes > 0) {
        try {
          recordTransferSync(target.accountId, 'upload', finalBytes, Date.now(), target.poolId);
        } catch {
        }
      }
      if (driveData.id) {
        await deleteRemoteDriveFileWithFallback(target.accountId, target.poolId, target.fileId, driveData.id);
      }
      throw commitErr;
    }
  } catch (err) {
    if (effectiveSignal.aborted) {
      throw new UploadAbortedError('Upload request aborted');
    }
    throw err;
  } finally {
    directHandle.unregister();
    releaseChunkBudget?.();
    target.releaseCapacity();
    releaseInFlightUploadPath(target.poolId, target.virtualPath, target.uploadToken);
  }
}

export async function getStreamingDownload(
  fileIdOrPath: string,
  poolId?: number,
  options?: { rangeHeader?: string | null; signal?: AbortSignal }
): Promise<{
  stream: ReadableStream;
  file: FileRecord;
  status: 200 | 206;
  contentLength: number;
  contentRange?: string;
  totalBytes: number;
}> {
  const conditions = [
    or(
      eq(files.id, fileIdOrPath),
      eq(files.virtualPath, fileIdOrPath),
      eq(files.driveFileId, fileIdOrPath)
    ),
    eq(files.isTrashed, false),
  ];
  if (poolId !== undefined) {
    conditions.push(eq(files.poolId, poolId));
  }

  const file = await db.query.files.findFirst({
    where: and(...conditions),
  });

  if (!file) {
    throw new ItemNotFoundError(`Active file not found: ${fileIdOrPath}`);
  }

  const trimmedRange = options?.rangeHeader?.trim();
  const validRangeHeader = trimmedRange && VALID_RANGE_HEADER_RE.test(trimmedRange) ? trimmedRange : null;

  const { driveRes, driveBody } = await withDriveRetry(
    async () => {
      const accessToken = await getAccessToken(file.accountId);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
      };
      if (validRangeHeader) {
        headers.Range = validRangeHeader;
      }

      const res = await fetch(buildDriveMediaDownloadUrl(file.driveFileId), {
        headers,
        signal: options?.signal,
      });

      if (!res.ok || !res.body) {
        let errorBodyText = '';
        let parsedData: unknown;
        if (res.status === 403 || res.status === 429 || res.status >= 500) {
          errorBodyText = await readBoundedErrorBody(res, options?.signal);
          if (errorBodyText) {
            try {
              parsedData = JSON.parse(errorBodyText);
            } catch {
              parsedData = undefined;
            }
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
        const suffix = errorBodyText ? `: ${errorBodyText.slice(0, 300)}` : '';
        const err = new Error(
          `Google Drive download stream failed with status ${res.status}${suffix}`
        ) as Error & {
          status?: number;
          response?: {
            status: number;
            headers: Headers;
            data?: unknown;
          };
        };
        err.status = res.status;
        err.response = {
          status: res.status,
          headers: res.headers,
          data: parsedData,
        };
        throw err;
      }

      return { driveRes: res, driveBody: res.body };
    },
    { signal: options?.signal, label: 'drive.mediaDownload' }
  );

  const status: 200 | 206 = driveRes.status === 206 ? 206 : 200;
  const contentRange = driveRes.headers.get('Content-Range') ?? undefined;
  const rawContentLength = driveRes.headers.get('Content-Length');
  const parsedContentLength = rawContentLength !== null ? Number(rawContentLength) : NaN;
  const contentLength =
    Number.isFinite(parsedContentLength) && parsedContentLength >= 0 ? parsedContentLength : file.sizeBytes;

  let totalBytes = file.sizeBytes;
  if (contentRange) {
    const match = /\/(\d+)$/.exec(contentRange);
    if (match) {
      totalBytes = Number(match[1]);
    }
  }

  const reader = driveBody.getReader();
  let bytesStreamed = 0;
  let recorded = false;
  const flushTransferLog = () => {
    if (recorded || bytesStreamed <= 0) {
      return;
    }
    recorded = true;
    void recordTransfer(file.accountId, 'download', bytesStreamed).catch((err) => {
      console.warn(`Failed to record download transfer for ${file.id}:`, err);
    });
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          flushTransferLog();
          controller.close();
          return;
        }
        bytesStreamed += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        flushTransferLog();
        controller.error(err);
      }
    },
    async cancel(reason) {
      flushTransferLog();
      await reader.cancel(reason).catch(() => {});
    },
  });

  return {
    stream,
    file,
    status,
    contentLength,
    contentRange,
    totalBytes,
  };
}
