import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { eq, and, isNull } from 'drizzle-orm';
import { MAX_SINGLE_FILE_BYTES, SMALL_UPLOAD_FAST_PATH_BYTES } from '../../shared/storageLimits.js';
import { db } from '../db/index.js';
import { files, folders } from '../db/schema.js';
import {
  executeStreamingUpload,
  type UploadConflictMode,
  getStreamingDownload,
  ItemNotFoundError,
  formatFolderId,
  isSharePoolId,
  executeVerifiedSmallUpload,
  AccountAuthUnavailableError,
} from '../drive/index.js';
import {
  findActiveFileDownloadCandidate,
  findCatalogItems,
  findDuplicateFiles,
  getFileMetaById,
  statCatalogPath,
} from '../storage/catalogQuery.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { getUploadInstanceId, isUploadInstanceActive } from './instance.js';
import {
  INVALID_POOL_ID_ERROR,
  parsePoolIdWithDefault,
  parseOptionalPoolId,
  sharePoolReadOnlyError,
  UPLOAD_CONFLICT_MODES,
  parseConflictMode,
  checkPoolEtag,
  mapTransferError,
  buildContentDisposition,
  projectedFileColumns,
  projectedFolderColumns,
} from './shared.js';

function getTargetFolderId(poolId: number, normPath: string): string | null {
  return normPath === '/' ? null : formatFolderId(poolId, normPath);
}

