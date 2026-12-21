import { Hono } from 'hono';
import { validator } from 'hono/validator';
import {
  moveItems,
  planSamePoolMovePreview,
  type MoveConflictMode,
  copyItems,
  renameItem,
  validateItemName,
  isSharePoolId,
  createDownloadArchiveTicket,
  getDownloadArchiveTicket,
  openDownloadArchiveStream,
} from '../drive/index.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import {
  INVALID_POOL_ID_ERROR,
  parseOptionalPoolId,
  sharePoolReadOnlyError,
  MOVE_CONFLICT_MODES,
  parseConflictMode,
  mapDomainErrorToResponse,
  parseItemTargets,
  buildContentDisposition,
} from './shared.js';

const router = new Hono()
  .post(
    '/api/items/move/plan',
    validator(
      'json',
      (
        value,
        c
      ):
        | {
            items: Array<{ kind: 'file' | 'folder'; id: string }>;
            targetFolderPath: string;
            poolId?: number;
            conflictMode?: MoveConflictMode;
            mergeIntoTarget?: boolean;
          }
        | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items || typeof body?.targetFolderPath !== 'string') {
          return c.json(
            { error: 'items (non-empty array of { kind: "file" | "folder", id: string }) and targetFolderPath (string) are required' },
            400
          );
        }
        const parsedPool = parseOptionalPoolId(body?.poolId);
        if (!parsedPool.ok) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        const parsedMode = parseConflictMode(
          body?.conflictMode,
          MOVE_CONFLICT_MODES,
          'Invalid conflictMode: must be reject, skip, keep_both, or overwrite'
        );
        if (!parsedMode.ok) {
          return c.json({ error: parsedMode.error }, 400);
        }
        return {
          items,
          targetFolderPath: body.targetFolderPath,
          poolId: parsedPool.poolId,
          conflictMode: parsedMode.value,
          mergeIntoTarget: body?.mergeIntoTarget === true,
        };
      }
    ),
    async (c) => {
      const { items, targetFolderPath, poolId = 1, conflictMode, mergeIntoTarget = false } = c.req.valid('json');
      if (isSharePoolId(poolId)) {
        return c.json(sharePoolReadOnlyError('Moving items inside Share Pool is disabled'), 403);
      }
      try {
        const result = await planSamePoolMovePreview(
          items,
          normalizeVirtualPath(targetFolderPath),
          poolId,
          conflictMode ?? 'reject',
          mergeIntoTarget
        );
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/items/move',
    validator(
      'json',
      (
        value,
        c
      ):
        | {
            items: Array<{ kind: 'file' | 'folder'; id: string }>;
            targetFolderPath: string;
            poolId?: number;
            conflictMode?: MoveConflictMode;
            mergeIntoTarget?: boolean;
          }
        | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items || typeof body?.targetFolderPath !== 'string') {
          return c.json(
            { error: 'items (non-empty array of { kind: "file" | "folder", id: string }) and targetFolderPath (string) are required' },
            400
          );
        }
        const parsedPool = parseOptionalPoolId(body?.poolId);
        if (!parsedPool.ok) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        const parsedMode = parseConflictMode(
          body?.conflictMode,
          MOVE_CONFLICT_MODES,
          'Invalid conflictMode: must be reject, skip, keep_both, or overwrite'
        );
        if (!parsedMode.ok) {
          return c.json({ error: parsedMode.error }, 400);
        }
        return {
          items,
          targetFolderPath: body.targetFolderPath,
          poolId: parsedPool.poolId,
          conflictMode: parsedMode.value,
          mergeIntoTarget: body?.mergeIntoTarget === true,
        };
      }
    ),
    async (c) => {
      const { items, targetFolderPath, poolId = 1, conflictMode, mergeIntoTarget = false } = c.req.valid('json');
      if (isSharePoolId(poolId)) {
        return c.json(sharePoolReadOnlyError('Moving items inside Share Pool is disabled'), 403);
      }
      try {
        const result = await moveItems(
          items,
          normalizeVirtualPath(targetFolderPath),
          poolId,
          conflictMode ?? 'reject',
          mergeIntoTarget
        );
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/items/copy',
    validator(
      'json',
      (
        value,
        c
      ): { items: Array<{ kind: 'file' | 'folder'; id: string }>; targetFolderPath: string; poolId?: number } | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items || typeof body?.targetFolderPath !== 'string') {
          return c.json(
            { error: 'items (non-empty array of { kind: "file" | "folder", id: string }) and targetFolderPath (string) are required' },
            400
          );
        }
        const parsedPool = parseOptionalPoolId(body?.poolId);
        if (!parsedPool.ok) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        return {
          items,
          targetFolderPath: body.targetFolderPath,
          poolId: parsedPool.poolId,
        };
      }
    ),
    async (c) => {
      const { items, targetFolderPath, poolId = 1 } = c.req.valid('json');
      if (isSharePoolId(poolId)) {
        return c.json(sharePoolReadOnlyError('Copying items inside Share Pool is disabled'), 403);
      }
      try {
        const result = await copyItems(items, normalizeVirtualPath(targetFolderPath), poolId);
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/items/rename',
    validator(
      'json',
      (
        value,
        c
      ): { kind: 'file' | 'folder'; id: string; name: string; poolId?: number } | Response => {
        const body = value as Record<string, unknown>;
        const candidateName =
          typeof body?.name === 'string' ? body.name : typeof body?.newName === 'string' ? body.newName : undefined;
        if (
          (body?.kind !== 'file' && body?.kind !== 'folder') ||
          typeof body?.id !== 'string' ||
          typeof candidateName !== 'string'
        ) {
          return c.json({ error: 'kind ("file"|"folder"), id (string), and name (string) are required' }, 400);
        }
        const parsedPool = parseOptionalPoolId(body?.poolId);
        if (!parsedPool.ok) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        return {
          kind: body.kind as 'file' | 'folder',
          id: body.id,
          name: candidateName.trim(),
          poolId: parsedPool.poolId,
        };
      }
    ),
    async (c) => {
      const { kind, id, name, poolId = 1 } = c.req.valid('json');
      if (isSharePoolId(poolId)) {
        return c.json(sharePoolReadOnlyError('Renaming items inside Share Pool is disabled'), 403);
      }
      let validatedName: string;
      try {
        validatedName = validateItemName(name);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Invalid name' }, 400);
      }
      try {
        const result = await renameItem(kind, id, validatedName, poolId);
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/items/download',
    validator(
      'json',
      (
        value,
        c
      ): { items: Array<{ kind: 'file' | 'folder'; id: string }>; poolId?: number } | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items) {
          return c.json(
            {
              error: 'items (non-empty array of { kind: "file" | "folder", id: string }) is required',
              code: 'VALIDATION_ERROR',
            },
            400
          );
        }
        const parsedPool = parseOptionalPoolId(body?.poolId);
        if (!parsedPool.ok) {
          return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
        }
        return {
          items,
          poolId: parsedPool.poolId,
        };
      }
    ),
    async (c) => {
      const { items, poolId = 1 } = c.req.valid('json');
      try {
        const result = await createDownloadArchiveTicket(poolId, items);
        return c.json(result, 200);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .get('/api/items/download/:ticket', (c) => {
    const ticketId = c.req.param('ticket');
    const ticket = getDownloadArchiveTicket(ticketId);
    if (!ticket) {
      return c.json({ error: 'Download ticket not found or expired', code: 'NOT_FOUND' }, 404);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/zip',
      'Content-Length': String(ticket.contentLength),
      'Content-Disposition': buildContentDisposition(ticket.filename),
      'Cache-Control': 'no-cache, no-transform',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Disposition',
    };

    if (c.req.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    const stream = openDownloadArchiveStream(ticket, c.req.raw.signal);
    return new Response(stream, { status: 200, headers });
  });

export default router;
