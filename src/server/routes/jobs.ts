import { Hono, type Context } from 'hono';
import { TSUBASA_INSTANCE_HEADER } from '../../shared/lanAccess.js';
import {
  cancelAccountEvacuationJob,
  resumeAccountEvacuationJob,
  listBackgroundJobs,
  cancelCrossPoolMoveJob,
  readTransferJobDiagnostics,
  resumeCrossPoolMoveJob,
  revokeJobShares,
  cancelImportDriveJob,
  resumeImportDriveJob,
  cancelUploadJob,
  pauseUploadJob,
  pauseImportDriveJob,
  isTransferAdmissionClosed,
  probeOrResumeUploadJob,
  type TrackedBackgroundJob,
  type TransferJobFailedItemSummary,
  type UploadOwnerOptions,
} from '../drive/index.js';
import {
  cancelGenericTransferJob,
  getPersistedTransferJobBasic,
  getPersistedTransferJobDetails,
  getPersistedTransferJobProgress,
  listPersistedTransferJobs,
  redactLocalPathsInError,
} from '../storage/transferJobs.js';
import { isBrowserRequest, isRemoteRequest } from '../lan.js';
import { getUploadInstanceId, isUploadInstanceActive } from './instance.js';
import { mapTransferError } from './shared.js';

const IMPORT_DRIVE_LOOPBACK_ERROR = {
  error: 'External Drive imports are available on desktop localhost only',
  code: 'LOOPBACK_ONLY',
} as const;

const INACTIVE_UPLOAD_OWNER_ERROR = {
  error: 'Inactive upload owner',
  code: 'INSTANCE_NOT_ACTIVE',
} as const;

function resolveUploadOwnerOptions(c: Context): UploadOwnerOptions | null {
  const ownerInstanceId = getUploadInstanceId(c);
  if (
    (isRemoteRequest(c) || Boolean(c.req.header(TSUBASA_INSTANCE_HEADER)) || isBrowserRequest(c)) &&
    !ownerInstanceId
  ) {
    return null;
  }
  return {
    ownerInstanceId,
    isOwnerInstanceActive: isUploadInstanceActive,
  };
}

function isBlockedRemoteImportJob(c: Context, kind: string): boolean {
  return kind === 'import_drive' && isRemoteRequest(c);
}

function sanitizeRemoteJobResult<
  T extends {
    lastError?: string | null;
    pauseReason?: string | null;
    failedItemDetails?: TransferJobFailedItemSummary[];
  },
>(c: Context, result: T): T {
  if (!isRemoteRequest(c)) {
    return result;
  }
  return {
    ...result,
    ...(result.lastError !== undefined ? { lastError: redactLocalPathsInError(result.lastError) } : {}),
    ...(result.pauseReason !== undefined
      ? { pauseReason: redactLocalPathsInError(result.pauseReason) }
      : {}),
    ...(result.failedItemDetails !== undefined
      ? {
          failedItemDetails: result.failedItemDetails.map((item) => ({
            ...item,
            lastError: redactLocalPathsInError(item.lastError),
          })),
        }
      : {}),
  };
}

function serializeBackgroundJob(bg: TrackedBackgroundJob, redactLocalPaths: boolean) {
  return {
    id: bg.id,
    kind: bg.kind,
    status: bg.status,
    source: 'memory' as const,
    poolId: null,
    sourcePoolId: null,
    accountId: bg.targetId,
    conflictPolicy: null,
    mode: null,
    totalItems: 0,
    completedItems: 0,
    failedItems: 0,
    skippedItems: 0,
    totalBytes: 0,
    transferredBytes: 0,
    pauseReason: null,
    lastError: redactLocalPaths ? redactLocalPathsInError(bg.error ?? null) : (bg.error ?? null),
    metadata: bg.result !== undefined ? { result: bg.result } : null,
    createdAt: bg.startedAt,
    updatedAt: bg.finishedAt ?? bg.startedAt,
    completedAt: bg.finishedAt,
  };
}