const router = new Hono()
  .get(
    '/api/files',
    validator('query', (value): { path?: string; poolId?: string; mode?: 'dir' | 'tree' } => {
      const folderPath = typeof value.path === 'string' ? value.path : undefined;
      const poolId = typeof value.poolId === 'string' ? value.poolId : undefined;
      const mode = value.mode === 'dir' ? 'dir' : value.mode === 'tree' ? 'tree' : undefined;
      return { path: folderPath, poolId, mode };
    }),
    async (c) => {
      const { path: folderPath = '/', poolId: rawPoolId, mode = 'tree' } = c.req.valid('query');
      const poolId = parsePoolIdWithDefault(rawPoolId, 1);
      if (poolId === null) {
        return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
      }

      const normPath = normalizeVirtualPath(folderPath);
      if (checkPoolEtag(c, `files-${poolId}-${mode}-${normPath}`, poolId)) {
        return c.body(null, 304);
      }

      if (mode === 'dir') {
        const targetFolderId = getTargetFolderId(poolId, normPath);
        const fileRecords = await db
          .select(projectedFileColumns)
          .from(files)
          .where(
            and(
              eq(files.poolId, poolId),
              eq(files.isTrashed, false),
              targetFolderId === null ? isNull(files.folderId) : eq(files.folderId, targetFolderId)
            )
          );
        const folderRecords = await db
          .select(projectedFolderColumns)
          .from(folders)
          .where(
            and(
              eq(folders.poolId, poolId),
              targetFolderId === null
                ? isNull(folders.parentFolderId)
                : eq(folders.parentFolderId, targetFolderId)
            )
          );

        return c.json(
          {
            currentPath: normPath,
            folders: folderRecords,
            files: fileRecords,
          },
          200
        );
      }

      const fileRecords = await db
        .select(projectedFileColumns)
        .from(files)
        .where(and(eq(files.poolId, poolId), eq(files.isTrashed, false)));
      const folderRecords = await db
        .select(projectedFolderColumns)
        .from(folders)
        .where(eq(folders.poolId, poolId));

      return c.json(
        {
          currentPath: normPath,
          folders: folderRecords,
          files: fileRecords,
        },
        200
      );
    }
  )
  .post('/api/files/upload', async (c) => {
    const virtualPath = c.req.query('virtualPath') || c.req.header('x-virtual-path');
    const sizeHeader = c.req.query('sizeBytes') || c.req.header('x-file-size') || c.req.header('content-length');
    const mimeType = c.req.query('mimeType') || c.req.header('content-type') || 'application/octet-stream';
    const hash = c.req.query('hash') || c.req.header('x-file-hash');
    const targetAccountId = c.req.query('accountId') || c.req.header('x-account-id');
    const rawConflictMode = c.req.query('conflictMode') || c.req.header('x-conflict-mode');
    const poolIdHeader = c.req.query('poolId') || c.req.header('x-pool-id');
    const poolId = parsePoolIdWithDefault(poolIdHeader, 1);
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }

    const parsedMode = parseConflictMode(
      rawConflictMode || undefined,
      UPLOAD_CONFLICT_MODES,
      'Invalid conflictMode: must be reject, replace, or keep_both'
    );
    if (!parsedMode.ok) {
      return c.json({ error: parsedMode.error }, 400);
    }
    const conflictMode: UploadConflictMode = parsedMode.value ?? 'reject';

    if (isSharePoolId(poolId)) {
      return c.json(sharePoolReadOnlyError('Uploading directly to Share Pool is disabled'), 403);
    }

    if (!virtualPath || !sizeHeader) {
      return c.json({ error: 'virtualPath and sizeBytes (or Content-Length) required' }, 400);
    }

    if (normalizeVirtualPath(virtualPath) === '/') {
      return c.json({ error: 'Invalid virtualPath: cannot upload to root directory' }, 400);
    }

    const sizeBytes = Number(sizeHeader);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return c.json({ error: 'sizeBytes must be a valid non-negative integer' }, 400);
    }

    if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
      return c.json(
        {
          error: `File size ${sizeBytes} exceeds maximum single-file ceiling of ${MAX_SINGLE_FILE_BYTES} bytes`,
          code: 'EXCEEDS_CEILING',
        },
        400
      );
    }

    if (sizeBytes > 0 && !c.req.raw.body) {
      return c.json({ error: 'Request body stream is missing' }, 400);
    }

    try {
      const ownerInstanceId = getUploadInstanceId(c);
      const uploadOpts = {
        virtualPath,
        sizeBytes,
        mimeType,
        hash: hash || undefined,
        targetAccountId: targetAccountId || undefined,
        poolId,
        conflictMode,
        ownerInstanceId,
        isOwnerInstanceActive: isUploadInstanceActive,
      };
      const record =
        sizeBytes <= SMALL_UPLOAD_FAST_PATH_BYTES
          ? await executeVerifiedSmallUpload(uploadOpts, c.req.raw.body ?? null, c.req.raw.signal)
          : await executeStreamingUpload(uploadOpts, c.req.raw.body ?? null, c.req.raw.signal);
      return c.json(record);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .get('/api/files/:id/download', async (c) => {
    const fileId = c.req.param('id');
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }
    try {
      // Handle 0-byte active files directly with HTTP 200 and an empty body so Drive never returns HTTP 416.
      const zeroByteCandidate = findActiveFileDownloadCandidate(fileId, parsedPool.poolId);
      if (zeroByteCandidate && zeroByteCandidate.sizeBytes === 0) {
        const headers: Record<string, string> = {
          'Content-Type': zeroByteCandidate.mimeType || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Content-Length': '0',
          'Content-Disposition': buildContentDisposition(zeroByteCandidate.name),
          'Cache-Control': 'no-cache, no-transform',
          'X-Tsubasa-File-Id': zeroByteCandidate.id,
          'X-Tsubasa-Size': '0',
          'Access-Control-Expose-Headers':
            'X-Tsubasa-Hash, X-Tsubasa-File-Id, X-Tsubasa-Size, Content-Range, Content-Length, Content-Disposition',
        };
        if (zeroByteCandidate.hash) {
          headers['X-Tsubasa-Hash'] = zeroByteCandidate.hash;
        }
        return new Response(null, { status: 200, headers });
      }

      const { stream, file, status, contentLength, contentRange } = await getStreamingDownload(
        fileId,
        parsedPool.poolId,
        {
          rangeHeader: c.req.header('range') ?? null,
          signal: c.req.raw.signal,
        }
      );
      const headers: Record<string, string> = {
        'Content-Type': file.mimeType || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(contentLength),
        'Content-Disposition': buildContentDisposition(file.name),
        'Cache-Control': 'no-cache, no-transform',
        'X-Tsubasa-File-Id': file.id,
        'X-Tsubasa-Size': String(file.sizeBytes),
        'Access-Control-Expose-Headers':
          'X-Tsubasa-Hash, X-Tsubasa-File-Id, X-Tsubasa-Size, Content-Range, Content-Length, Content-Disposition',
      };
      if (file.hash) {
        headers['X-Tsubasa-Hash'] = file.hash;
      }
      if (contentRange) {
        headers['Content-Range'] = contentRange;
      }
      return new Response(stream, {
        status,
        headers,
      });
    } catch (err) {
      if (err instanceof AccountAuthUnavailableError) {
        return c.json({
          error: err.message,
          code: err.code,
          hint: err.hint,
          details: { accountId: err.accountId, reason: 'auth_client_unavailable' },
        }, err.status);
      }
      if (err instanceof ItemNotFoundError) {
        return c.json({ error: err.message, code: 'NOT_FOUND' }, 404);
      }
      const upstreamStatus = (err as { status?: number })?.status;
      if (upstreamStatus === 416) {
        return c.json({ error: 'Requested range not satisfiable' }, 416);
      }
      if (upstreamStatus === 401 || upstreamStatus === 403) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, upstreamStatus);
      }
      if (typeof upstreamStatus === 'number' && upstreamStatus >= 400) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  })
  .get('/api/files/dupes', (c) => {
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const rawBy = (c.req.query('by') || 'hash').trim().toLowerCase();
    if (rawBy !== 'hash' && rawBy !== 'name-size') {
      return c.json({ error: 'by must be hash or name-size', code: 'VALIDATION_ERROR' }, 400);
    }

    return c.json(findDuplicateFiles({ by: rawBy, poolId: parsedPool.poolId }));
  })
  .get('/api/files/:id/meta', (c) => {
    const fileId = c.req.param('id');
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }

    const file = getFileMetaById(fileId, parsedPool.poolId);
    if (!file) {
      return c.json({ error: `File '${fileId}' not found`, code: 'NOT_FOUND' }, 404);
    }

    return c.json({ file });
  })
  .get('/api/items/stat', (c) => {
    const poolId = parsePoolIdWithDefault(c.req.query('poolId'), 1);
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const rawPath = c.req.query('path');
    if (typeof rawPath !== 'string' || !rawPath.trim()) {
      return c.json({ error: 'path query parameter is required', code: 'VALIDATION_ERROR' }, 400);
    }
    const normPath = normalizeVirtualPath(rawPath);
    const summary = c.req.query('summary');
    const includeDriveFolders = c.req.query('includeDriveFolders');
    if ([summary, includeDriveFolders].some((value) => value !== undefined && value !== 'true' && value !== 'false')) {
      return c.json({ error: 'summary and includeDriveFolders must be true or false', code: 'VALIDATION_ERROR' }, 400);
    }
    const result = statCatalogPath(poolId, normPath, {
      summary: summary === 'true', includeDriveFolders: includeDriveFolders === 'true',
    });
    if (!result) {
      return c.json({ error: `Path '${normPath}' not found in pool ${poolId}`, code: 'NOT_FOUND' }, 404);
    }

    return c.json(result);
  })
  .get('/api/items/find', (c) => {
    const poolId = parsePoolIdWithDefault(c.req.query('poolId'), 1);
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }

    const q = c.req.query('q')?.trim() ?? '';
    const glob = c.req.query('glob')?.trim() ?? '';
    const accountId = c.req.query('accountId')?.trim() || '';
    const rawPath = c.req.query('path')?.trim() || '/';
    const normPath = normalizeVirtualPath(rawPath);
    const recursive = c.req.query('recursive') !== 'false' && c.req.query('recursive') !== '0';
    const afterPath = c.req.query('afterPath')?.trim() || '';

    const rawLimit = c.req.query('limit');
    let limit = 100;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 1000) {
        return c.json({ error: 'limit must be an integer between 1 and 1000', code: 'VALIDATION_ERROR' }, 400);
      }
      limit = parsed;
    }

    return c.json(
      findCatalogItems({
        poolId,
        q,
        glob,
        accountId,
        normPath,
        targetFolderId: recursive ? null : getTargetFolderId(poolId, normPath),
        recursive,
        afterPath,
        limit,
      })
    );
  });

export default router;
