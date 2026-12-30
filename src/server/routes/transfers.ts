import { Hono } from 'hono';
import {
  planCrossPoolMove,
  startCrossPoolMove,
  type CrossPoolMoveTarget,
  planImportDrive,
  startImportDrive,
  type ImportDriveConflictMode,
  type ImportDriveMode,
  clearSourceTokens,
  listCachedSourceTokens,
  startSourceAuthSession,
  getSourceAuthSessionStatus,
  completeSourceAuthSession,
  isTransferAdmissionClosed,
  initChunkedResumableUpload,
  probeOrResumeUploadJob,
  uploadResumableChunk,
  type ResumableUploadConflictMode,
  type MoveConflictMode,
  isSharePoolId,
} from '../drive/index.js';
import {
  planDryRunUpload,
  type UploadPlanCandidateItem,
  type UploadPlanConflictPolicy,
} from '../storage/uploadPlan.js';
import { isBrowserRequest, isRemoteRequest } from '../lan.js';
import { getUploadInstanceId, isUploadInstanceActive } from './instance.js';
import {
  INVALID_POOL_ID_ERROR,
  mapTransferError,
  MOVE_CONFLICT_MODES,
  parseConflictMode,
  parseOptionalPoolId,
  parseStrictPoolId,
  sharePoolReadOnlyError,
} from './shared.js';

const RESUMABLE_CONFLICT_MODES: readonly ResumableUploadConflictMode[] = [
  'reject',
  'replace',
  'keep_both',
  'skip',
];

const IMPORT_DRIVE_MODES: readonly ImportDriveMode[] = ['copy', 'stream'];
const IMPORT_CONFLICT_MODES: readonly ImportDriveConflictMode[] = [
  'skip',
  'reject',
  'replace',
  'keep_both',
];

