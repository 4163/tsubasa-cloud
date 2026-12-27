import { Hono, type Context } from 'hono';
import { validator } from 'hono/validator';
import type { AuthCompletedEvent } from '../../shared/desktop.js';
import {
  authPool,
  formatDriveErrorMessage,
  getDriveErrorStatus,
  isRetryableDriveError,
  hydrateAccount,
  runColdReconciliation,
  switchAccountPool,
  planAccountPoolMove,
  planAccountsPoolMove,
  moveAccountWithFiles,
  isSharePoolId,
  startBackgroundJob,
  getAccountsList,
  disableDriveAccount,
  enableDriveAccount,
  EvacuationInProgressError,
  planAccountEvacuation,
  startAccountEvacuation,
  refreshAccountLiveQuota,
} from '../drive/index.js';
import {
  calculateUsableLimit,
  calculateHeadroom,
  invalidatePooledStorageOverview,
} from '../storage/index.js';
import { accountExists, getAccountQuotaRow } from '../storage/catalogQuery.js';
import { DEFAULT_SERVER_PORT, getDefaultWebDevUrl } from '../ports.js';
import {
  INVALID_POOL_ID_ERROR,
  parseStrictPoolId,
  parseOptionalPoolId,
  mapDomainErrorToResponse,
} from './shared.js';
import { recordAuthCompleted } from './instance.js';

export type { AuthCompletedEvent };

function poolMoveError(c: Context, err: unknown) {
  if (getDriveErrorStatus(err) !== null || isRetryableDriveError(err)) {
    return c.json({ error: formatDriveErrorMessage(err), code: 'UPSTREAM_ERROR' }, 502);
  }
  return mapDomainErrorToResponse(c, err);
}

const validatePoolMove = validator('json', (value, c): { poolId: number; withFiles?: boolean } | Response => {
  const body = value as Record<string, unknown>;
  const poolId = parseStrictPoolId(body?.poolId);
  if (poolId === null) {
    return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
  }
  if (body.withFiles !== undefined && typeof body.withFiles !== 'boolean') {
    return c.json({ error: 'withFiles must be a boolean', code: 'VALIDATION_ERROR' }, 400);
  }
  return { poolId, withFiles: body.withFiles === true };
});

const validateBatchPoolMove = validator(
  'json',
  (value, c): { accountIds: string[]; poolId: number; withFiles: boolean } | Response => {
    const body = value as Record<string, unknown>;
    const poolId = parseStrictPoolId(body?.poolId);
    if (poolId === null) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    if (body?.withFiles !== undefined && typeof body.withFiles !== 'boolean') {
      return c.json({ error: 'withFiles must be a boolean', code: 'VALIDATION_ERROR' }, 400);
    }
    if (!Array.isArray(body?.accountIds) || body.accountIds.length === 0) {
      return c.json({ error: 'accountIds must be a non-empty array of account IDs', code: 'VALIDATION_ERROR' }, 400);
    }
    const accountIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of body.accountIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        return c.json({ error: 'Each accountId must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
      }
      const trimmed = rawId.trim();
      if (seen.has(trimmed)) {
        return c.json({ error: `Duplicate accountId '${trimmed}' in accountIds`, code: 'VALIDATION_ERROR' }, 400);
      }
      seen.add(trimmed);
      accountIds.push(trimmed);
    }
    return { accountIds, poolId, withFiles: body.withFiles === true };
  }
);

interface EvacuatePlanBody {
  removeAfter?: boolean;
  removeAfterEvacuate?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: string[];
}

interface EvacuateExecuteBody extends EvacuatePlanBody {
  wait?: boolean;
}

