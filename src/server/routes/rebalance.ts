import { Hono, type Context } from 'hono';
import { validator } from 'hono/validator';
import { sqlite, bumpPoolRevision, chunkArray } from '../db/index.js';
import {
  rebalanceFile,
  rebalanceFilesBatch,
  prepareRebalanceBatch,
  executePreparedRebalanceBatch,
  executeAutoRebalance,
  isSharePoolId,
  RebalanceBusyError,
  type PreparedRebalanceBatch,
  type RebalanceProgressEvent,
} from '../drive/index.js';
import {
  getAccountPoolId,
  isAccountInSharePool,
  mapDomainErrorToResponse,
  sharePoolReadOnlyError,
} from './shared.js';

function mapRebalanceError(c: Context, err: unknown) {
  if (err instanceof RebalanceBusyError) {
    return c.json({ error: err.message, code: 'ACCOUNT_BUSY' }, 409);
  }
  return mapDomainErrorToResponse(c, err);
}

function hasSharePoolFile(fileIds: string[]): boolean {
  for (const idChunk of chunkArray(fileIds, 400)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const shareRows = sqlite
      .prepare(
        `SELECT 1 FROM files f INNER JOIN pools p ON p.id = f.pool_id WHERE f.id IN (${placeholders}) AND p.is_share_pool = 1 LIMIT 1`
      )
      .get(...idChunk);
    if (shareRows) {
      return true;
    }
  }
  return false;
}

const batchRebalanceBodyValidator = validator('json', (value, c) => {
  const body = value as Record<string, unknown>;
  if (
    !Array.isArray(body?.fileIds) ||
    body.fileIds.length === 0 ||
    !body.fileIds.every((id) => typeof id === 'string' && id.trim().length > 0) ||
    typeof body?.targetAccountId !== 'string' ||
    !body.targetAccountId.trim()
  ) {
    return c.json({ error: 'fileIds (non-empty array of strings) and targetAccountId (string) required' }, 400);
  }
  return { fileIds: body.fileIds as string[], targetAccountId: body.targetAccountId };
});

const router = new Hono()
  .post(
    '/api/sync/rebalance/file',
    validator('json', (value, c) => {
      const body = value as Record<string, unknown>;
      if (typeof body?.fileId !== 'string' || typeof body?.targetAccountId !== 'string') {
        return c.json({ error: 'fileId and targetAccountId required' }, 400);
      }
      return { fileId: body.fileId, targetAccountId: body.targetAccountId };
    }),
    async (c) => {
      const { fileId, targetAccountId } = c.req.valid('json');
      const fileRow = sqlite.prepare('SELECT pool_id as poolId FROM files WHERE id = ? LIMIT 1').get(fileId) as
        | { poolId: number }
        | undefined;
      if (fileRow && isSharePoolId(fileRow.poolId)) {
        return c.json(sharePoolReadOnlyError('Moving Share Pool files between accounts is disabled'), 403);
      }
      try {
        const result = await rebalanceFile(fileId, targetAccountId);
        return c.json(result);
      } catch (err) {
        return mapRebalanceError(c, err);
      }
    }
  )
  .post(
    '/api/sync/rebalance/batch',
    batchRebalanceBodyValidator,
    async (c) => {
      const { fileIds, targetAccountId } = c.req.valid('json');
      if (hasSharePoolFile(fileIds)) {
        return c.json(sharePoolReadOnlyError('Moving Share Pool files in batches is disabled'), 403);
      }
      try {
        const result = await rebalanceFilesBatch(fileIds, targetAccountId);
        return c.json(result);
      } catch (err) {
        return mapRebalanceError(c, err);
      }
    }
  )
  .post(
    '/api/sync/rebalance/batch/stream',
    batchRebalanceBodyValidator,
    async (c) => {
      const { fileIds, targetAccountId } = c.req.valid('json');
      if (hasSharePoolFile(fileIds)) {
        return c.json(sharePoolReadOnlyError('Moving Share Pool files in batches is disabled'), 403);
      }

      let prepared: PreparedRebalanceBatch;
      try {
        prepared = await prepareRebalanceBatch(fileIds, targetAccountId);
      } catch (err) {
        return mapRebalanceError(c, err);
      }

      const encoder = new TextEncoder();
      const abortController = new AbortController();
      let streamClosed = false;
      const requestSignal = c.req.raw.signal;
      const onRequestAbort = () => {
        streamClosed = true;
        abortController.abort();
      };
      if (requestSignal.aborted) {
        onRequestAbort();
      } else {
        requestSignal.addEventListener('abort', onRequestAbort, { once: true });
      }

      try {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enqueueEvent = (event: RebalanceProgressEvent) => {
              if (streamClosed) return;
              try {
                controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
              } catch {
                streamClosed = true;
                abortController.abort();
              }
            };

            const closeStream = () => {
              if (streamClosed) return;
              streamClosed = true;
              try {
                controller.close();
              } catch {
                // Stream may already be closed or cancelled on disconnect.
              }
            };

            void executePreparedRebalanceBatch(prepared, {
              continueOnError: true,
              onProgress: enqueueEvent,
              signal: abortController.signal,
            })
              .catch((err) => {
                console.error('Unexpected error in rebalance batch stream:', err);
              })
              .finally(() => {
                requestSignal.removeEventListener('abort', onRequestAbort);
                closeStream();
              });
          },
          cancel() {
            streamClosed = true;
            abortController.abort();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
          },
        });
      } catch (err) {
        requestSignal.removeEventListener('abort', onRequestAbort);
        abortController.abort();
        prepared.release();
        throw err;
      }
    }
  )
  .post('/api/sync/rebalance/auto/:accountId', async (c) => {
    const accountId = c.req.param('accountId');
    if (isAccountInSharePool(accountId)) {
      return c.json(sharePoolReadOnlyError('Auto-rebalance is disabled for Share Pool accounts'), 403);
    }
    try {
      const results = await executeAutoRebalance(accountId);
      bumpPoolRevision(getAccountPoolId(accountId));
      return c.json({ results });
    } catch (err) {
      return mapRebalanceError(c, err);
    }
  });

export default router;