const router = new Hono()
  .post('/api/transfers/upload/plan', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedPool = parseOptionalPoolId(body.poolId);
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const poolId = parsedPool.poolId ?? 1;
    if (isSharePoolId(poolId)) {
      return c.json(sharePoolReadOnlyError('Uploading directly to Share Pool is disabled'), 403);
    }

    const parsedDefaultConflict = parseConflictMode(
      body.conflictMode ?? body.conflict ?? body.defaultConflict,
      RESUMABLE_CONFLICT_MODES,
      'Invalid conflict policy: must be reject, replace, keep_both, or skip'
    );
    if (!parsedDefaultConflict.ok) {
      return c.json({ error: parsedDefaultConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    if (!Array.isArray(body.items)) {
      return c.json({ error: 'items (array) is required', code: 'VALIDATION_ERROR' }, 400);
    }

    const candidateItems: UploadPlanCandidateItem[] = [];
    for (const raw of body.items) {
      if (!raw || typeof raw !== 'object') {
        return c.json({ error: 'Each item must be an object', code: 'VALIDATION_ERROR' }, 400);
      }
      const rec = raw as Record<string, unknown>;
      if (typeof rec.virtualPath !== 'string' || typeof rec.sizeBytes !== 'number') {
        return c.json(
          { error: 'Each item requires virtualPath (string) and sizeBytes (number)', code: 'VALIDATION_ERROR' },
          400
        );
      }
      const itemConflict = parseConflictMode(
        rec.conflict,
        RESUMABLE_CONFLICT_MODES,
        'Invalid item conflict policy: must be reject, replace, keep_both, or skip'
      );
      if (!itemConflict.ok) {
        return c.json({ error: itemConflict.error, code: 'VALIDATION_ERROR' }, 400);
      }
      candidateItems.push({
        relativePath: typeof rec.relativePath === 'string' ? rec.relativePath : rec.virtualPath,
        virtualPath: rec.virtualPath,
        sizeBytes: rec.sizeBytes,
        conflict: itemConflict.value as UploadPlanConflictPolicy | undefined,
      });
    }

    try {
      const summary = await planDryRunUpload(poolId, candidateItems, {
        defaultConflict: parsedDefaultConflict.value as UploadPlanConflictPolicy | undefined,
      });
      return c.json(summary, 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .post('/api/transfers/upload', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    if (typeof body?.virtualPath !== 'string' || typeof body?.sizeBytes !== 'number') {
      return c.json(
        { error: 'virtualPath (string) and sizeBytes (number) are required', code: 'VALIDATION_ERROR' },
        400
      );
    }

    const parsedPool = parseOptionalPoolId(body.poolId);
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedConflict = parseConflictMode(
      body.conflictMode ?? body.conflict,
      RESUMABLE_CONFLICT_MODES,
      'Invalid conflictMode: must be reject, replace, keep_both, or skip'
    );
    if (!parsedConflict.ok) {
      return c.json({ error: parsedConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    if (body?.localPath !== undefined && (isRemoteRequest(c) || isBrowserRequest(c))) {
      return c.json(
        {
          error: 'Local file paths are only accepted from native local CLI requests',
          code: 'LOOPBACK_ONLY',
        },
        403
      );
    }

    const chunkSizeBytes =
      typeof body.chunkSizeBytes === 'number' ? body.chunkSizeBytes : undefined;
    const mtimeMs = typeof body.mtimeMs === 'number' ? body.mtimeMs : undefined;

    try {
      const ownerInstanceId = getUploadInstanceId(c);
      const result = await initChunkedResumableUpload({
        virtualPath: body.virtualPath,
        sizeBytes: body.sizeBytes,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        poolId: parsedPool.poolId,
        targetAccountId:
          typeof body.targetAccountId === 'string'
            ? body.targetAccountId
            : typeof body.accountId === 'string'
              ? body.accountId
              : undefined,
        localPath: typeof body.localPath === 'string' ? body.localPath : undefined,
        mtimeMs,
        chunkSizeBytes,
        conflictMode: parsedConflict.value,
        expectedMd5:
          typeof body.expectedMd5 === 'string'
            ? body.expectedMd5
            : typeof body.hash === 'string'
              ? body.hash
              : undefined,
        signal: c.req.raw.signal,
        ownerInstanceId,
        isOwnerInstanceActive: isUploadInstanceActive,
      });

      return c.json(result, result.skipped ? 200 : 201);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .get('/api/transfers/:jobId/probe', async (c) => {
    const jobId = c.req.param('jobId');
    const rawSize = c.req.query('sizeBytes');
    const rawMtime = c.req.query('mtimeMs');
    const localMd5 = c.req.query('localMd5') || undefined;

    const sizeBytes = rawSize !== undefined && rawSize !== '' ? Number(rawSize) : undefined;
    const mtimeMs = rawMtime !== undefined && rawMtime !== '' ? Number(rawMtime) : undefined;

    if (sizeBytes !== undefined && (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)) {
      return c.json({ error: 'sizeBytes must be a non-negative integer', code: 'VALIDATION_ERROR' }, 400);
    }
    if (mtimeMs !== undefined && !Number.isFinite(mtimeMs)) {
      return c.json({ error: 'mtimeMs must be a finite number', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const ownerInstanceId = getUploadInstanceId(c);
      const result = await probeOrResumeUploadJob(jobId, {
        sizeBytes,
        mtimeMs,
        localMd5,
        ownerInstanceId,
        isOwnerInstanceActive: isUploadInstanceActive,
      });
      return c.json(result, 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .put('/api/transfers/:jobId/chunk', async (c) => {
    const jobId = c.req.param('jobId');
    const contentRangeHeader = c.req.header('content-range');
    const localMd5Header = c.req.header('x-tsubasa-local-md5') ?? c.req.header('x-file-hash') ?? null;

    try {
      const ownerInstanceId = getUploadInstanceId(c);
      const result = await uploadResumableChunk({
        jobId,
        contentRangeHeader,
        localMd5Header,
        bodyStream: c.req.raw.body ?? null,
        signal: c.req.raw.signal,
        ownerInstanceId,
        isOwnerInstanceActive: isUploadInstanceActive,
      });
      return c.json(result, 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .post('/api/transfers/cross-pool-move/plan', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    const sourcePoolId = parseStrictPoolId(body?.sourcePoolId);
    const destPoolId = parseStrictPoolId(body?.destPoolId);
    if (sourcePoolId === null || destPoolId === null) {
      return c.json(
        { error: 'sourcePoolId and destPoolId must be positive integers', code: 'VALIDATION_ERROR' },
        400
      );
    }

    if (!Array.isArray(body?.items) || body.items.length === 0) {
      return c.json({ error: 'items (non-empty array) is required', code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedItems: CrossPoolMoveTarget[] = [];
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object') {
        return c.json({ error: 'Each item must be an object with id or path', code: 'VALIDATION_ERROR' }, 400);
      }
      const rec = rawItem as Record<string, unknown>;
      const kind = rec.kind === 'file' || rec.kind === 'folder' ? rec.kind : undefined;
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
      const itemPath = typeof rec.path === 'string' && rec.path.trim() ? rec.path.trim() : undefined;
      if (!id && !itemPath) {
        return c.json({ error: 'Each item must specify id or path', code: 'VALIDATION_ERROR' }, 400);
      }
      parsedItems.push({ kind, id, path: itemPath });
    }

    const parsedConflict = parseConflictMode(
      body.conflictMode ?? body.conflict,
      MOVE_CONFLICT_MODES,
      'Invalid conflictMode: must be reject, skip, keep_both, or overwrite'
    );
    if (!parsedConflict.ok) {
      return c.json({ error: parsedConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const plan = await planCrossPoolMove({
        sourcePoolId,
        destPoolId,
        items: parsedItems,
        destDir: typeof body.destDir === 'string' ? body.destDir : undefined,
        destPath: typeof body.destPath === 'string' ? body.destPath : undefined,
        conflictMode: (parsedConflict.value as MoveConflictMode | undefined) ?? 'reject',
      });
      return c.json(plan, 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .post('/api/transfers/cross-pool-move', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    const sourcePoolId = parseStrictPoolId(body?.sourcePoolId);
    const destPoolId = parseStrictPoolId(body?.destPoolId);
    if (sourcePoolId === null || destPoolId === null) {
      return c.json(
        { error: 'sourcePoolId and destPoolId must be positive integers', code: 'VALIDATION_ERROR' },
        400
      );
    }

    if (!Array.isArray(body?.items) || body.items.length === 0) {
      return c.json({ error: 'items (non-empty array) is required', code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedItems: CrossPoolMoveTarget[] = [];
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object') {
        return c.json({ error: 'Each item must be an object with id or path', code: 'VALIDATION_ERROR' }, 400);
      }
      const rec = rawItem as Record<string, unknown>;
      const kind = rec.kind === 'file' || rec.kind === 'folder' ? rec.kind : undefined;
      const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
      const itemPath = typeof rec.path === 'string' && rec.path.trim() ? rec.path.trim() : undefined;
      if (!id && !itemPath) {
        return c.json({ error: 'Each item must specify id or path', code: 'VALIDATION_ERROR' }, 400);
      }
      parsedItems.push({ kind, id, path: itemPath });
    }

    const parsedConflict = parseConflictMode(
      body.conflictMode ?? body.conflict,
      MOVE_CONFLICT_MODES,
      'Invalid conflictMode: must be reject, skip, keep_both, or overwrite'
    );
    if (!parsedConflict.ok) {
      return c.json({ error: parsedConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const result = await startCrossPoolMove({
        sourcePoolId,
        destPoolId,
        items: parsedItems,
        destDir: typeof body.destDir === 'string' ? body.destDir : undefined,
        destPath: typeof body.destPath === 'string' ? body.destPath : undefined,
        conflictMode: (parsedConflict.value as MoveConflictMode | undefined) ?? 'reject',
        wait: typeof body.wait === 'boolean' ? body.wait : undefined,
      });
      return c.json(result, result.queued ? 202 : 200);
    } catch (err) {
      return mapTransferError(c, err);
    }
  })
  .post('/api/transfers/source-auth/start', async (c) => {
    if (isTransferAdmissionClosed()) {
      return c.json({ error: 'Server is shutting down', code: 'SERVER_SHUTTING_DOWN' }, 503);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || !('sourceAuthPath' in body) ||
      typeof body.sourceAuthPath !== 'string' || !body.sourceAuthPath.trim()) {
      return c.json({ error: 'sourceAuthPath must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
    }
    const mode = 'mode' in body ? body.mode : 'copy';
    if (mode !== 'copy' && mode !== 'stream') {
      return c.json({ error: 'mode must be copy or stream', code: 'VALIDATION_ERROR' }, 400);
    }
    const timeoutMs = 'timeoutMs' in body ? body.timeoutMs : undefined;
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
      return c.json({ error: 'timeoutMs must be a positive integer', code: 'VALIDATION_ERROR' }, 400);
    }
    try {
      return c.json(await startSourceAuthSession({
        credPath: body.sourceAuthPath.trim(),
        scopeMode: mode === 'stream' ? 'drive.readonly' : 'drive',
        timeoutMs,
      }), 200);
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: true });
    }
  })
  .get('/api/transfers/source-auth/:sessionId', (c) => {
    const status = getSourceAuthSessionStatus(c.req.param('sessionId'));
    if (!status) {
      return c.json({ error: 'Source authorization session not found', code: 'NOT_FOUND' }, 404);
    }
    return c.json(status, 200);
  })
  .post('/api/transfers/source-auth/:sessionId/complete', async (c) => {
    if (isTransferAdmissionClosed()) {
      return c.json({ error: 'Server is shutting down', code: 'SERVER_SHUTTING_DOWN' }, 503);
    }
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || !('codeOrUrl' in body) ||
      typeof body.codeOrUrl !== 'string' || !body.codeOrUrl.trim()) {
      return c.json({ error: 'codeOrUrl must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
    }
    if (!getSourceAuthSessionStatus(c.req.param('sessionId'))) {
      return c.json({ error: 'Source authorization session not found', code: 'NOT_FOUND' }, 404);
    }
    try {
      return c.json(await completeSourceAuthSession(c.req.param('sessionId'), body.codeOrUrl.trim()), 200);
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: true });
    }
  })
  .post('/api/transfers/import-drive/plan', async (c) => {
    if (isTransferAdmissionClosed()) {
      return c.json({ error: 'Server is shutting down', code: 'SERVER_SHUTTING_DOWN' }, 503);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    if (body?.itemsLimit !== undefined && (typeof body.itemsLimit !== 'number' ||
      !Number.isSafeInteger(body.itemsLimit) || body.itemsLimit < 0)) {
      return c.json({ error: 'itemsLimit must be a non-negative integer', code: 'VALIDATION_ERROR' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Request body must be an object', code: 'VALIDATION_ERROR' }, 400);
    }
    const folderIdOrUrl =
      typeof body.folderIdOrUrl === 'string'
        ? body.folderIdOrUrl.trim()
        : typeof body.source === 'string'
          ? body.source.trim()
          : '';
    const sourceAuthPath =
      typeof body.sourceAuthPath === 'string'
        ? body.sourceAuthPath.trim()
        : typeof body.sourceAuth === 'string'
          ? body.sourceAuth.trim()
          : '';

    if (!folderIdOrUrl || !sourceAuthPath) {
      return c.json(
        { error: 'folderIdOrUrl and sourceAuthPath are required', code: 'VALIDATION_ERROR' },
        400
      );
    }

    const parsedPool = parseOptionalPoolId(body.poolId);
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const poolId = parsedPool.poolId ?? 1;
    if (isSharePoolId(poolId)) {
      return c.json(sharePoolReadOnlyError('Importing directly into Share Pool is disabled'), 403);
    }

    const parsedMode = parseConflictMode(
      body.mode,
      IMPORT_DRIVE_MODES,
      'Invalid mode: must be copy or stream'
    );
    if (!parsedMode.ok) {
      return c.json({ error: parsedMode.error, code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedConflict = parseConflictMode(
      body.conflictMode ?? body.conflict,
      IMPORT_CONFLICT_MODES,
      'Invalid conflictMode: must be skip, reject, replace, or keep_both'
    );
    if (!parsedConflict.ok) {
      return c.json({ error: parsedConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const summary = await planImportDrive({
        interactive: false,
        signal: c.req.raw.signal,
        itemsLimit: typeof body.itemsLimit === 'number' ? body.itemsLimit : undefined,
        folderIdOrUrl,
        destPath: typeof body.destPath === 'string' ? body.destPath : undefined,
        poolId,
        sourceAuthPath,
        mode: parsedMode.value,
        conflictMode: parsedConflict.value,
        noBrowser: body.noBrowser === true,
      });
      return c.json(summary, 200);
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: true });
    }
  })
  .post('/api/transfers/import-drive', async (c) => {
    if (isTransferAdmissionClosed()) {
      return c.json({ error: 'Server is shutting down', code: 'SERVER_SHUTTING_DOWN' }, 503);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'Invalid JSON request body', code: 'VALIDATION_ERROR' }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'Request body must be an object', code: 'VALIDATION_ERROR' }, 400);
    }
    const folderIdOrUrl =
      typeof body.folderIdOrUrl === 'string'
        ? body.folderIdOrUrl.trim()
        : typeof body.source === 'string'
          ? body.source.trim()
          : '';
    const sourceAuthPath =
      typeof body.sourceAuthPath === 'string'
        ? body.sourceAuthPath.trim()
        : typeof body.sourceAuth === 'string'
          ? body.sourceAuth.trim()
          : '';

    if (!folderIdOrUrl || !sourceAuthPath) {
      return c.json(
        { error: 'folderIdOrUrl and sourceAuthPath are required', code: 'VALIDATION_ERROR' },
        400
      );
    }

    const parsedPool = parseOptionalPoolId(body.poolId);
    if (!parsedPool.ok) {
      return c.json({ error: INVALID_POOL_ID_ERROR, code: 'VALIDATION_ERROR' }, 400);
    }
    const poolId = parsedPool.poolId ?? 1;
    if (isSharePoolId(poolId)) {
      return c.json(sharePoolReadOnlyError('Importing directly into Share Pool is disabled'), 403);
    }

    const parsedMode = parseConflictMode(
      body.mode,
      IMPORT_DRIVE_MODES,
      'Invalid mode: must be copy or stream'
    );
    if (!parsedMode.ok) {
      return c.json({ error: parsedMode.error, code: 'VALIDATION_ERROR' }, 400);
    }

    const parsedConflict = parseConflictMode(
      body.conflictMode ?? body.conflict,
      IMPORT_CONFLICT_MODES,
      'Invalid conflictMode: must be skip, reject, replace, or keep_both'
    );
    if (!parsedConflict.ok) {
      return c.json({ error: parsedConflict.error, code: 'VALIDATION_ERROR' }, 400);
    }

    const wait = body.detach === true ? false : body.wait !== false;
    const idempotencyKey = body.idempotencyKey === undefined ? c.req.header('Idempotency-Key') : body.idempotencyKey;
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim())) {
      return c.json({ error: 'idempotencyKey must be a non-empty string', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      const result = await startImportDrive({
        interactive: false,
        signal: wait ? c.req.raw.signal : undefined,
        idempotencyKey,
        folderIdOrUrl,
        destPath: typeof body.destPath === 'string' ? body.destPath : undefined,
        poolId,
        sourceAuthPath,
        mode: parsedMode.value,
        conflictMode: parsedConflict.value,
        noBrowser: body.noBrowser === true,
        wait,
      });
      return c.json(result, wait ? 200 : 202);
    } catch (err) {
      return mapTransferError(c, err, { sourceImport: true });
    }
  })
  .get('/api/transfers/source-tokens', (c) => {
    const tokens = listCachedSourceTokens();
    return c.json({ tokens });
  })
  .delete('/api/transfers/source-tokens', (c) => {
    const cacheKey = c.req.query('cacheKey')?.trim() || undefined;
    const emailFilter = c.req.query('email')?.trim().toLowerCase() || undefined;
    const clientId = c.req.query('clientId')?.trim() || undefined;

    if (emailFilter) {
      const matching = listCachedSourceTokens().filter(
        (t) =>
          (t.email?.toLowerCase() === emailFilter) &&
          (!cacheKey || t.cacheKey === cacheKey) &&
          (!clientId || t.clientId === clientId)
      );
      let removedCount = 0;
      const deletedKeys: string[] = [];
      for (const token of matching) {
        const res = clearSourceTokens({ cacheKey: token.cacheKey });
        removedCount += res.deletedCount;
        deletedKeys.push(...res.deletedKeys);
      }
      return c.json({ removedCount, deletedKeys });
    }

    const res = clearSourceTokens({ cacheKey, clientId });
    return c.json({ removedCount: res.deletedCount, deletedKeys: res.deletedKeys });
  });

export default router;
