import { getParentDir, normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoFileRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  formatDemoFolderId,
  generateDemoId,
  getDemoBaseName,
  getDemoResetGeneration,
  getRecordByKey,
  loadDemoState,
  registerDemoResetListener,
  resetDemoDatabase,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  assertValidDemoFileSize,
  selectDemoPlacementForFile,
  validateDemoTargetPlacement,
} from '../placement.js';
import {
  DemoHttpError,
  assertDemoFolderPathNotOccupiedByFile,
  assertNotSharePool,
  allocateUniquePath,
  ensureFolderChainRecords,
  sleepWithAbort,
  validateNameOrThrow,
  type DemoUploadParams,
  type DemoUploadResult,
} from './shared.js';

export async function runDemoUpload(params: DemoUploadParams): Promise<DemoUploadResult> {
  const totalBytes = Math.max(0, params.sizeBytes);
  const initialOffset = Math.min(totalBytes, Math.max(0, Math.round(params.startOffsetBytes ?? 0)));
  if (params.signal?.aborted) {
    return { ok: false, aborted: true, uploadedBytes: initialOffset };
  }

  try {
    assertValidDemoFileSize(params.sizeBytes);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const normPath = normalizeVirtualPath(params.virtualPath);
  if (normPath === '/') {
    return { ok: false, error: 'Invalid virtualPath: cannot upload to root directory' };
  }

  try {
    for (const segment of normPath.split('/').filter(Boolean)) {
      validateNameOrThrow(segment);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const startResetGeneration = getDemoResetGeneration();

  try {
    const state = await loadDemoState();
    assertNotSharePool(state, params.poolId, 'Uploading directly to Share Pool is disabled');
    assertDemoFolderPathNotOccupiedByFile(getParentDir(normPath), params.poolId, state.files);

    const folderAtNormPath = state.folders.some(
      (f) => f.poolId === params.poolId && f.virtualPath === normPath
    );
    if (folderAtNormPath && params.conflictMode !== 'keep_both') {
      return { ok: false, error: `A folder already exists at "${normPath}"` };
    }

    const existing = state.files.find(
      (f) => f.poolId === params.poolId && !f.isTrashed && f.virtualPath === normPath
    );
    if (existing && params.conflictMode === 'reject') {
      return { ok: false, error: `A file already exists at "${normPath}"` };
    }

    const preflightReplaced =
      params.conflictMode === 'replace' && existing && !folderAtNormPath ? existing : null;
    const preflightAccounts = state.accounts.map((acc) =>
      preflightReplaced && acc.id === preflightReplaced.accountId
        ? { ...acc, quotaUsedBytes: Math.max(0, acc.quotaUsedBytes - preflightReplaced.sizeBytes) }
        : acc
    );

    if (params.accountId) {
      validateDemoTargetPlacement(
        params.accountId,
        params.sizeBytes,
        params.poolId,
        preflightAccounts,
        state.transferLogs,
        Date.now()
      );
    } else {
      selectDemoPlacementForFile(
        { virtualPath: normPath, sizeBytes: params.sizeBytes },
        params.poolId,
        preflightAccounts,
        state.files,
        state.transferLogs,
        Date.now()
      );
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const baseSteps = totalBytes === 0 ? 1 : Math.min(8, Math.max(3, Math.ceil(Math.log10(totalBytes + 10) - 2)));
  const remainingBytes = Math.max(0, totalBytes - initialOffset);
  const steps =
    totalBytes === 0 || remainingBytes === 0
      ? 1
      : Math.max(2, Math.ceil((baseSteps * remainingBytes) / totalBytes));
  const stepDelayMs = totalBytes === 0 ? 40 : 75;
  let lastLoaded = initialOffset;

  const uploadAbortController = new AbortController();
  const onCallerAbort = () => uploadAbortController.abort();
  if (params.signal?.aborted) {
    uploadAbortController.abort();
  } else {
    params.signal?.addEventListener('abort', onCallerAbort, { once: true });
  }
  const unregisterReset = registerDemoResetListener(() => {
    uploadAbortController.abort();
  });

  if (initialOffset > 0) {
    params.onProgress?.(initialOffset, totalBytes);
  }

  try {
    for (let step = 1; step < steps; step++) {
      const ok = await sleepWithAbort(stepDelayMs, uploadAbortController.signal);
      if (!ok || getDemoResetGeneration() !== startResetGeneration) {
        return { ok: false, aborted: true, uploadedBytes: lastLoaded };
      }
      lastLoaded = Math.min(totalBytes, initialOffset + Math.round((remainingBytes * step) / steps));
      params.onProgress?.(lastLoaded, totalBytes);
    }

    const finalWaitOk = await sleepWithAbort(stepDelayMs, uploadAbortController.signal);
    if (!finalWaitOk || getDemoResetGeneration() !== startResetGeneration) {
      return { ok: false, aborted: true, uploadedBytes: lastLoaded };
    }
  } finally {
    unregisterReset();
    params.signal?.removeEventListener('abort', onCallerAbort);
  }

  try {
    await withDemoWriteLock(async () => {
      if (params.signal?.aborted || getDemoResetGeneration() !== startResetGeneration) {
        throw new Error('__DEMO_ABORTED__');
      }

      const state = await loadDemoState();
      assertNotSharePool(state, params.poolId, 'Uploading directly to Share Pool is disabled');
      assertDemoFolderPathNotOccupiedByFile(getParentDir(normPath), params.poolId, state.files);

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const updatedIso =
        typeof params.lastModified === 'number' && Number.isFinite(params.lastModified) && params.lastModified > 0
          ? new Date(params.lastModified).toISOString()
          : nowIso;

      const activeByPath = new Map(
        state.files
          .filter((f) => f.poolId === params.poolId && !f.isTrashed)
          .map((f) => [f.virtualPath, f])
      );
      const existingFolders = new Map(
        state.folders.filter((f) => f.poolId === params.poolId).map((f) => [f.virtualPath, f])
      );

      let finalPath = normPath;
      let replacedFile: DemoFileRecord | null = null;
      const existing = activeByPath.get(normPath);
      const folderCollision = existingFolders.has(normPath);

      if (folderCollision) {
        if (params.conflictMode !== 'keep_both') {
          throw new DemoHttpError(409, `A folder already exists at "${normPath}"`, 'ITEM_EXISTS');
        }
        finalPath = allocateUniquePath({
          targetDir: getParentDir(normPath),
          baseName: getDemoBaseName(normPath),
          kind: 'file',
          style: 'numbered',
          startCounter: 1,
          skipBase: true,
          isTaken: (p) => activeByPath.has(p) || existingFolders.has(p),
        });
      } else if (existing) {
        if (params.conflictMode === 'reject') {
          throw new DemoHttpError(409, `A file already exists at "${normPath}"`, 'ITEM_EXISTS');
        }
        if (params.conflictMode === 'replace') {
          replacedFile = existing;
        } else {
          finalPath = allocateUniquePath({
            targetDir: getParentDir(normPath),
            baseName: getDemoBaseName(normPath),
            kind: 'file',
            style: 'numbered',
            startCounter: 1,
            skipBase: true,
            isTaken: (p) => activeByPath.has(p) || existingFolders.has(p),
          });
        }
      }

      const effectiveAccounts = state.accounts.map((acc) =>
        replacedFile && acc.id === replacedFile.accountId
          ? { ...acc, quotaUsedBytes: Math.max(0, acc.quotaUsedBytes - replacedFile.sizeBytes) }
          : acc
      );

      let targetAccountId: string;
      if (params.accountId) {
        validateDemoTargetPlacement(
          params.accountId,
          params.sizeBytes,
          params.poolId,
          effectiveAccounts,
          state.transferLogs,
          nowMs
        );
        targetAccountId = params.accountId;
      } else {
        const decision = selectDemoPlacementForFile(
          { virtualPath: finalPath, sizeBytes: params.sizeBytes },
          params.poolId,
          effectiveAccounts,
          state.files,
          state.transferLogs,
          nowMs
        );
        targetAccountId = decision.accountId;
      }

      const parentDir = getParentDir(finalPath);
      const createdFolders =
        parentDir !== '/'
          ? ensureFolderChainRecords(params.poolId, parentDir, existingFolders, nowIso)
          : [];

      const newFile: DemoFileRecord = {
        id: generateDemoId('file'),
        poolId: params.poolId,
        virtualPath: finalPath,
        name: getDemoBaseName(finalPath),
        sizeBytes: params.sizeBytes,
        mimeType: params.mimeType || 'application/octet-stream',
        hash: null,
        accountId: targetAccountId,
        driveFileId: generateDemoId('demo-drv'),
        folderId: parentDir === '/' ? null : formatDemoFolderId(params.poolId, parentDir),
        isTrashed: false,
        trashedAt: null,
        createdAt: nowIso,
        updatedAt: updatedIso,
      };

      const mutatedAccounts = new Map<string, DemoAccountRecord>();
      if (replacedFile) {
        const prevAcc = state.accounts.find((a) => a.id === replacedFile!.accountId);
        if (prevAcc) {
          mutatedAccounts.set(prevAcc.id, {
            ...prevAcc,
            quotaUsedBytes: Math.max(0, prevAcc.quotaUsedBytes - replacedFile.sizeBytes),
            updatedAt: nowIso,
          });
        }
      }

      const targetBase =
        mutatedAccounts.get(targetAccountId) ?? state.accounts.find((a) => a.id === targetAccountId);
      if (targetBase) {
        mutatedAccounts.set(targetAccountId, {
          ...targetBase,
          quotaUsedBytes: targetBase.quotaUsedBytes + params.sizeBytes,
          updatedAt: nowIso,
        });
      }

      const logRecord: DemoTransferLogRecord | null =
        params.sizeBytes > 0
          ? {
              id: generateDemoId('tx'),
              accountId: targetAccountId,
              transferType: 'upload',
              byteCount: params.sizeBytes,
              timestamp: nowMs,
            }
          : null;

      await runStoreMutation(['files', 'folders', 'accounts', 'transferLogs'], (tx) => {
        const filesStore = tx.objectStore('files');
        const foldersStore = tx.objectStore('folders');
        const accountsStore = tx.objectStore('accounts');
        if (replacedFile) filesStore.delete(replacedFile.id);
        for (const folder of createdFolders) foldersStore.put(folder);
        filesStore.put(newFile);
        for (const acc of mutatedAccounts.values()) accountsStore.put(acc);
        if (logRecord) tx.objectStore('transferLogs').put(logRecord);
      });
    });

    params.onProgress?.(totalBytes, totalBytes);
    return { ok: true };
  } catch (err) {
    if (err instanceof Error && err.message === '__DEMO_ABORTED__') {
      return { ok: false, aborted: true, uploadedBytes: lastLoaded };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function recordDemoDownload(fileId: string): Promise<void> {
  await withDemoWriteLock(async () => {
    const file = await getRecordByKey<DemoFileRecord>('files', fileId);
    if (!file || file.sizeBytes <= 0) return;

    const logRecord: DemoTransferLogRecord = {
      id: generateDemoId('tx'),
      accountId: file.accountId,
      transferType: 'download',
      byteCount: file.sizeBytes,
      timestamp: Date.now(),
    };
    await runStoreMutation(['transferLogs'], (tx) => {
      tx.objectStore('transferLogs').put(logRecord);
    });
  });
}

export async function resetDemoState(): Promise<void> {
  await resetDemoDatabase();
}
