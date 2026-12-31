import { Hono, type Context, type Env, type MiddlewareHandler } from 'hono';
import { validator } from 'hono/validator';
import { bodyLimit } from 'hono/body-limit';
import { MAX_OAUTH_IMPORT_BYTES } from '../../shared/lanAccess.js';
import type { AuthCompletedEvent } from '../../shared/desktop.js';
import {
  parseCredentialOnlyPoolIdQuery,
  parseEvacuationRequestBody,
  parseExcludeAccountIdsQuery,
  type EvacuateExecuteBody,
  type EvacuatePlanBody,
  type EvacuationParamParseResult,
} from '../../shared/evacuationParams.js';
import {
  authPool,
  InvalidOAuthStateError,
  AccountHasActiveSharesError,
  CredentialOnlyPreconditionError,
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
import { isRemoteRequest } from '../lan.js';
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

function createEvacuationBodyMiddleware<T extends EvacuatePlanBody>(
  parse: (value: unknown) => EvacuationParamParseResult<T>
): MiddlewareHandler<Env, string, { in: { json: T }; out: { json: T } }> {
  return async (c, next) => {
    const rawText = await c.req.text();
    let rawValue: unknown = {};
    if (rawText.trim()) {
      try {
        rawValue = JSON.parse(rawText);
      } catch (err) {
        if (err instanceof SyntaxError) {
          return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
        }
        throw err;
      }
    }
    const parsed = parse(rawValue);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, code: 'VALIDATION_ERROR' }, 400);
    }
    c.req.addValidatedData('json', parsed.value);
    await next();
  };
}

const validateEvacuatePlan = createEvacuationBodyMiddleware<EvacuatePlanBody>((value) =>
  parseEvacuationRequestBody(value, false)
);

const validateEvacuateExecute = createEvacuationBodyMiddleware<EvacuateExecuteBody>((value) =>
  parseEvacuationRequestBody(value, true)
);

const validateDeleteAccountQuery: MiddlewareHandler<
  Env,
  string,
  {
    in: {
      query?: {
        credentialOnlyPoolId?: string;
        excludeAccountIds?: string | string[];
        wait?: string;
      };
    };
    out: {
      query: {
        wait: boolean;
        excludeAccountIds?: string[];
        credentialOnlyPoolId?: number;
      };
    };
  }
> = async (c, next) => {
  const wait = c.req.query('wait') === 'true' || c.req.query('wait') === '1';
  const excludeAccountIds = parseExcludeAccountIdsQuery(c.req.queries('excludeAccountIds'));
  const credentialOnlyPoolId = parseCredentialOnlyPoolIdQuery(c.req.queries('credentialOnlyPoolId'));
  if (!credentialOnlyPoolId.ok) {
    return c.json({ error: credentialOnlyPoolId.error, code: 'VALIDATION_ERROR' }, 400);
  }
  c.req.addValidatedData('query', {
    wait,
    ...(excludeAccountIds ? { excludeAccountIds } : {}),
    ...(credentialOnlyPoolId.value !== undefined
      ? { credentialOnlyPoolId: credentialOnlyPoolId.value }
      : {}),
  });
  await next();
};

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
  if (isRemoteRequest(c)) {
    for (const account of list) account.sourceFile = '';
  }
  return c.json({ accounts: list });
}

export function createAccountsRouter(options: AccountsRouterOptions = {}) {
  return new Hono()
  .get('/api/accounts', handleListAccounts)
  .get('/api/accounts/pool', handleListAccounts)
  .post(
    '/api/accounts/oauth/import',
    bodyLimit({
      maxSize: MAX_OAUTH_IMPORT_BYTES,
      onError: (c) => c.json({ error: 'OAuth import exceeds 64 KiB', code: 'PAYLOAD_TOO_LARGE' }, 413),
    }),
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
        return c.json(authPool.generateAuthUrl(accountId, effectiveRedirectUri));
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
      if (err instanceof AccountHasActiveSharesError) {
        return c.json(
          { error: err.message, code: err.code, activeShareCount: err.activeShareCount },
          409
        );
      }
      if (err instanceof EvacuationInProgressError) {
        return c.json(
          { error: err.message, code: err.code, jobId: err.jobId },
          409
        );
      }
      return mapDomainErrorToResponse(c, err);
    }
  })
  .delete('/api/accounts/:id', validateDeleteAccountQuery, async (c) => {
    const accountId = c.req.param('id');
    const { wait, excludeAccountIds, credentialOnlyPoolId } = c.req.valid('query');

    try {
      const result = await startAccountEvacuation(accountId, {
        removeAfterEvacuate: true,
        wait,
        ...(excludeAccountIds ? { excludeAccountIds } : {}),
        ...(credentialOnlyPoolId !== undefined ? { credentialOnlyPoolId } : {}),
      });

      if (result.queued) {
        return c.json(
          {
            sourceAccountId: result.sourceAccountId,
            phase: result.phase,
            errorCode: result.errorCode,
            activeShareCount: result.activeShareCount,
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
          phase: result.phase,
          errorCode: result.errorCode,
          activeShareCount: result.activeShareCount,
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
      if (err instanceof AccountHasActiveSharesError) {
        return c.json(
          {
            error: err.message,
            code: err.code,
            activeShareCount: err.activeShareCount,
          },
          409
        );
      }
      if (err instanceof CredentialOnlyPreconditionError) {
        return c.json(
          {
            error: err.message,
            code: err.code,
          },
          409
        );
      }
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
    const state = c.req.query('state');
    const accountId = state && authPool.getPendingAccountId(state);

    if (!code || !accountId || !state) {
      return c.json({ error: 'Invalid authorization code or state', code: 'INVALID_OAUTH_STATE' }, 400);
    }

    try {
      const url = new URL(c.req.url);
      const redirectUri = `${url.origin}/api/auth/callback`;
      const { accountId: targetAccountId } = await authPool.handleCallback(accountId, code, redirectUri, state);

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
      if (err instanceof InvalidOAuthStateError) return c.json({ error: err.message, code: 'INVALID_OAUTH_STATE' }, 400);
      return c.text('Authentication failed', 500);
    }
  });
}