function parseEvacuationBody(
  value: unknown,
  c: Context,
  includeWait: boolean
): EvacuateExecuteBody | Response {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
  }
  const body = value as Record<string, unknown>;
  const removeAfterEvacuate = body.removeAfter === true || body.removeAfterEvacuate === true;
  const keepEnabled = body.keepEnabled === true;

  let targetAccountId: string | undefined;
  if (body.targetAccountId !== undefined && body.targetAccountId !== null) {
    if (typeof body.targetAccountId !== 'string' || !body.targetAccountId.trim()) {
      return c.json({ error: 'targetAccountId must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
    }
    targetAccountId = body.targetAccountId.trim();
  }

  let excludeAccountIds: string[] | undefined;
  if (body.excludeAccountIds !== undefined && body.excludeAccountIds !== null) {
    if (!Array.isArray(body.excludeAccountIds)) {
      return c.json(
        { error: 'excludeAccountIds must be an array of non-empty strings', code: 'VALIDATION_ERROR' },
        400
      );
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawId of body.excludeAccountIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        return c.json(
          { error: 'Each excludeAccountId must be a non-empty string', code: 'VALIDATION_ERROR' },
          400
        );
      }
      const trimmed = rawId.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        deduped.push(trimmed);
      }
    }
    if (deduped.length > 0) {
      excludeAccountIds = deduped;
    }
  }

  if (targetAccountId && excludeAccountIds?.includes(targetAccountId)) {
    return c.json(
      {
        error: `targetAccountId '${targetAccountId}' cannot be included in excludeAccountIds`,
        code: 'VALIDATION_ERROR',
      },
      400
    );
  }

  return {
    removeAfter: removeAfterEvacuate,
    removeAfterEvacuate,
    keepEnabled,
    ...(targetAccountId ? { targetAccountId } : {}),
    ...(excludeAccountIds ? { excludeAccountIds } : {}),
    ...(includeWait ? { wait: body.wait === true } : {}),
  };
}

