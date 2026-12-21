import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { validatePoolName, validatePoolSlug } from '../../shared/poolSlug.js';
import { bumpPoolRevision } from '../db/index.js';
import {
  enqueuePoolMetaSyncForPool,
  getPoolDriveFolderName,
  executeAutoRebalance,
  planAccountRebalance,
  type RebalanceOperationResult,
} from '../drive/index.js';
import { invalidatePooledStorageOverview } from '../storage/quota.js';
import {
  createPool,
  deletePool,
  getPoolSummaryById,
  listPoolAccountIds,
  listPools,
  reorderPools,
  updatePool,
} from '../storage/pools.js';
import {
  INVALID_POOL_ID_ERROR,
  mapDomainErrorToResponse,
  parseStrictPoolId,
  sharePoolReadOnlyError,
} from './shared.js';

const router = new Hono()
  .get('/api/pools', async (c) => {
    return c.json({ pools: listPools() });
  })
  .post(
    '/api/pools',
    validator('json', (value, c): { name?: string; slug?: string } | Response => {
      const body = value as Record<string, unknown> | null | undefined;
      let name: string | undefined;
      if (body?.name !== undefined) {
        if (typeof body.name === 'string' && !body.name.trim()) {
          name = undefined;
        } else {
          const validatedName = validatePoolName(body.name);
          if (!validatedName.ok) {
            return c.json({ error: validatedName.error, code: validatedName.code }, 400);
          }
          name = validatedName.name;
        }
      }
      let slug: string | undefined;
      if (body?.slug !== undefined) {
        const validated = validatePoolSlug(body.slug);
        if (!validated.ok) {
          return c.json({ error: validated.error, code: validated.code }, 400);
        }
        slug = validated.slug;
      }
      return { name, slug };
    }),
    async (c) => {
      const { name, slug } = c.req.valid('json');
      const created = createPool({ name, slug, formatDriveFolderName: getPoolDriveFolderName });

      if (created.conflict) {
        return c.json({ error: `Pool slug '${slug}' is already in use`, code: 'ITEM_EXISTS' }, 409);
      }

      return c.json(
        {
          id: created.id,
          name: created.name,
          slug: created.slug,
          sortOrder: created.sortOrder,
          driveFolderName: created.driveFolderName,
          isSharePool: false,
          accountCount: 0,
          fileCount: 0,
          totalBytes: 0,
        },
        201
      );
    }
  )
  .patch(
    '/api/pools/:id',
    validator('json', (value, c): { name: string; slug?: string } | Response => {
      const body = value as Record<string, unknown> | null | undefined;
      const validatedName = validatePoolName(body?.name);
      if (!validatedName.ok) {
        return c.json({ error: validatedName.error, code: validatedName.code }, 400);
      }
      let slug: string | undefined;
      if (body?.slug !== undefined) {
        const validated = validatePoolSlug(body.slug);
        if (!validated.ok) {
          return c.json({ error: validated.error, code: validated.code }, 400);
        }
        slug = validated.slug;
      }
      return { name: validatedName.name, slug };
    }),
    async (c) => {
      const poolId = parseStrictPoolId(c.req.param('id'));
      if (poolId === null) {
        return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
      }
      const { name, slug } = c.req.valid('json');
      const result = updatePool(poolId, { name, slug });

      if (result.status === 'not_found') {
        return c.json({ error: `Pool ${poolId} not found` }, 404);
      }
      if (result.status === 'share_protected') {
        return c.json(
          { error: 'Share Pool cannot be renamed or modified', code: 'SHARE_POOL_PROTECTED' },
          403
        );
      }
      if (result.status === 'slug_conflict') {
        return c.json({ error: `Pool slug '${slug}' is already in use`, code: 'ITEM_EXISTS' }, 409);
      }

      bumpPoolRevision(poolId);
      enqueuePoolMetaSyncForPool(poolId);

      return c.json({
        id: result.id,
        name: result.name,
        slug: result.slug,
        sortOrder: result.sortOrder,
        driveFolderName: result.driveFolderName,
        isSharePool: result.isSharePool,
      });
    }
  )
  .delete('/api/pools/:id', async (c) => {
    const poolId = parseStrictPoolId(c.req.param('id'));
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }

    const result = deletePool(poolId);

    if (result.status === 'not_found') {
      return c.json({ error: `Pool ${poolId} not found` }, 404);
    }
    if (result.status === 'share_protected') {
      return c.json(
        { error: 'Share Pool cannot be deleted', code: 'SHARE_POOL_PROTECTED' },
        403
      );
    }
    if (result.status === 'last_pool') {
      return c.json({ error: 'Cannot delete the only remaining storage pool', code: 'LAST_POOL' }, 409);
    }
    if (result.status === 'has_accounts') {
      return c.json({ error: 'Cannot delete pool: pool contains accounts', code: 'POOL_NOT_EMPTY' }, 409);
    }
    if (result.status === 'has_files') {
      return c.json({ error: 'Cannot delete pool: pool contains files', code: 'POOL_NOT_EMPTY' }, 409);
    }

    invalidatePooledStorageOverview(poolId);
    bumpPoolRevision(poolId);

    return c.json({
      success: true,
      id: poolId,
      name: result.name,
    });
  })
  .post(
    '/api/pools/reorder',
    validator(
      'json',
      (
        value,
        c
      ): { order: Array<string | number> } | Response => {
        const body = value as Record<string, unknown> | null | undefined;
        const rawOrder = Array.isArray(body?.order)
          ? body.order
          : Array.isArray(body?.slugs)
            ? body.slugs
            : Array.isArray(body?.poolIds)
              ? body.poolIds
              : null;

        if (!rawOrder || rawOrder.length === 0) {
          return c.json(
            { error: 'order, slugs, or poolIds must be a non-empty array', code: 'VALIDATION_ERROR' },
            400
          );
        }

        const parsed: Array<string | number> = [];
        for (const entry of rawOrder) {
          if (typeof entry === 'number' && Number.isInteger(entry) && entry > 0) {
            parsed.push(entry);
          } else if (typeof entry === 'string' && entry.trim().length > 0) {
            parsed.push(entry.trim());
          } else {
            return c.json(
              { error: 'Each pool selector must be a positive integer ID or non-empty slug', code: 'VALIDATION_ERROR' },
              400
            );
          }
        }
        return { order: parsed };
      }
    ),
    async (c) => {
      const { order } = c.req.valid('json');
      const result = reorderPools(order);

      if (result.status === 'not_found') {
        return c.json({ error: result.error, code: 'NOT_FOUND' }, 404);
      }
      if (result.status === 'share_protected') {
        return c.json({ error: result.error, code: 'SHARE_POOL_PROTECTED' }, 403);
      }
      if (result.status === 'validation') {
        return c.json({ error: result.error, code: 'VALIDATION_ERROR' }, 400);
      }

      return c.json({ pools: result.pools });
    }
  )
  .post('/api/pools/:id/rebalance', async (c) => {
    const poolId = parseStrictPoolId(c.req.param('id'));
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }

    const pool = getPoolSummaryById(poolId);
    if (!pool) {
      return c.json({ error: `Pool ${poolId} not found`, code: 'POOL_NOT_FOUND' }, 404);
    }
    if (pool.isSharePool) {
      return c.json(sharePoolReadOnlyError('Rebalancing is disabled on Share Pool'), 403);
    }

    let accountId: string | undefined;
    let dryRun = false;
    try {
      const raw = await c.req.text();
      if (raw.trim()) {
        const body = JSON.parse(raw) as Record<string, unknown>;
        if (body.accountId !== undefined) {
          if (typeof body.accountId !== 'string' || !body.accountId.trim()) {
            return c.json({ error: 'accountId must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
          }
          accountId = body.accountId.trim();
        }
        if (body.dryRun !== undefined) {
          if (typeof body.dryRun !== 'boolean') {
            return c.json({ error: 'dryRun must be a boolean', code: 'VALIDATION_ERROR' }, 400);
          }
          dryRun = body.dryRun;
        }
      }
    } catch {
      return c.json({ error: 'Invalid JSON payload', code: 'VALIDATION_ERROR' }, 400);
    }

    const poolAccounts = listPoolAccountIds(poolId, accountId);
    if (accountId && poolAccounts.length === 0) {
      return c.json(
        { error: `Account '${accountId}' not found in pool ${poolId}`, code: 'ACCOUNT_NOT_FOUND' },
        404
      );
    }

    try {
      const overCeilingAccounts: Array<{
        accountId: string;
        excessBytes: number;
        candidateFilesCount: number;
        candidateBytesTotal: number;
      }> = [];

      for (const acc of poolAccounts) {
        const plan = await planAccountRebalance(acc.id);
        if (plan) {
          overCeilingAccounts.push({
            accountId: plan.sourceAccountId,
            excessBytes: plan.excessBytes,
            candidateFilesCount: plan.candidateFiles.length,
            candidateBytesTotal: plan.candidateFiles.reduce((sum, f) => sum + f.sizeBytes, 0),
          });
        }
      }

      if (dryRun || overCeilingAccounts.length === 0) {
        return c.json({
          poolId,
          dryRun,
          overCeilingAccounts,
          filesMoved: 0,
          bytesMoved: 0,
          transfers: [] as RebalanceOperationResult[],
        });
      }

      const transfers: RebalanceOperationResult[] = [];
      for (const entry of overCeilingAccounts) {
        const results = await executeAutoRebalance(entry.accountId);
        transfers.push(...results);
      }

      const bytesMoved = transfers.reduce((sum, t) => sum + t.bytesMoved, 0);
      if (transfers.length > 0) {
        invalidatePooledStorageOverview(poolId);
      }

      return c.json({
        poolId,
        dryRun: false,
        overCeilingAccounts,
        filesMoved: transfers.length,
        bytesMoved,
        transfers,
      });
    } catch (err) {
      return mapDomainErrorToResponse(c, err);
    }
  });

export default router;
