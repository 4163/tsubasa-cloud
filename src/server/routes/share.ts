import { Hono, type Context } from 'hono';
import { validator } from 'hono/validator';
import {
  EDITOR_PLAN_REQUIRED,
  FOLDER_EDITORS_PATH,
  FOLDER_VIEWERS_PATH,
  parseViewerSelection,
  type FolderGrantRole,
  type ViewerProgressEvent,
  type ViewerRequest,
  type ViewerStreamEvent,
} from '../../shared/folderViewerShare.js';
import {
  FolderViewerError,
  grantFolderEditors,
  grantFolderViewers,
  isSharePoolId,
  inspectSharePlan,
  validateShareSelection,
  executeShare,
  clearSharePool,
  listSharePoolLinks,
  type ShareTargetInput,
} from '../drive/index.js';
import {
  INVALID_POOL_ID_ERROR,
  mapDomainErrorToResponse,
  parseItemTargets,
  parseOptionalPoolId,
  parsePoolIdWithDefault,
  parseStrictPoolId,
  parseStringArray,
  sharePoolReadOnlyError,
} from './shared.js';

export const FOLDER_VIEWER_HEARTBEAT_INTERVAL_MS = 5000;

export interface CreateShareRouterOptions {
  folderViewerHeartbeatIntervalMs?: number;
}

function acceptsNdjson(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  return acceptHeader.split(',').some((part) => {
    const [mediaType, ...params] = part.split(';');
    if (mediaType.trim().toLowerCase() !== 'application/x-ndjson') return false;
    for (const param of params) {
      const [rawKey, rawValue] = param.split('=');
      if (rawKey.trim().toLowerCase() !== 'q' || rawValue === undefined) continue;
      const q = Number(rawValue.trim());
      if (!Number.isNaN(q) && q <= 0) return false;
    }
    return true;
  });
}

const folderGrants = { reader: grantFolderViewers, writer: grantFolderEditors };

function mapFolderGrantError(err: unknown, role: FolderGrantRole): {
  status: 400 | 401 | 403 | 404 | 409 | 429 | 502;
  code: string;
  error: string;
  hint?: string;
  details?: unknown;
} {
  if (err instanceof FolderViewerError) {
    const failure = { status: err.status, code: err.code, error: err.message, details: err.details };
    if (role === 'writer' && err.code === 'PLAN_CHANGED') return { ...failure, hint: EDITOR_PLAN_REQUIRED };
    if (err.code === 'ROLE_CONFLICT') {
      return { ...failure, hint: 'Remove or change the existing role in Drive, or use a separate service account.' };
    }
    return failure;
  }
  return { status: 502, code: 'UPSTREAM_ERROR', error: 'Could not verify folder access.' };
}