function parseExcludeAccountIdsQuery(rawValues: string[] | undefined): string[] | undefined {
  if (!rawValues || rawValues.length === 0) {
    return undefined;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const rawValue of rawValues) {
    for (const segment of rawValue.split(',')) {
      const trimmed = segment.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped.length > 0 ? deduped : undefined;
}

const validateEvacuatePlan = validator(
  'json',
  (value, c): EvacuatePlanBody | Response => parseEvacuationBody(value, c, false)
);

const validateEvacuateExecute = validator(
  'json',
  (value, c): EvacuateExecuteBody | Response => parseEvacuationBody(value, c, true)
);

export interface AccountsRouterOptions {
  serveStatic?: boolean;
  onAuthCompleted?: (payload: AuthCompletedEvent) => void;
}

async function handleListAccounts(c: Context) {
  const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
  if (!parsedPool.ok) {
    return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
  }
  const list = await getAccountsList(parsedPool.poolId);
  return c.json({ accounts: list });
}

export function createAccountsRouter(options: AccountsRouterOptions = {}) {
  return new Hono()
  .get('/api/accounts', handleListAccounts)
  .get('/api/accounts/pool', handleListAccounts)
  .post(
    '/api/accounts/oauth/import',
    validator('json', (value, c): { filename: string; content: string; poolId?: number } | Response => {
      const body = value as Record<string, unknown>;
      if (typeof body?.filename !== 'string' || typeof body?.content !== 'string') {
        return c.json({ error: 'filename (string) and content (string) are required' }, 400);
      }
      const parsedPool = parseOptionalPoolId(body?.poolId);
      if (!parsedPool.ok) {
        return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
      }
      return {
        filename: body.filename,
        content: body.content,
        poolId: parsedPool.poolId,
      };
    }),
    async (c) => {
      const { filename, content, poolId = 1 } = c.req.valid('json');
      try {
        const result = await authPool.importCredentials(filename, content, poolId);
        if (!result.success) {
          return c.json({ error: result.error || 'Failed to import credentials' }, 400);
        }
        let resolvedPoolId = poolId;
        const filesIndexed = 0;
        const conflictsCount = 0;
        if (result.authorized && result.accountId) {
          const hydRes = await hydrateAccount(result.accountId, poolId);
          result.accountId = hydRes.accountId;
          resolvedPoolId = hydRes.poolId;
          if (!isSharePoolId(hydRes.poolId)) {
            startBackgroundJob('oauth_cold_sync', hydRes.accountId, () => runColdReconciliation(hydRes.accountId));
          }
        }
        return c.json(
          {
            ...result,
            poolId: resolvedPoolId,
            filesIndexed,
            conflictsCount,
          },
          201
        );
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }
  )
  .get(
    '/api/accounts/auth-url/:id',
    validator('query', (value): { redirect_uri?: string } => {
      return typeof value.redirect_uri === 'string' ? { redirect_uri: value.redirect_uri } : {};
    }),
    (c) => {
      const accountId = c.req.param('id');
      const { redirect_uri: redirectUri } = c.req.valid('query');
      const trimmedRedirectUri = redirectUri?.trim();
      const effectiveRedirectUri =
        trimmedRedirectUri && trimmedRedirectUri.length > 0
          ? trimmedRedirectUri
          : `${new URL(c.req.url).origin}/api/auth/callback`;
      try {
        const url = authPool.generateAuthUrl(accountId, effectiveRedirectUri);
        return c.json({ url });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }
  )
  .post('/api/accounts/hydrate/:id', async (c) => {
    const accountId = c.req.param('id');
    const parsedPool = parseOptionalPoolId(c.req.query('poolId'));
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR }, 400);
    }
    try {
      const result = await hydrateAccount(accountId, parsedPool.poolId);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  })
  .post('/api/accounts/:id/disable', async (c) => {
    const accountId = c.req.param('id');
    try {
      const result = await disableDriveAccount(accountId);
      return c.json(result);
    } catch (err) {
      return mapDomainErrorToResponse(c, err);
    }
  })
  .post('/api/accounts/:id/enable', async (c) => {
    const accountId = c.req.param('id');
    try {
      const result = await enableDriveAccount(accountId);
      return c.json(result);
    } catch (err) {
      return mapDomainErrorToResponse(c, err);
    }
  })
  .post('/api/accounts/:id/quota/refresh', async (c) => {
    const accountId = c.req.param('id');
    const existing = getAccountQuotaRow(accountId);

    if (!existing) {
      return c.json({ error: `Account '${accountId}' not found`, code: 'NOT_FOUND' }, 404);
    }

    if (!authPool.getRecord(accountId)?.authorized) {
      return c.json(
        { error: `Account '${accountId}' is not authorized`, code: 'AUTH_ERROR' },
        401
      );
    }

    try {
      const updatedUsage = await refreshAccountLiveQuota(accountId);
      if (updatedUsage === null) {
        if (!accountExists(accountId)) {
          return c.json({ error: `Account '${accountId}' not found`, code: 'NOT_FOUND' }, 404);
        }
        return c.json(
          { error: `Failed to refresh live quota for account '${accountId}'`, code: 'UPSTREAM_ERROR' },
          502
        );
      }
      invalidatePooledStorageOverview(existing.poolId);

      const refreshed = getAccountQuotaRow(accountId);
      if (!refreshed) {
        return c.json({ error: `Account '${accountId}' not found`, code: 'NOT_FOUND' }, 404);
      }

      const usableLimitBytes = calculateUsableLimit(refreshed.quotaLimitBytes);
      const headroomBytes = calculateHeadroom(refreshed.quotaLimitBytes, refreshed.quotaUsedBytes);

      return c.json({
        accountId: refreshed.id,
        email: refreshed.email,
        poolId: refreshed.poolId,
        quotaLimitBytes: refreshed.quotaLimitBytes,
        quotaUsedBytes: refreshed.quotaUsedBytes,
        usableLimitBytes,
        headroomBytes,
        syncState: refreshed.syncState,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err), code: 'UPSTREAM_ERROR' },
        502
      );
    }
  })
  .post('/api/accounts/pool/plan', validateBatchPoolMove, async (c) => {
    const { accountIds, poolId, withFiles } = c.req.valid('json');
    if (!withFiles) {
      return c.json({ error: 'Set withFiles to true to plan this move.', code: 'VALIDATION_ERROR' }, 400);
    }
    try {
      return c.json(await planAccountsPoolMove(accountIds, poolId));
    } catch (err) {
      return poolMoveError(c, err);
    }
  })
  .post('/api/accounts/:id/pool/plan', validatePoolMove, async (c) => {
    const { poolId, withFiles } = c.req.valid('json');
    if (!withFiles) {
      return c.json({ error: 'Set withFiles to true to plan this move.', code: 'VALIDATION_ERROR' }, 400);
    }
    try {
      return c.json(await planAccountPoolMove(c.req.param('id'), poolId));
    } catch (err) {
      return poolMoveError(c, err);
    }
  })
  .post(
    '/api/accounts/:id/pool',
    validatePoolMove,
    async (c) => {
      const accountId = c.req.param('id');
      const { poolId, withFiles } = c.req.valid('json');
      try {
        const result = withFiles
          ? await moveAccountWithFiles(accountId, poolId)
          : await switchAccountPool(accountId, poolId);
        return c.json(result);
      } catch (err) {
        return poolMoveError(c, err);
      }
    }
  )
  .post('/api/accounts/:id/evacuate/plan', validateEvacuatePlan, async (c) => {
    const accountId = c.req.param('id');
    const { removeAfterEvacuate = false, targetAccountId, keepEnabled = false, excludeAccountIds } =
      c.req.valid('json');

    try {
      const plan = await planAccountEvacuation(accountId, {
        removeAfterEvacuate,
        targetAccountId,
        keepEnabled,
        excludeAccountIds,
      });
      return c.json(plan, 200);
    } catch (err) {
      return mapDomainErrorToResponse(c, err);
    }
  })
  .post('/api/accounts/:id/evacuate', validateEvacuateExecute, async (c) => {
    const accountId = c.req.param('id');
    const body = c.req.valid('json');
    const wait =
      body.wait === true || c.req.query('wait') === 'true' || c.req.query('wait') === '1';

    try {
      const result = await startAccountEvacuation(accountId, {
        removeAfterEvacuate: body.removeAfterEvacuate === true,
        wait,
        targetAccountId: body.targetAccountId,
        keepEnabled: body.keepEnabled === true,
        excludeAccountIds: body.excludeAccountIds,
      });
      return c.json(result, result.queued ? 202 : 200);
    } catch (err) {
      if (err instanceof EvacuationInProgressError) {
        return c.json(
          { error: err.message, code: err.code, jobId: err.jobId },
          409
        );
      }
      return mapDomainErrorToResponse(c, err);
    }
  })
  .delete('/api/accounts/:id', async (c) => {
    const accountId = c.req.param('id');
    const wait = c.req.query('wait') === 'true' || c.req.query('wait') === '1';
    const excludeAccountIds = parseExcludeAccountIdsQuery(c.req.queries('excludeAccountIds'));

    try {
      const result = await startAccountEvacuation(accountId, {
        removeAfterEvacuate: true,
        wait,
        ...(excludeAccountIds ? { excludeAccountIds } : {}),
      });

      if (result.queued) {
        return c.json(
          {
            sourceAccountId: result.sourceAccountId,
            filesMoved: result.filesMoved,
            bytesMoved: result.bytesMoved,
            transfers: [],
            removed: false,
            queued: true,
            jobId: result.jobId,
            filesQueued: result.totalItems,
          },
          202
        );
      }

      return c.json(
        {
          sourceAccountId: result.sourceAccountId,
          status: result.status,
          filesMoved: result.filesMoved,
          failedItems: result.failedItems,
          bytesMoved: result.bytesMoved,
          transfers: [],
          removed: result.removed,
          queued: false,
          jobId: result.jobId,
          lastError: result.lastError ?? null,
        },
        200
      );
    } catch (err) {
      if (err instanceof EvacuationInProgressError) {
        return c.json(
          {
            error: err.message,
            code: err.code,
            jobId: err.jobId,
          },
          409
        );
      }
      return mapDomainErrorToResponse(c, err);
    }
  })
  .get('/api/auth/callback', async (c) => {
    const code = c.req.query('code');
    const accountId = c.req.query('state');

    if (!code || !accountId) {
      return c.text('Missing required OAuth parameters: code or state', 400);
    }

    try {
      const url = new URL(c.req.url);
      const redirectUri = `${url.origin}/api/auth/callback`;
      const { accountId: targetAccountId } = await authPool.handleCallback(accountId, code, redirectUri);

      const hydRes = await hydrateAccount(targetAccountId);
      const conflictsCount = 0;
      if (!isSharePoolId(hydRes.poolId)) {
        startBackgroundJob('oauth_cold_sync', hydRes.accountId, () => runColdReconciliation(hydRes.accountId));
      }

      const authEvent = recordAuthCompleted({
        account: hydRes.accountId,
        poolId: hydRes.poolId,
        conflicts: conflictsCount,
      });

      if (options.onAuthCompleted) {
        try {
          options.onAuthCompleted(authEvent);
        } catch (callbackErr) {
          console.warn(
            'onAuthCompleted listener error:',
            callbackErr instanceof Error ? callbackErr.message : String(callbackErr)
          );
        }
      }

      const envClientUrl = process.env.CLIENT_URL?.trim();
      const clientOrigin = envClientUrl
        ? envClientUrl
        : options.serveStatic
          ? url.origin
          : url.port === String(DEFAULT_SERVER_PORT)
            ? getDefaultWebDevUrl()
            : url.origin;
      return c.redirect(
        `${clientOrigin}/?auth=success&account=${encodeURIComponent(hydRes.accountId)}&poolId=${hydRes.poolId}&conflicts=${conflictsCount}&authGeneration=${authEvent.authGeneration}&authSeq=${authEvent.seq}`
      );
    } catch (err) {
      return c.text(`Authentication failed: ${err instanceof Error ? err.message : String(err)}`, 500);
    }
  });
}
