import crypto from 'node:crypto';
import { recordTransferSync } from '../../storage/index.js';
import { getAccessToken } from '../core/client.js';
import { buildDriveMediaDownloadUrl, buildDriveUploadFilesUrl } from '../core/endpoint.js';
import { UploadValidationError } from '../core/errors.js';
import type { AcquiredSourceDriveClient } from '../core/sourceAuth.js';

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
}): Promise<{ id: string; size: number | null; md5Checksum: string | null; streamedMd5: string; streamedBytes: number }> {
  const sourceTokenRes = await params.sourceAuth.client.getAccessToken();
  const sourceAccessToken = sourceTokenRes.token;
  if (!sourceAccessToken) {
    throw new Error('Failed to obtain source Drive access token for streaming import');
  }

  const targetAccessToken = await getAccessToken(params.targetAccountId);

  const initRes = await fetch(
    buildDriveUploadFilesUrl('resumable', 'id,name,size,md5Checksum'),
    {
      method: 'POST',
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

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(`Target Drive resumable init failed (${initRes.status}): ${errText}`);
  }
  const uploadLocation = initRes.headers.get('Location');
  if (!uploadLocation) {
    throw new Error('Target Drive did not return resumable upload Location header');
  }

  const md5Hasher = crypto.createHash('md5');
  let streamedBytes = 0;

  if (params.sizeBytes === 0) {
    const emptyRes = await fetch(uploadLocation, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${targetAccessToken}`,
        'Content-Length': '0',
        'Content-Type': params.mimeType,
      },
      body: Buffer.alloc(0),
    });
    if (!emptyRes.ok) {
      const errText = await emptyRes.text().catch(() => '');
      throw new Error(`Target Drive 0-byte upload failed (${emptyRes.status}): ${errText}`);
    }
    const driveData = (await emptyRes.json()) as { id: string; size?: string; md5Checksum?: string };
    return {
      id: driveData.id,
      size: driveData.size !== undefined ? Number(driveData.size) : 0,
      md5Checksum: driveData.md5Checksum ? driveData.md5Checksum.toLowerCase() : null,
      streamedMd5: md5Hasher.digest('hex').toLowerCase(),
      streamedBytes: 0,
    };
  }

  const sourceAbortController = new AbortController();
  const sourceRes = await fetch(
    buildDriveMediaDownloadUrl(params.sourceDriveFileId, { supportsAllDrives: true }),
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sourceAccessToken}`,
      },
      signal: sourceAbortController.signal,
    }
  );

  if (!sourceRes.ok || !sourceRes.body) {
    sourceAbortController.abort();
    if (sourceRes.body && !sourceRes.body.locked) {
      await sourceRes.body.cancel().catch(() => {});
    }
    throw new Error(`Source Drive download failed (${sourceRes.status}) for ${params.sourceDriveFileId}`);
  }

  const hashedStream = sourceRes.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        streamedBytes += chunk.byteLength;
        if (streamedBytes > params.sizeBytes) {
          sourceAbortController.abort();
          controller.error(
            new UploadValidationError(
              `Source Drive stream exceeded expected size (${streamedBytes} > ${params.sizeBytes} bytes)`
            )
          );
          return;
        }
        md5Hasher.update(chunk);
        controller.enqueue(chunk);
      },
    })
  );

  const abortSourceStream = async () => {
    sourceAbortController.abort();
    if (!hashedStream.locked) {
      await hashedStream.cancel().catch(() => {});
    }
  };

  const uploadInit: RequestInit & { duplex?: string } = {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${targetAccessToken}`,
      'Content-Length': String(params.sizeBytes),
      'Content-Type': params.mimeType,
    },
    duplex: 'half',
    body: hashedStream,
  };

  let uploadRes: Response;
  try {
    uploadRes = await fetch(uploadLocation, uploadInit);
  } catch (err) {
    await abortSourceStream();
    if (streamedBytes > 0) {
      recordTransferSync(params.targetAccountId, 'upload', streamedBytes, Date.now(), params.poolId);
    }
    const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
    if (cause instanceof Error) {
      throw cause;
    }
    throw err;
  }

  if (!uploadRes.ok) {
    await abortSourceStream();
    if (streamedBytes > 0) {
      recordTransferSync(params.targetAccountId, 'upload', streamedBytes, Date.now(), params.poolId);
    }
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Target Drive streaming upload failed (${uploadRes.status}): ${errText}`);
  }

  const driveData = (await uploadRes.json()) as { id: string; size?: string; md5Checksum?: string };
  return {
    id: driveData.id,
    size: driveData.size !== undefined ? Number(driveData.size) : null,
    md5Checksum: driveData.md5Checksum ? driveData.md5Checksum.toLowerCase() : null,
    streamedMd5: md5Hasher.digest('hex').toLowerCase(),
    streamedBytes,
  };
}