function createFolderGrantStreamResponse(
  role: FolderGrantRole,
  request: ViewerRequest,
  requestSignal: AbortSignal,
  heartbeatIntervalMs: number
): Response {
  const intervalMs = Math.max(1, heartbeatIntervalMs);
  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let streamClosed = false;
  let terminalWritten = false;
  let lastProgressEvent: ViewerProgressEvent | null = null;
  let lastProgressAt = startedAt;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let closeStream = () => {
    streamClosed = true;
    cleanup();
  };

  const onRequestAbort = () => {
    closeStream();
  };

  const cleanup = () => {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    requestSignal.removeEventListener('abort', onRequestAbort);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      closeStream = () => {
        cleanup();
        if (streamClosed) return;
        streamClosed = true;
        try {
          controller.close();
        } catch {
        }
      };

      if (requestSignal.aborted) {
        closeStream();
      } else {
        requestSignal.addEventListener('abort', onRequestAbort, { once: true });
      }

      const enqueueLine = (event: ViewerStreamEvent) => {
        if (streamClosed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closeStream();
        }
      };

      const startHeartbeatTimer = (delayMs: number) => {
        if (streamClosed || terminalWritten || !lastProgressEvent) return;
        if (heartbeatTimer) clearTimeout(heartbeatTimer);
        heartbeatTimer = setTimeout(onHeartbeat, delayMs);
        heartbeatTimer.unref?.();
      };

      const onHeartbeat = () => {
        heartbeatTimer = null;
        if (streamClosed || terminalWritten || !lastProgressEvent) return;
        const now = Date.now();
        const idleMs = now - lastProgressAt;
        if (idleMs < intervalMs) {
          startHeartbeatTimer(intervalMs - idleMs);
          return;
        }
        enqueueLine({
          type: 'progress',
          ...lastProgressEvent,
          elapsedMs: now - startedAt,
          idleMs,
          heartbeat: true,
        });
        startHeartbeatTimer(intervalMs);
      };

      const writeTerminal = (event: Extract<ViewerStreamEvent, { type: 'result' | 'error' }>) => {
        cleanup();
        if (terminalWritten || streamClosed) return;
        terminalWritten = true;
        enqueueLine(event);
      };

      void folderGrants[role](request, {
        onProgress(event) {
          if (streamClosed || terminalWritten) return;
          lastProgressEvent = event;
          lastProgressAt = Date.now();
          enqueueLine({ type: 'progress', ...event });
          startHeartbeatTimer(intervalMs);
        },
      })
        .then((result) => {
          writeTerminal({ type: 'result', result });
        })
        .catch((err) => {
          writeTerminal({ type: 'error', ...mapFolderGrantError(err, role) });
        })
        .finally(() => {
          closeStream();
        });
    },
    cancel() {
      streamClosed = true;
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

export function createShareRouter(options: CreateShareRouterOptions = {}) {
  const heartbeatIntervalMs = options.folderViewerHeartbeatIntervalMs ?? FOLDER_VIEWER_HEARTBEAT_INTERVAL_MS;

  async function grant(c: Context, role: FolderGrantRole) {
    const body = c.req.header('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
      ? await c.req.json<unknown>().catch(() => null) : null;
    const request = parseViewerSelection(body, 'http');
    if (!request) {
      return c.json({ error: 'Expected a service account email, dryRun, and absolute directory targets.', code: 'VALIDATION_ERROR' }, 400);
    }
    if (role === 'writer' && !request.dryRun && !request.expectedPlanKey) {
      return c.json({ error: EDITOR_PLAN_REQUIRED, code: 'VALIDATION_ERROR' }, 400);
    }
    if (acceptsNdjson(c.req.header('accept'))) {
      c.header('Cache-Control', 'no-store, no-transform');
      return createFolderGrantStreamResponse(role, request, c.req.raw.signal, heartbeatIntervalMs);
    }
    try {
      return c.json(await folderGrants[role](request));
    } catch (err) {
      const { status, ...failure } = mapFolderGrantError(err, role);
      return c.json(failure, status);
    }
  }

  return new Hono()
    .post(FOLDER_VIEWERS_PATH, c => grant(c, 'reader'))
    .post(FOLDER_EDITORS_PATH, c => grant(c, 'writer'))
  .post(
    '/api/share/inspect',
    validator(
      'json',
      (value, c): { sourcePoolId: number; items: ShareTargetInput[] } | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items) {
          return c.json({ error: 'items (non-empty array of { kind: "file" | "folder", id: string }) is required' }, 400);
        }
        const sourcePoolId = parsePoolIdWithDefault(body?.sourcePoolId ?? body?.poolId, 1);
        if (sourcePoolId === null) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        return { sourcePoolId, items };
      }
    ),
    async (c) => {
      const { sourcePoolId, items } = c.req.valid('json');
      if (isSharePoolId(sourcePoolId)) {
        return c.json(sharePoolReadOnlyError('Items inside Share Pool cannot be shared again'), 403);
      }
      try {
        const plan = await inspectSharePlan(sourcePoolId, items);
        return c.json(plan);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/share/validate',
    validator(
      'json',
      (value, c): { sourcePoolId: number; items: ShareTargetInput[]; selectedAccountIds: string[] } | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items) {
          return c.json({ error: 'items (non-empty array of { kind: "file" | "folder", id: string }) is required' }, 400);
        }
        const selectedAccountIds = parseStringArray(body?.selectedAccountIds ?? []);
        if (!selectedAccountIds) {
          return c.json({ error: 'selectedAccountIds must be an array of strings' }, 400);
        }
        const sourcePoolId = parsePoolIdWithDefault(body?.sourcePoolId ?? body?.poolId, 1);
        if (sourcePoolId === null) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        return { sourcePoolId, items, selectedAccountIds };
      }
    ),
    async (c) => {
      const { sourcePoolId, items, selectedAccountIds } = c.req.valid('json');
      if (isSharePoolId(sourcePoolId)) {
        return c.json(sharePoolReadOnlyError('Items inside Share Pool cannot be shared again'), 403);
      }
      try {
        const result = await validateShareSelection(sourcePoolId, items, selectedAccountIds);
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .post(
    '/api/share/execute',
    validator(
      'json',
      (
        value,
        c
      ):
        | {
            sourcePoolId: number;
            items: ShareTargetInput[];
            selectedAccountIds: string[];
          }
        | Response => {
        const body = value as Record<string, unknown>;
        const items = parseItemTargets(body?.items);
        if (!items) {
          return c.json({ error: 'items (non-empty array of { kind: "file" | "folder", id: string }) is required' }, 400);
        }
        const selectedAccountIds = parseStringArray(body?.selectedAccountIds ?? []);
        if (!selectedAccountIds) {
          return c.json({ error: 'selectedAccountIds must be an array of strings' }, 400);
        }
        const sourcePoolId = parsePoolIdWithDefault(body?.sourcePoolId ?? body?.poolId, 1);
        if (sourcePoolId === null) {
          return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
        }
        return {
          sourcePoolId,
          items,
          selectedAccountIds,
        };
      }
    ),
    async (c) => {
      const payload = c.req.valid('json');
      if (isSharePoolId(payload.sourcePoolId)) {
        return c.json(sharePoolReadOnlyError('Items inside Share Pool cannot be shared again'), 403);
      }
      try {
        const result = await executeShare(payload);
        return c.json(result);
      } catch (err) {
        return mapDomainErrorToResponse(c, err);
      }
    }
  )
  .get('/api/share/links', (c) => {
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }
    const links = listSharePoolLinks(parsedPool.poolId);
    return c.json({ links });
  })
  .post('/api/pools/:id/clear-share', async (c) => {
    const poolId = parseStrictPoolId(c.req.param('id'));
    if (poolId === null) {
      return c.json({ error: 'Invalid pool id' }, 400);
    }

    try {
      const result = await clearSharePool(poolId);
      return c.json(result);
    } catch (err) {
      return mapDomainErrorToResponse(c, err);
    }
  });
}

const router = createShareRouter();

export default router;