const router = new Hono()
  .get('/api/jobs', (c) => {
    const kindFilter = c.req.query('kind')?.trim() || undefined;
    const statusFilter = c.req.query('status')?.trim() || undefined;
    const rawLimit = c.req.query('limit');

    let limit = 100;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 500) {
        return c.json({ error: 'limit must be an integer between 1 and 500', code: 'VALIDATION_ERROR' }, 400);
      }
      limit = parsed;
    }

    const redactLocalPaths = isRemoteRequest(c);
    const persistedJobs = listPersistedTransferJobs({
      kind: kindFilter,
      status: statusFilter,
      limit,
      redactLocalPaths,
    });

    const liveColdSyncJobs = listBackgroundJobs()
      .filter((bg) => bg.kind === 'oauth_cold_sync')
      .filter((bg) => (!kindFilter || kindFilter === bg.kind) && (!statusFilter || statusFilter === bg.status))
      .map((bg) => serializeBackgroundJob(bg, redactLocalPaths));

    const jobs = [...liveColdSyncJobs, ...persistedJobs]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);

    return c.json({ jobs });
  })
  .use('/api/jobs/:id', async (c, next) => {
    const jobId = c.req.param('id');
    const redactLocalPaths = isRemoteRequest(c);
    const summary = [c.req.query('summary'), c.req.query('summaryOnly')]
      .some((value) => value === '1' || value === 'true');
    if (c.req.method === 'GET' && summary) {
      const progress = getPersistedTransferJobProgress(jobId, { redactLocalPaths });
      if (progress) return c.json(progress, 200);
      const live = listBackgroundJobs().find((bg) => bg.id === jobId);
      if (live) return c.json({ job: serializeBackgroundJob(live, redactLocalPaths), activeShareCount: 0 }, 200);
      return c.json({ error: `Job '${jobId}' not found`, code: 'NOT_FOUND' }, 404);
    }
    await next();
  })
  .get('/api/jobs/:id', (c) => {
    const jobId = c.req.param('id');
    const redactLocalPaths = isRemoteRequest(c);
    const itemStatusFilter = c.req.query('itemStatus')?.trim() || undefined;
    const rawItemsLimit = c.req.query('itemsLimit');
    const rawItemsOffset = c.req.query('itemsOffset');

    let itemsLimit = 100;
    if (rawItemsLimit !== undefined && rawItemsLimit !== '') {
      const parsed = Number(rawItemsLimit);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 500) {
        return c.json({ error: 'itemsLimit must be an integer between 0 and 500', code: 'VALIDATION_ERROR' }, 400);
      }
      itemsLimit = parsed;
    }

    let itemsOffset = 0;
    if (rawItemsOffset !== undefined && rawItemsOffset !== '') {
      const parsed = Number(rawItemsOffset);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return c.json({ error: 'itemsOffset must be a non-negative integer', code: 'VALIDATION_ERROR' }, 400);
      }
      itemsOffset = parsed;
    }

    const details = getPersistedTransferJobDetails(jobId, {
      itemStatus: itemStatusFilter,
      itemsLimit,
      itemsOffset,
      redactLocalPaths,
    });

    if (details) {
      const failedLimit = itemsLimit === 0 || (itemStatusFilter === 'failed' && rawItemsLimit !== undefined)
        ? itemsLimit : 50;
      const diagnostics = readTransferJobDiagnostics(jobId, failedLimit, { redactLocalPaths });

      return c.json({
        job: details.job,
        itemSummary: details.itemSummary,
        activeShareCount: details.activeShareCount,
        itemsPagination: details.itemsPagination,
        targetAccountSummary: diagnostics.targetAccountSummary,
        failedItems: diagnostics.failedItems,
        failedItemsTotal: diagnostics.failedItemsTotal,
        items: details.items,
      });
    }

    const liveBg = listBackgroundJobs().find((bg) => bg.id === jobId);
    if (liveBg) {
      return c.json({
        job: serializeBackgroundJob(liveBg, redactLocalPaths),
        itemSummary: {},
        activeShareCount: 0,
        itemsPagination: {
          limit: itemsLimit,
          offset: itemsOffset,
          total: 0,
          returned: 0,
          truncated: false,
        },
        targetAccountSummary: [],
        failedItems: [],
        failedItemsTotal: 0,
        items: [],
      });
    }

    return c.json({ error: `Job '${jobId}' not found`, code: 'NOT_FOUND' }, 404);
  })
  .post('/api/jobs/:id/pause', async (c) => {
    const jobId = c.req.param('id');
    const job = getPersistedTransferJobBasic(jobId) ?? listBackgroundJobs().find((bg) => bg.id === jobId);
    if (!job) {
      return c.json({ error: `Job '${jobId}' not found`, code: 'NOT_FOUND' }, 404);
    }
    if (job.kind === 'import_drive') {
      if (isBlockedRemoteImportJob(c, job.kind)) return c.json(IMPORT_DRIVE_LOOPBACK_ERROR, 403);
      try {
        return c.json(await pauseImportDriveJob(jobId), 200);
      } catch (err) {
        return mapTransferError(c, err, { sourceImport: true });
      }
    }
    if (job.kind !== 'upload') {
      return c.json({ error: `Job '${jobId}' (${job.kind}) cannot be paused`, code: 'JOB_NOT_PAUSABLE' }, 409);
    }

    const owner = resolveUploadOwnerOptions(c);
    if (!owner) {
      return c.json(INACTIVE_UPLOAD_OWNER_ERROR, 409);
    }

    try {
      return c.json(sanitizeRemoteJobResult(c, await pauseUploadJob(jobId, 'USER_PAUSED', owner)), 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .post('/api/jobs/:id/cancel', async (c) => {
    const jobId = c.req.param('id');
    const row = getPersistedTransferJobBasic(jobId);

    if (!row) {
      const liveBg = listBackgroundJobs().find((bg) => bg.id === jobId);
      if (liveBg) {
        return c.json(
          { error: `In-memory job '${jobId}' (${liveBg.kind}) cannot be cancelled`, code: 'JOB_NOT_CANCELLABLE' },
          409
        );
      }
      return c.json({ error: `Job '${jobId}' not found`, code: 'NOT_FOUND' }, 404);
    }

    try {
      if (row.kind === 'upload') {
        const owner = resolveUploadOwnerOptions(c);
        if (!owner) {
          return c.json(INACTIVE_UPLOAD_OWNER_ERROR, 409);
        }
        const result = await cancelUploadJob(jobId, owner);
        return c.json(result, 200);
      }
      if (row.kind === 'cross_pool_move' || row.kind === 'cross_pool_copy') {
        const result = await cancelCrossPoolMoveJob(jobId);
        return c.json(sanitizeRemoteJobResult(c, result), 200);
      }
      if (row.kind === 'account_evacuate') {
        const result = await cancelAccountEvacuationJob(jobId);
        return c.json(sanitizeRemoteJobResult(c, result), 200);
      }
      if (row.kind === 'import_drive') {
        if (isBlockedRemoteImportJob(c, row.kind)) {
          return c.json(IMPORT_DRIVE_LOOPBACK_ERROR, 403);
        }
        const result = await cancelImportDriveJob(jobId);
        return c.json(result, 200);
      }

      const shareRevoke = await revokeJobShares(jobId);
      cancelGenericTransferJob(jobId);

      return c.json({ jobId, status: 'cancelled', ...shareRevoke }, 200);
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: row.kind === 'import_drive' });
    }
  })
  .post('/api/jobs/:id/resume', async (c) => {
    if (isTransferAdmissionClosed()) {
      return c.json({ error: 'Server is shutting down', code: 'SERVER_SHUTTING_DOWN' }, 503);
    }
    const jobId = c.req.param('id');
    let body: Record<string, unknown> = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as Record<string, unknown>;
      }
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    const row = getPersistedTransferJobBasic(jobId);
    if (!row) {
      return c.json({ error: `Job '${jobId}' not found`, code: 'NOT_FOUND' }, 404);
    }

    const wait = body.wait === true;

    try {
      if (row.kind === 'upload') {
        const owner = resolveUploadOwnerOptions(c);
        if (!owner) {
          return c.json(INACTIVE_UPLOAD_OWNER_ERROR, 409);
        }
        const result = await probeOrResumeUploadJob(jobId, {
          sizeBytes: typeof body.sizeBytes === 'number' ? body.sizeBytes : undefined,
          mtimeMs: typeof body.mtimeMs === 'number' ? body.mtimeMs : undefined,
          localMd5: typeof body.localMd5 === 'string' ? body.localMd5 : undefined,
          ...owner,
        });
        return c.json(result, 200);
      }
      if (row.kind === 'cross_pool_move' || row.kind === 'cross_pool_copy') {
        const result = await resumeCrossPoolMoveJob(jobId, wait);
        return c.json(sanitizeRemoteJobResult(c, result), result.queued ? 202 : 200);
      }
      if (row.kind === 'account_evacuate') {
        const result = await resumeAccountEvacuationJob(jobId, wait);
        return c.json(sanitizeRemoteJobResult(c, result), result.queued ? 202 : 200);
      }
      if (row.kind === 'import_drive') {
        if (isBlockedRemoteImportJob(c, row.kind)) {
          return c.json(IMPORT_DRIVE_LOOPBACK_ERROR, 403);
        }
        const result = await resumeImportDriveJob(jobId, { wait, interactive: false });
        return c.json(result, wait ? 200 : 202);
      }

      return c.json(
        {
          error: `Resume for job kind '${row.kind}' is not available yet`,
          code: 'VALIDATION_ERROR',
        },
        400
      );
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: row.kind === 'import_drive' });
    }
  });

export default router;
