import { Hono } from 'hono';
import {
  runColdReconciliation,
  runIncrementalSync,
  syncAllAccounts,
  isSharePoolId,
  getOutboxStatusSummary,
  retryOutboxEntries,
} from '../drive/index.js';
import {
  deleteOutboxEntry,
  listOutboxEntries,
  purgeOutboxEntries,
  type OutboxStatus,
} from '../drive/outboxQueue.js';
import { runLocalStorageAudit } from '../storage/localAudit.js';
import {
  INVALID_POOL_ID_ERROR,
  parseOptionalPoolId,
  parsePoolIdWithDefault,
  sharePoolReadOnlyError,
  isAccountInSharePool,
} from './shared.js';

const VALID_OUTBOX_STATUSES = new Set<string>(['pending', 'processing', 'failed', 'dead']);

const router = new Hono()
  .get('/api/sync/status', (c) => {
    return c.json(getOutboxStatusSummary());
  })
  .get('/api/sync/outbox', (c) => {
    const rawStatus = c.req.query('status')?.trim();
    if (rawStatus && !VALID_OUTBOX_STATUSES.has(rawStatus)) {
      return c.json(
        { error: 'status must be one of pending, processing, failed, or dead', code: 'VALIDATION_ERROR' },
        400
      );
    }
    const rawAccountId = c.req.query('accountId')?.trim();
    const rawLimit = c.req.query('limit');
    let limit = 200;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 1000) {
        return c.json({ error: 'limit must be an integer between 1 and 1000', code: 'VALIDATION_ERROR' }, 400);
      }
      limit = parsed;
    }

    const entries = listOutboxEntries({
      status: rawStatus as OutboxStatus | undefined,
      accountId: rawAccountId || undefined,
      limit,
    });

    return c.json({
      entries,
      summary: getOutboxStatusSummary(),
    });
  })
  .delete('/api/sync/outbox/:id', (c) => {
    const id = c.req.param('id');
    const force = c.req.query('force') === 'true' || c.req.query('force') === '1';

    const result = deleteOutboxEntry(id, force);
    if (result.outcome === 'not_found') {
      return c.json({ error: `Outbox entry '${id}' not found`, code: 'NOT_FOUND' }, 404);
    }
    if (result.outcome === 'conflict') {
      return c.json(
        {
          error: `Outbox entry '${id}' has status '${result.status}'. Pass force=true to drop pending items.`,
          code: 'CONFLICT',
        },
        409
      );
    }

    return c.json({
      deleted: true,
      id: result.id,
      status: result.status,
      warning: result.wasPending
        ? 'Dropped a pending outbox item. Run `tsubasa sync cold` to reconcile Drive metadata.'
        : null,
    });
  })
  .delete('/api/sync/outbox', (c) => {
    const force = c.req.query('force') === 'true' || c.req.query('force') === '1';
    const accountId = c.req.query('accountId')?.trim();

    const result = purgeOutboxEntries({ force, accountId: accountId || undefined });

    return c.json({
      deletedCount: result.deletedCount,
      droppedPendingCount: result.droppedPendingCount,
      warning:
        result.droppedPendingCount > 0
          ? 'Dropped pending outbox items. Run `tsubasa sync cold` to reconcile Drive metadata.'
          : null,
    });
  })
  .get('/api/sync/audit/local', (c) => {
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const scopedPoolId = parsedPool.poolId;

    const audit = runLocalStorageAudit(scopedPoolId);
    const outbox = getOutboxStatusSummary(scopedPoolId);

    const ok =
      audit.integrity.ok &&
      audit.orphanFolderFiles.length === 0 &&
      audit.orphanAccountFiles.length === 0 &&
      audit.overCeilingAccounts.length === 0 &&
      outbox.counts.dead === 0;

    return c.json({
      ok,
      poolId: scopedPoolId ?? null,
      integrity: audit.integrity,
      orphanFolderFiles: audit.orphanFolderFiles,
      orphanAccountFiles: audit.orphanAccountFiles,
      accountQuotaChecks: audit.accountQuotaChecks,
      overCeilingAccounts: audit.overCeilingAccounts,
      outbox,
    });
  })
  .post('/api/sync/outbox/retry', async (c) => {
    let accountId: string | undefined;
    try {
      const raw = await c.req.text();
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed?.accountId !== undefined) {
          if (typeof parsed.accountId !== 'string' || !parsed.accountId.trim()) {
            return c.json({ error: 'accountId must be a non-empty string' }, 400);
          }
          accountId = parsed.accountId.trim();
        }
      }
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }
    return c.json(retryOutboxEntries(accountId));
  })
  .post('/api/sync/all', async (c) => {
    const poolId = parsePoolIdWithDefault(c.req.query('poolId'), 1);
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }
    if (isSharePoolId(poolId)) {
      return c.json(sharePoolReadOnlyError('Fetching Drive changes is disabled on Share Pool'), 403);
    }
    try {
      const report = await syncAllAccounts(poolId);
      return c.json(report);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  })
  .post('/api/sync/:id', async (c) => {
    const accountId = c.req.param('id');
    if (isAccountInSharePool(accountId)) {
      return c.json(sharePoolReadOnlyError('Syncing Drive changes is disabled for Share Pool accounts'), 403);
    }
    try {
      const report = await runIncrementalSync(accountId);
      return c.json(report);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  })
  .post('/api/sync/:id/cold', async (c) => {
    const accountId = c.req.param('id');
    if (isAccountInSharePool(accountId)) {
      return c.json(sharePoolReadOnlyError('Cold reconciliation is disabled for Share Pool accounts'), 403);
    }
    try {
      const report = await runColdReconciliation(accountId);
      return c.json(report);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

export default router;
