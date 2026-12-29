import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type {
  AccountItem,
  AccountMoveJob,
  AccountMoveProgressEvent,
  ActionPortalClipboard,
  ExistingPoolFile,
} from '../../src/client/types.js';
import {
  formatStorageRatio,
  formatStorageSize,
  splitStorageSize,
} from '../../src/shared/storageFormat.js';
import { evaluateAccountTransferCandidate } from '../../src/client/utils/accountTransfer.js';
import {
  ACTION_PORTAL_EXPAND_HYSTERESIS_PX,
  resolvePortalCompact,
} from '../../src/client/utils/actionPortalLayout.js';
import { countExternalDragItems } from '../../src/client/utils/dataTransfer.js';
import { formatBytes, formatSignedBytes } from '../../src/client/utils/format.js';
import {
  applyMoveProgressEvent,
  parseMoveProgressLine,
  readNdjsonEvents,
} from '../../src/client/utils/moveProgress.js';
import {
  dedupeInFlight,
  getInFlightReadKeys,
  getPoolCache,
  resetQueryCachesForTests,
  setPoolCache,
} from '../../src/client/utils/queryCache.js';
import {
  buildUploadDisplayModel,
  classifySmallUploadError,
  classifyUploadChunkError,
  computeBatchFit,
  computeFolderSummaries,
  computePoolTransferBudgets,
  computeUploadRetryDelayMs,
  deriveUploadActivitySummary,
  evaluateChunkAckOutcome,
  MAX_CHUNK_RETRIES,
  MAX_SMALL_UPLOAD_RETRIES,
  mergeDroppedUpload,
  nextUploadConfirmationAttempt,
  normalizeStagedFiles,
  shouldComputeFinalChunkMd5,
  subtractPendingAccountBytes,
  UPLOAD_RETRY_BASE_DELAY_MS,
  UPLOAD_RETRY_MAX_DELAY_MS,
  type NormalizedUploadItem,
} from '../../src/client/utils/uploadQueueModel.js';
import {
  canDropInternalItemsToPath,
  filterMovableItemsToPath,
} from '../../src/client/utils/virtualPath.js';
import {
  dragItem,
  getDragPayload,
  type SelectableItem,
} from '../../src/client/features/table/tableDrag.js';
import {
  applyMoveResultsToClipboard,
  reportDevError,
} from '../../src/client/utils/workspaceHelpers.js';

describe('action portal label fit', () => {
  it('keeps exact fits expanded and collapses a one-pixel overflow', () => {
    assert.equal(resolvePortalCompact(400, 400, false), false);
    assert.equal(resolvePortalCompact(401, 400, false), true);
  });

  it('requires eight pixels of recovery space after collapsing', () => {
    assert.equal(ACTION_PORTAL_EXPAND_HYSTERESIS_PX, 8);
    assert.equal(resolvePortalCompact(400, 407, true), true);
    assert.equal(resolvePortalCompact(400, 408, true), false);
    assert.equal(resolvePortalCompact(400, 407, false), false);
  });

  it('preserves the prior state until the available width is positive', () => {
    for (const availableWidth of [0, -1]) {
      assert.equal(resolvePortalCompact(400, availableWidth, true), true);
      assert.equal(resolvePortalCompact(400, availableWidth, false), false);
    }
  });
});

function makeAccount(
  id: string,
  overrides: Partial<AccountItem> & { remainingUploadBytes24h?: number } = {}
): AccountItem {
  const { remainingUploadBytes24h, ...rest } = overrides;
  return {
    id,
    email: `${id}@example.com`,
    displayName: id,
    quotaLimitBytes: 15_000_000_000,
    quotaUsedBytes: 5_000_000_000,
    usableLimitBytes: 14_000_000_000,
    headroomBytes: 9_000_000_000,
    syncState: 'idle',
    isDisabled: false,
    authorized: true,
    transferStats:
      remainingUploadBytes24h !== undefined
        ? {
            accountId: id,
            rollingWindowMs: 86_400_000,
            uploadedBytes24h: 750_000_000_000 - remainingUploadBytes24h,
            remainingUploadBytes24h,
            dailyUploadLimitBytes: 750_000_000_000,
            isUploadRateLimited: remainingUploadBytes24h <= 0,
            downloadedBytes24h: 0,
            oldestTransferTimestamp: null,
            latestTransferTimestamp: null,
            nextResetMs: null,
            fullResetMs: null,
            nextExpiringBytes: null,
            activeTransferCount24h: 0,
          }
        : undefined,
    ...rest,
  };
}

function makeUploadItem(virtualPath: string, sizeBytes: number, index = 0): NormalizedUploadItem {
  const name = virtualPath.split('/').pop() || 'file.bin';
  const file = { name, size: sizeBytes } as File;
  return {
    file,
    virtualPath,
    key: `${virtualPath}::${index}`,
  };
}

function makeMoveJob(fileIds: string[]): AccountMoveJob {
  return {
    jobId: 'job-1',
    poolId: 1,
    sourceAccountId: 'acc-1',
    sourceAccountName: 'Account 1',
    targetAccountId: 'acc-2',
    targetAccountName: 'Account 2',
    origin: 'modal',
    rootFolderIds: [],
    folderCount: 0,
    items: fileIds.map((fileId, idx) => ({
      fileId,
      name: `file-${idx + 1}.bin`,
      virtualPath: `/folder/file-${idx + 1}.bin`,
      sizeBytes: 1000 * (idx + 1),
      status: 'pending',
    })),
    status: 'running',
    totalFiles: fileIds.length,
    completedFiles: 0,
    failedFiles: 0,
    totalBytes: fileIds.reduce((sum, _, idx) => sum + 1000 * (idx + 1), 0),
    movedBytes: 0,
    activePath: null,
  };
}

describe('queryCache pure logic', () => {
  beforeEach(() => {
    resetQueryCachesForTests();
  });

  it('keeps in-flight fetch alive on partial subscriber abort and cancels on last abort', async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveWork!: (value: string) => void;
    let callCount = 0;

    const work = (signal: AbortSignal) => {
      callCount += 1;
      observedSignal = signal;
      return new Promise<string>((resolve) => {
        resolveWork = resolve;
      });
    };

    const sub1 = new AbortController();
    const sub2 = new AbortController();

    const p1 = dedupeInFlight('files:1:/', work, sub1.signal);
    const p2 = dedupeInFlight('files:1:/', work, sub2.signal);

    assert.equal(callCount, 1);
    assert.deepEqual(getInFlightReadKeys(), ['files:1:/']);
    assert.equal(observedSignal?.aborted, false);

    sub1.abort();
    await assert.rejects(p1, { name: 'AbortError' });
    assert.equal(observedSignal?.aborted, false);
    assert.deepEqual(getInFlightReadKeys(), ['files:1:/']);

    resolveWork('payload-ok');
    assert.equal(await p2, 'payload-ok');
    assert.deepEqual(getInFlightReadKeys(), []);

    const sub3 = new AbortController();
    const sub4 = new AbortController();
    const p3 = dedupeInFlight('files:1:/docs', work, sub3.signal);
    const p4 = dedupeInFlight('files:1:/docs', work, sub4.signal);
    assert.equal(callCount, 2);

    sub3.abort();
    await assert.rejects(p3, { name: 'AbortError' });
    assert.equal(observedSignal?.aborted, false);

    sub4.abort();
    await assert.rejects(p4, { name: 'AbortError' });
    assert.equal(observedSignal?.aborted, true);
    assert.deepEqual(getInFlightReadKeys(), []);
  });

  it('reuses in-flight fetch when a new subscriber attaches synchronously after unmount abort and aborts on final disconnect', async () => {
    let observedSignal: AbortSignal | undefined;
    let resolveWork!: (value: string) => void;
    let callCount = 0;

    const work = (signal: AbortSignal) => {
      callCount += 1;
      observedSignal = signal;
      return new Promise<string>((resolve) => {
        resolveWork = resolve;
      });
    };

    const mount1 = new AbortController();
    const mount2 = new AbortController();

    const p1 = dedupeInFlight('files:1:/strict', work, mount1.signal);
    mount1.abort();
    const p2 = dedupeInFlight('files:1:/strict', work, mount2.signal);

    await assert.rejects(p1, { name: 'AbortError' });
    assert.equal(callCount, 1);
    assert.equal(observedSignal?.aborted, false);
    assert.deepEqual(getInFlightReadKeys(), ['files:1:/strict']);

    resolveWork('strict-remount-ok');
    assert.equal(await p2, 'strict-remount-ok');
    assert.deepEqual(getInFlightReadKeys(), []);

    const realMount = new AbortController();
    const p3 = dedupeInFlight('files:1:/unmount', work, realMount.signal);
    realMount.abort();
    await assert.rejects(p3, { name: 'AbortError' });
    assert.equal(observedSignal?.aborted, true);
    assert.deepEqual(getInFlightReadKeys(), []);
  });

  it('propagates errors to all subscribers and cleans up settled keys', async () => {
    const boom = new Error('network down');
    let rejectWork!: (err: Error) => void;
    const work = () =>
      new Promise<string>((_, reject) => {
        rejectWork = reject;
      });

    const p1 = dedupeInFlight('storage:1', work);
    const p2 = dedupeInFlight('storage:1', work);
    assert.deepEqual(getInFlightReadKeys(), ['storage:1']);

    rejectWork(boom);
    await assert.rejects(p1, /network down/);
    await assert.rejects(p2, /network down/);
    assert.deepEqual(getInFlightReadKeys(), []);

    const preAborted = new AbortController();
    preAborted.abort();
    let started = false;
    await assert.rejects(
      dedupeInFlight(
        'never-started',
        async () => {
          started = true;
          return 'ok';
        },
        preAborted.signal
      ),
      { name: 'AbortError' }
    );
    assert.equal(started, false);
  });

  it('enforces poolCache LRU eviction at max 16 entries', () => {
    for (let id = 1; id <= 16; id++) {
      setPoolCache(id, { loadedFilesPoolId: id });
    }
    assert.equal(getPoolCache(1)?.loadedFilesPoolId, 1);

    setPoolCache(17, { loadedFilesPoolId: 17 });
    assert.equal(getPoolCache(1)?.loadedFilesPoolId, 1);
    assert.equal(getPoolCache(2), undefined);
    assert.equal(getPoolCache(17)?.loadedFilesPoolId, 17);

    resetQueryCachesForTests();
    assert.equal(getPoolCache(1), undefined);
    assert.equal(getPoolCache(17), undefined);
  });
});

describe('uploadQueueModel pure logic', () => {
  it('accounts for replace freed headroom vs keep_both and 24h transfer budget across eligible/disabled accounts', () => {
    const eligible = makeAccount('acc-1', {
      headroomBytes: 600,
      remainingUploadBytes24h: 1_200,
    });
    const disabled = makeAccount('acc-2', {
      isDisabled: true,
      headroomBytes: 10_000,
      remainingUploadBytes24h: 10_000,
    });
    const unauthorized = makeAccount('acc-3', {
      authorized: false,
      headroomBytes: 10_000,
      remainingUploadBytes24h: 10_000,
    });
    const accounts = [eligible, disabled, unauthorized];
    const accountById = new Map(accounts.map((acc) => [acc.id, acc]));
    const budgets = computePoolTransferBudgets(accounts);

    assert.equal(budgets.totalPoolHeadroom, 600);
    assert.equal(budgets.totalPoolUploadBudget, 1_200);

    const items = [makeUploadItem('/photos/a.jpg', 900, 0), makeUploadItem('/photos/b.jpg', 200, 1)];
    const { folderGroupByKey } = buildUploadDisplayModel(items, [], '/', {});
    const conflictsByPath: Record<string, ExistingPoolFile> = {
      '/photos/a.jpg': {
        id: 'file-a',
        virtualPath: '/photos/a.jpg',
        name: 'a.jpg',
        sizeBytes: 600,
        hash: null,
        accountId: 'acc-1',
        updatedAt: 1,
      },
    };

    const summaries = computeFolderSummaries({
      folderGroupByKey,
      accountsCount: accounts.length,
      accountById,
      previewByPath: new Map(),
      conflictsByPath,
      conflictActions: { '/photos/a.jpg::0': 'replace' },
      fileProgress: {},
      contentMatchByKey: {},
      selectedAccounts: {},
      budgets,
    });

    const photosSummary = summaries.get('folder::/photos');
    assert.ok(photosSummary);
    assert.equal(photosSummary.folderCanFitReplace, true);
    assert.equal(photosSummary.folderCanFitKeepBoth, false);

    const batchFit = computeBatchFit({
      normalizedItems: items,
      fileProgress: {},
      conflictsByPath,
      accountsCount: accounts.length,
      accountById,
      budgets,
    });
    assert.deepEqual(batchFit, {
      batchCanFitReplace: true,
      batchCanFitKeepBoth: false,
    });

    const disabledConflict: Record<string, ExistingPoolFile> = {
      '/photos/a.jpg': {
        ...conflictsByPath['/photos/a.jpg'],
        accountId: 'acc-2',
      },
    };
    const disabledFit = computeBatchFit({
      normalizedItems: items,
      fileProgress: {},
      conflictsByPath: disabledConflict,
      accountsCount: accounts.length,
      accountById,
      budgets,
    });
    assert.deepEqual(disabledFit, {
      batchCanFitReplace: false,
      batchCanFitKeepBoth: false,
    });

    const tightBudget = computePoolTransferBudgets([
      makeAccount('acc-1', { headroomBytes: 10_000, remainingUploadBytes24h: 1_000 }),
    ]);
    const tightBudgetMap = new Map([
      ['acc-1', makeAccount('acc-1', { headroomBytes: 10_000, remainingUploadBytes24h: 1_000 })],
    ]);
    const budgetFit = computeBatchFit({
      normalizedItems: items,
      fileProgress: {},
      conflictsByPath,
      accountsCount: 1,
      accountById: tightBudgetMap,
      budgets: tightBudget,
    });
    assert.deepEqual(budgetFit, {
      batchCanFitReplace: false,
      batchCanFitKeepBoth: false,
    });
  });

  it('derives upload activity summary across idle, active, paused, complete, cancelled, partial, mixed, multi-pool, and empty-folder runs', () => {
    const items = [
      { key: 'tx::1', name: 'a.bin', sizeBytes: 1000, poolId: 1, poolName: 'Pool 1', targetPath: '/docs' },
      { key: 'tx::2', name: 'b.bin', sizeBytes: 3000, poolId: 1, poolName: 'Pool 1', targetPath: '/docs' },
    ];

    const base = {
      items,
      fileProgress: {} as Record<string, { loaded: number; total: number; status: 'queued' | 'uploading' | 'pausing' | 'paused' | 'complete' | 'error' | 'cancelled'; error?: string }>,
      emptyFoldersTotalCount: 0,
      emptyFoldersPendingCount: 0,
      emptyFoldersFailedCount: 0,
      emptyFoldersCancelledCount: 0,
      isCreatingEmptyFolders: false,
      emptyFolderPoolId: 1,
      emptyFolderPoolName: 'Pool 1',
      emptyFolderTargetPath: '/docs',
      folderError: null as string | null,
      fallbackPoolId: 1,
      fallbackPoolName: 'Pool 1',
    };

    assert.equal(deriveUploadActivitySummary({ ...base, items: [] }), null);

    const active = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 1000, total: 3000, status: 'uploading' },
      },
    });
    assert.deepEqual(active, {
      status: 'uploading',
      poolId: 1,
      poolName: 'Pool 1',
      hasMultiplePools: false,
      targetPath: '/docs',
      completedCount: 1,
      totalCount: 2,
      activeCount: 1,
      pausedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      loadedBytes: 2000,
      totalBytes: 4000,
      percent: 50,
      activeFileName: 'b.bin',
      isEmptyFoldersOnly: false,
      canRetryFailed: false,
      canRetryCancelled: false,
      errorMessage: null,
    });

    const paused = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 1500, total: 3000, status: 'paused' },
      },
    });
    assert.equal(paused?.status, 'paused');
    assert.equal(paused?.pausedCount, 1);
    assert.equal(paused?.loadedBytes, 2500);
    assert.equal(paused?.percent, 63);
    assert.equal(paused?.canRetryFailed, false);
    assert.equal(paused?.canRetryCancelled, false);

    const mixedActiveAndPaused = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 500, total: 1000, status: 'paused' },
        'tx::2': { loaded: 1000, total: 3000, status: 'pausing' },
      },
    });
    assert.equal(mixedActiveAndPaused?.status, 'uploading');
    assert.equal(mixedActiveAndPaused?.activeCount, 1);
    assert.equal(mixedActiveAndPaused?.pausedCount, 1);

    const cleanComplete = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 3000, total: 3000, status: 'complete' },
      },
    });
    assert.equal(cleanComplete, null);

    const zeroByteActive = deriveUploadActivitySummary({
      ...base,
      items: [
        { key: 'z::1', name: 'empty-1.txt', sizeBytes: 0, poolId: 1, poolName: 'Pool 1', targetPath: '/docs' },
        { key: 'z::2', name: 'empty-2.txt', sizeBytes: 0, poolId: 2, poolName: 'Pool 2', targetPath: '/notes' },
      ],
      fileProgress: {
        'z::1': { loaded: 0, total: 0, status: 'complete' },
        'z::2': { loaded: 0, total: 0, status: 'uploading' },
      },
    });
    assert.equal(zeroByteActive?.percent, 50);
    assert.equal(zeroByteActive?.activeFileName, 'empty-2.txt');
    assert.equal(zeroByteActive?.hasMultiplePools, true);

    const cancelled = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 0, total: 3000, status: 'cancelled' },
      },
    });
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(cancelled?.completedCount, 1);
    assert.equal(cancelled?.cancelledCount, 1);
    assert.equal(cancelled?.failedCount, 0);
    assert.equal(cancelled?.canRetryFailed, false);
    assert.equal(cancelled?.canRetryCancelled, true);

    const mixedFailedAndCancelled = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 0, total: 1000, status: 'cancelled' },
        'tx::2': { loaded: 0, total: 3000, status: 'error', error: 'Quota exceeded' },
      },
    });
    assert.equal(mixedFailedAndCancelled?.status, 'error');
    assert.equal(mixedFailedAndCancelled?.failedCount, 1);
    assert.equal(mixedFailedAndCancelled?.cancelledCount, 1);
    assert.equal(mixedFailedAndCancelled?.canRetryFailed, true);
    assert.equal(mixedFailedAndCancelled?.canRetryCancelled, false);
    assert.equal(mixedFailedAndCancelled?.errorMessage, 'Quota exceeded');

    const partial = deriveUploadActivitySummary({
      ...base,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 0, total: 3000, status: 'error', error: 'Quota exceeded' },
      },
    });
    assert.equal(partial?.status, 'partial');
    assert.equal(partial?.failedCount, 1);
    assert.equal(partial?.canRetryFailed, true);
    assert.equal(partial?.canRetryCancelled, false);

    const pendingFolders = {
      ...base,
      items: [],
      emptyFoldersTotalCount: 3,
      emptyFoldersPendingCount: 2,
    };
    const foldersPaused = deriveUploadActivitySummary(pendingFolders);
    assert.equal(foldersPaused?.status, 'paused');
    assert.equal(foldersPaused?.pausedCount, 2);
    assert.equal(foldersPaused?.completedCount, 1);
    assert.equal(foldersPaused?.activeCount, 0);
    const foldersResumed = deriveUploadActivitySummary({ ...pendingFolders, isCreatingEmptyFolders: true });
    assert.equal(foldersResumed?.status, 'uploading');
    assert.equal(foldersResumed?.activeCount, 2);
    assert.equal(foldersResumed?.pausedCount, 0);

    const mixedQueue = {
      ...pendingFolders,
      items,
      fileProgress: {
        'tx::1': { loaded: 1000, total: 1000, status: 'complete' },
        'tx::2': { loaded: 1500, total: 3000, status: 'paused' },
      },
    } as const;
    const mixedPaused = deriveUploadActivitySummary(mixedQueue);
    assert.equal(mixedPaused?.status, 'paused');
    assert.equal(mixedPaused?.pausedCount, 3);
    const mixedResumed = deriveUploadActivitySummary({ ...mixedQueue, isCreatingEmptyFolders: true });
    assert.equal(mixedResumed?.status, 'uploading');
    assert.equal(mixedResumed?.pausedCount, 1);
    const filesResumed = deriveUploadActivitySummary({ ...pendingFolders, items });
    assert.equal(filesResumed?.status, 'uploading');
    assert.equal(filesResumed?.pausedCount, 2);
    const filesFinished = deriveUploadActivitySummary({
      ...mixedQueue,
      fileProgress: {
        ...mixedQueue.fileProgress,
        'tx::2': { loaded: 3000, total: 3000, status: 'complete' },
      },
    });
    assert.equal(filesFinished?.status, 'paused');
    assert.equal(filesFinished?.pausedCount, 2);

    const emptyFolderClean = deriveUploadActivitySummary({
      ...base,
      items: [],
      emptyFoldersTotalCount: 2,
      emptyFoldersPendingCount: 0,
    });
    assert.equal(emptyFolderClean, null);

    const emptyFolderFailed = deriveUploadActivitySummary({
      ...base,
      items: [],
      emptyFoldersTotalCount: 2,
      emptyFoldersFailedCount: 1,
      folderError: 'Folder creation failed',
    });
    assert.equal(emptyFolderFailed?.status, 'partial');
    assert.equal(emptyFolderFailed?.isEmptyFoldersOnly, true);
    assert.equal(emptyFolderFailed?.totalCount, 2);
    assert.equal(emptyFolderFailed?.canRetryFailed, true);
    assert.equal(emptyFolderFailed?.errorMessage, 'Folder creation failed');
  });

  it('subtracts pending queued upload bytes from account headroom and 24h transfer quota', () => {
    const acc1 = makeAccount('acc-1', { headroomBytes: 1_000, remainingUploadBytes24h: 800 });
    const acc2 = makeAccount('acc-2', { headroomBytes: 5_000, remainingUploadBytes24h: 5_000 });
    const adjusted = subtractPendingAccountBytes(
      [acc1, acc2],
      new Map([['acc-1', 900]])
    );
    assert.equal(adjusted[0]?.headroomBytes, 100);
    assert.equal(adjusted[0]?.transferStats?.remainingUploadBytes24h, 0);
    assert.equal(adjusted[0]?.transferStats?.isUploadRateLimited, true);
    assert.equal(adjusted[1]?.headroomBytes, 5_000);
    assert.equal(adjusted[1]?.transferStats?.remainingUploadBytes24h, 5_000);
  });
});

describe('workspaceHelpers pure logic', () => {
  it('remaps cut vs copy clipboard items, nested folder prefixes, skipped/failed results, and folder IDs', () => {
    const cutClipboard: ActionPortalClipboard = {
      mode: 'cut',
      items: [
        { kind: 'file', id: 'f-1', name: 'one.txt', virtualPath: '/docs/one.txt' },
        { kind: 'file', id: 'f-2', name: 'two.txt', virtualPath: '/docs/two.txt' },
        { kind: 'file', id: 'f-3', name: 'three.txt', virtualPath: '/docs/three.txt' },
      ],
    };

    const afterPartialCut = applyMoveResultsToClipboard(cutClipboard, 2, [
      { kind: 'file', id: 'f-1', newPath: '/dest/one.txt', success: true },
      { kind: 'file', id: 'f-2', newPath: '/dest/two.txt', success: true, skipped: true },
      { kind: 'file', id: 'f-3', success: false, error: 'conflict' },
    ]);
    assert.deepEqual(afterPartialCut, {
      mode: 'cut',
      items: [
        { kind: 'file', id: 'f-2', name: 'two.txt', virtualPath: '/docs/two.txt' },
        { kind: 'file', id: 'f-3', name: 'three.txt', virtualPath: '/docs/three.txt' },
      ],
    });

    const afterFullCut = applyMoveResultsToClipboard(
      { mode: 'cut', items: [{ kind: 'file', id: 'f-1', name: 'one.txt', virtualPath: '/one.txt' }] },
      2,
      [{ kind: 'file', id: 'f-1', newPath: '/dest/one.txt', success: true }]
    );
    assert.equal(afterFullCut, null);

    const copyClipboard: ActionPortalClipboard = {
      mode: 'copy',
      items: [
        { kind: 'folder', id: '3:/docs', name: 'docs', virtualPath: '/docs' },
        { kind: 'folder', id: '3:/docs/sub', name: 'sub', virtualPath: '/docs/sub' },
        { kind: 'file', id: 'f-nested', name: 'note.md', virtualPath: '/docs/sub/note.md' },
        { kind: 'file', id: 'f-sibling', name: 'keep.md', virtualPath: '/docs2/keep.md' },
        { kind: 'file', id: 'f-direct', name: 'old.txt', virtualPath: '/loose/old.txt' },
      ],
    };

    const afterCopyMove = applyMoveResultsToClipboard(copyClipboard, 3, [
      { kind: 'folder', id: '3:/docs', oldPath: '/docs', newPath: '/archive/docs', success: true },
      { kind: 'file', id: 'f-direct', newPath: '/dest/renamed.txt', success: true },
      { kind: 'folder', id: '3:/docs2', oldPath: '/docs2', newPath: '/ignored', success: true, skipped: true },
    ]);

    assert.deepEqual(afterCopyMove, {
      mode: 'copy',
      items: [
        { kind: 'folder', id: '3:/archive/docs', name: 'docs', virtualPath: '/archive/docs' },
        { kind: 'folder', id: '3:/archive/docs/sub', name: 'sub', virtualPath: '/archive/docs/sub' },
        { kind: 'file', id: 'f-nested', name: 'note.md', virtualPath: '/archive/docs/sub/note.md' },
        { kind: 'file', id: 'f-sibling', name: 'keep.md', virtualPath: '/docs2/keep.md' },
        { kind: 'file', id: 'f-direct', name: 'renamed.txt', virtualPath: '/dest/renamed.txt' },
      ],
    });
  });

  it('guards import.meta.env in Node without throwing', () => {
    assert.doesNotThrow(() => reportDevError('node-test', new Error('silent')));
  });
});

describe('virtualPath drop/move guards', () => {
  it('rejects self-drops, descendant drops, and same-parent no-ops', () => {
    const folderPayload = [{ kind: 'folder' as const, virtualPath: '/projects/app' }];

    assert.equal(canDropInternalItemsToPath('/projects/app', folderPayload), false);
    assert.equal(canDropInternalItemsToPath('/projects/app/src', folderPayload), false);
    assert.equal(canDropInternalItemsToPath('/projects', folderPayload), false);
    assert.equal(canDropInternalItemsToPath('/projects', folderPayload, true), true);
    assert.equal(canDropInternalItemsToPath('/projects/app2', folderPayload), true);
    assert.equal(canDropInternalItemsToPath('/archive', folderPayload), true);
    assert.equal(canDropInternalItemsToPath('/archive', []), false);
    assert.equal(canDropInternalItemsToPath('/archive', null), false);
  });

  it('filters out invalid self, descendant, and same-parent items in filterMovableItemsToPath', () => {
    const items = [
      { kind: 'folder' as const, id: '1:/a', path: '/a' },
      { kind: 'folder' as const, id: '1:/a/b', path: '/a/b' },
      { kind: 'file' as const, id: 'f-same', path: '/a/b/c/stay.txt' },
      { kind: 'file' as const, id: 'f-move', path: '/other/go.txt' },
      { kind: 'file' as const, id: 'f-unknown', path: undefined },
    ];

    const { normalizedTarget, validItems } = filterMovableItemsToPath(
      items,
      '/a/b/c/',
      (item) => item.path
    );
    assert.equal(normalizedTarget, '/a/b/c');
    assert.deepEqual(
      validItems.map((item) => item.id),
      ['f-move', 'f-unknown']
    );
  });
});

describe('moveProgress NDJSON and state reducer', () => {
  it('parses chunk-split UTF-8 lines and skips malformed lines', async () => {
    const lines = [
      JSON.stringify({ type: 'start', totalFiles: 2, totalBytes: 3000 }),
      '{bad json',
      JSON.stringify({ foo: 'missing-type' }),
      JSON.stringify({ type: 'file_start', fileId: 'f1', virtualPath: '/日本語/ファイル🚀.bin' }),
      JSON.stringify({ type: 'file_done', fileId: 'f1', bytesMoved: 1000, newDriveFileId: 'drv-1' }),
    ].join('\n');

    const bytes = new TextEncoder().encode(lines);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) {
          controller.enqueue(bytes.subarray(i, Math.min(i + 7, bytes.length)));
        }
        controller.close();
      },
    });

    const events: AccountMoveProgressEvent[] = [];
    await readNdjsonEvents(stream, (ev) => events.push(ev));

    assert.equal(events.length, 3);
    assert.deepEqual(events[0], { type: 'start', totalFiles: 2, totalBytes: 3000 });
    assert.deepEqual(events[1], {
      type: 'file_start',
      fileId: 'f1',
      virtualPath: '/日本語/ファイル🚀.bin',
    });
    assert.deepEqual(events[2], {
      type: 'file_done',
      fileId: 'f1',
      bytesMoved: 1000,
      newDriveFileId: 'drv-1',
    });
    assert.equal(parseMoveProgressLine('   '), null);
    assert.equal(parseMoveProgressLine('null'), null);
  });

  it('handles duplicate events, partial/error completion, and truncated streams without complete', () => {
    let job = makeMoveJob(['f1', 'f2']);

    job = applyMoveProgressEvent(job, { type: 'start', totalFiles: 2, totalBytes: 3000 });
    job = applyMoveProgressEvent(job, { type: 'file_start', fileId: 'f1', virtualPath: '/folder/file-1.bin' });
    const itemsRefAfterStart = job.items;
    job = applyMoveProgressEvent(job, { type: 'file_start', fileId: 'f1', virtualPath: '/folder/file-1.bin' });
    assert.equal(job.items, itemsRefAfterStart);

    job = applyMoveProgressEvent(job, { type: 'file_done', fileId: 'f1', bytesMoved: 1000, newDriveFileId: 'd1' });
    job = applyMoveProgressEvent(job, { type: 'file_done', fileId: 'f1', bytesMoved: 1000, newDriveFileId: 'd1' });
    assert.equal(job.completedFiles, 1);
    assert.equal(job.movedBytes, 1000);

    job = applyMoveProgressEvent(job, {
      type: 'file_error',
      fileId: 'f2',
      virtualPath: '/folder/file-2.bin',
      error: 'quota exceeded',
    });
    job = applyMoveProgressEvent(job, {
      type: 'file_error',
      fileId: 'f2',
      virtualPath: '/folder/file-2.bin',
      error: 'quota exceeded',
    });
    assert.equal(job.failedFiles, 1);
    assert.equal(job.status, 'running');

    const partialDone = applyMoveProgressEvent(job, {
      type: 'complete',
      movedCount: 1,
      failedCount: 1,
      movedBytes: 1000,
    });
    assert.equal(partialDone.status, 'partial');
    assert.equal(partialDone.activePath, null);

    const allError = applyMoveProgressEvent(makeMoveJob(['f1']), {
      type: 'complete',
      movedCount: 0,
      failedCount: 1,
      movedBytes: 0,
    });
    assert.equal(allError.status, 'error');

    const allDone = applyMoveProgressEvent(makeMoveJob(['f1']), {
      type: 'complete',
      movedCount: 1,
      failedCount: 0,
      movedBytes: 1000,
    });
    assert.equal(allDone.status, 'done');
  });
});

describe('storageFormat and accountTransfer unit formatting', () => {
  const GIB = 1024 ** 3;
  const TIB = 1024 ** 4;
  const PIB = 1024 ** 5;

  it('formats GB values below 1 TB and promotes to TB and PB without 1024.00 GB drift', () => {
    assert.equal(formatStorageSize(0), '0.00 GB');
    assert.equal(formatStorageSize(-0), '0.00 GB');
    assert.equal(formatStorageSize(Number.NaN), '0.00 GB');
    assert.equal(formatStorageSize(Number.POSITIVE_INFINITY), '0.00 GB');
    assert.equal(formatStorageSize(-1024), '0.00 GB');
    assert.equal(formatStorageSize(14.5 * GIB), '14.50 GB');
    assert.equal(formatStorageSize(21.78 * GIB), '21.78 GB');
    assert.equal(formatStorageSize(1023.994 * GIB), '1023.99 GB');
    assert.equal(formatStorageSize(1023.996 * GIB), '1.00 TB');
    assert.equal(formatStorageSize(1024 * GIB), '1.00 TB');
    assert.equal(formatStorageSize(5141.8 * GIB), '5.02 TB');
    assert.equal(formatStorageSize(2 * TIB - 512 * 1024 ** 2), '2.00 TB');
    assert.equal(formatStorageSize(PIB), '1.00 PB');
    assert.equal(formatStorageSize(-2 * TIB), '-2.00 TB');
    assert.deepEqual(splitStorageSize(5141.8 * GIB, 1), { value: '5.0', unit: 'TB' });
  });

  it('formats same-unit and mixed-unit storage ratios and 24h transfer limits', () => {
    assert.equal(formatStorageRatio(2.15 * GIB, 14.5 * GIB), '2.15 / 14.50 GB');
    assert.equal(formatStorageRatio(21.78 * GIB, 5119.5 * GIB), '21.78 GB / 5.00 TB');
    assert.equal(formatStorageRatio(1.25 * TIB, 2 * TIB), '1.25 / 2.00 TB');

    const transferOpts = { usedDecimals: 1, totalDecimals: 1, totalGbDecimals: 0 };
    assert.equal(formatStorageRatio(2.4 * GIB, 750 * GIB, transferOpts), '2.4 / 750 GB');
    assert.equal(formatStorageRatio(2.4 * GIB, 1500 * GIB, transferOpts), '2.4 GB / 1.5 TB');
    assert.equal(formatStorageRatio(1200 * GIB, 52500 * GIB, transferOpts), '1.2 / 51.3 TB');
    assert.equal(formatStorageRatio(10 * GIB, 1023.9 * GIB, transferOpts), '10.0 / 1023.9 GB');
    assert.equal(formatStorageRatio(10 * GIB, 1023.99 * GIB, transferOpts), '10.0 GB / 1.0 TB');
  });

  it('uses TB labels in account transfer candidate options for large headroom and batches', () => {
    const largeAccount = makeAccount('acc-tb', {
      displayName: 'Google One 5TB',
      headroomBytes: 5119.5 * GIB,
      remainingUploadBytes24h: 750 * GIB,
    });
    const smallAccount = makeAccount('acc-small', {
      displayName: 'Free 15GB',
      headroomBytes: 14.5 * GIB,
      remainingUploadBytes24h: 750 * GIB,
    });

    assert.equal(
      evaluateAccountTransferCandidate(largeAccount, 10 * GIB).optionLabel,
      'Google One 5TB (5.0 TB free)'
    );
    assert.equal(
      evaluateAccountTransferCandidate(smallAccount, 1.5 * TIB).optionLabel,
      'Free 15GB (No headroom: needs 1.5 TB)'
    );
  });

  it('promotes client formatBytes past 1024 rounding boundaries and supports PB', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(Number.NaN), '0 B');
    assert.equal(formatBytes(-0.01), '0 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1023.95), '1 KB');
    assert.equal(formatBytes(1023.96 * GIB), '1 TB');
    assert.equal(formatBytes(5141.8 * GIB), '5 TB');
    assert.equal(formatBytes(PIB), '1 PB');
    assert.equal(formatSignedBytes(-1023.96 * GIB), '-1 TB');
  });
});

describe('countExternalDragItems and mergeDroppedUpload', () => {
  function makeTransfer(types: string[], kinds: Array<'file' | 'string'>): DataTransfer {
    const items = kinds.map((kind) => ({ kind }));
    return { types, items } as unknown as DataTransfer;
  }

  it('counts external file drag items, returns null when protected, and 0 for non-file or internal drags', () => {
    assert.equal(countExternalDragItems(null), 0);
    assert.equal(countExternalDragItems(makeTransfer(['text/plain'], ['string'])), 0);
    assert.equal(
      countExternalDragItems(makeTransfer(['Files', 'application/x-tsubasa-items'], ['file', 'file'])),
      0
    );
    assert.equal(countExternalDragItems(makeTransfer(['Files'], [])), null);
    assert.equal(countExternalDragItems(makeTransfer(['Files'], ['string'])), null);
    assert.equal(countExternalDragItems(makeTransfer(['Files'], ['file'])), 1);
    assert.equal(countExternalDragItems(makeTransfer(['Files'], ['file', 'string', 'file', 'file'])), 3);
  });

  it('appends new drops with stable existing keys, skips exact duplicates, retains originals on conflicts, and prunes occupied empty folders', () => {
    const baseFile = new File(['hello'], 'alpha.txt', { type: 'text/plain', lastModified: 100 });
    const exactDup = new File(['hello'], 'alpha.txt', { type: 'text/plain', lastModified: 100 });
    const diffFile = new File(['hello world'], 'alpha.txt', { type: 'text/plain', lastModified: 100 });
    const diffMtime = new File(['hello'], 'alpha.txt', { type: 'text/plain', lastModified: 200 });
    const nestedFile = new File(['nested'], 'note.md', { type: 'text/markdown', lastModified: 300 });
    const rootFile = new File(['root'], 'beta.txt', { type: 'text/plain', lastModified: 400 });

    const initialKeys = normalizeStagedFiles([baseFile], '/Docs').map((item) => item.key);
    const merged = mergeDroppedUpload(
      [baseFile],
      ['/Docs/EmptyA', '/Docs/Sub'],
      {
        files: [
          { file: exactDup, virtualPath: '//Docs//alpha.txt' },
          { file: diffFile, virtualPath: '/Docs/alpha.txt' },
          { file: diffMtime, virtualPath: '/Docs/alpha.txt' },
          { file: nestedFile, virtualPath: '/Docs/Sub/note.md' },
          { file: rootFile, virtualPath: '/Docs/beta.txt' },
        ],
        emptyFolders: ['/Docs/EmptyA/', '/Docs/Sub/Inner/', '/Docs/Sub/', '/Docs/EmptyB/'],
      },
      '/Docs'
    );

    assert.equal(merged.addedFileCount, 2);
    assert.equal(merged.firstAcceptedPath, '/Docs/Sub/note.md');
    assert.equal(merged.duplicateFileCount, 1);
    assert.deepEqual(merged.conflictingPaths, ['/Docs/alpha.txt', '/Docs/alpha.txt']);
    assert.equal(merged.files[0], baseFile);
    assert.equal(merged.addedEmptyFolderCount, 2);
    assert.deepEqual(merged.emptyFolders, ['/Docs/EmptyA', '/Docs/Sub/Inner', '/Docs/EmptyB']);

    const mergedKeys = normalizeStagedFiles(merged.files, '/Docs').map((item) => item.key);
    assert.deepEqual(mergedKeys.slice(0, initialKeys.length), initialKeys);
    assert.deepEqual(mergedKeys.slice(initialKeys.length), [
      '/Docs/Sub/note.md::1',
      '/Docs/beta.txt::2',
    ]);
  });

  const collisions = [
    {
      name: 'file over a staged empty folder',
      stagedPaths: [], stagedFolders: ['/Reports'],
      filePaths: ['/Reports'], folderPaths: [],
      conflictingPaths: ['/Reports'],
    },
    {
      name: 'file over an ancestor of a staged empty folder',
      stagedPaths: [], stagedFolders: ['/Reports/Empty'],
      filePaths: ['/Reports'], folderPaths: [],
      conflictingPaths: ['/Reports'],
    },
    {
      name: 'file under a staged file',
      stagedPaths: ['/Reports'], stagedFolders: [],
      filePaths: ['/Reports/a.txt'], folderPaths: [],
      conflictingPaths: ['/Reports/a.txt'],
    },
    {
      name: 'file over a staged descendant',
      stagedPaths: ['/Reports/2026/a.txt'], stagedFolders: [],
      filePaths: ['/Reports', '/Reports/2026'], folderPaths: [],
      conflictingPaths: ['/Reports', '/Reports/2026'],
    },
    {
      name: 'empty folder at a staged file path',
      stagedPaths: ['/Reports'], stagedFolders: [],
      filePaths: [], folderPaths: ['/Reports'],
      conflictingPaths: ['/Reports'],
    },
    {
      name: 'empty folder under a staged file',
      stagedPaths: ['/Reports'], stagedFolders: [],
      filePaths: [], folderPaths: ['/Reports/Empty/Nested'],
      conflictingPaths: ['/Reports/Empty/Nested'],
    },
  ];

  for (const collision of collisions) {
    it(`rejects ${collision.name} and preserves staged entries`, () => {
      const file = new File(['original'], 'original.txt', { lastModified: 100 });
      const staged = collision.stagedPaths.map((virtualPath) => ({ file, virtualPath }));
      const merged = mergeDroppedUpload(staged, collision.stagedFolders, {
        files: collision.filePaths.map((virtualPath) => ({ file, virtualPath })),
        emptyFolders: collision.folderPaths,
      }, '/');

      assert.deepEqual(merged.conflictingPaths, collision.conflictingPaths);
      assert.deepEqual(merged.files, staged);
      assert.deepEqual(merged.emptyFolders, collision.stagedFolders);
      assert.equal(merged.addedFileCount, 0);
      assert.equal(merged.addedEmptyFolderCount, 0);
      assert.equal(merged.duplicateFileCount, 0);
      assert.equal(merged.firstAcceptedPath, null);
    });
  }

  it('checks file ancestors and empty folder collisions within the same drop', () => {
    const file = new File(['file'], 'file.txt');
    const merged = mergeDroppedUpload([], [], {
      files: ['/Reports', '/Reports/a.txt', '/Photos/a.txt', '/Photos'].map((virtualPath) => ({ file, virtualPath })),
      emptyFolders: ['/Reports', '/Reports/Empty', '/Photos', '/Other/Empty'],
    }, '/');

    assert.deepEqual(merged.conflictingPaths, ['/Reports/a.txt', '/Photos', '/Reports', '/Reports/Empty']);
    assert.deepEqual(normalizeStagedFiles(merged.files, '/').map((item) => item.virtualPath), ['/Reports', '/Photos/a.txt']);
    assert.deepEqual(merged.emptyFolders, ['/Other/Empty']);
    assert.equal(merged.firstAcceptedPath, '/Reports');
  });

  it('targets the first accepted normalized file and prunes only folders populated by accepted descendants', () => {
    const file = new File(['file'], 'file.txt');
    const merged = mergeDroppedUpload([], ['/Reports', '/Photos'], {
      files: ['/Reports', '/Photos', '//Photos//2026//a.txt/', '/ReportsArchive'].map((virtualPath) => ({ file, virtualPath })),
      emptyFolders: [],
    }, '/');

    assert.deepEqual(merged.conflictingPaths, ['/Reports', '/Photos']);
    assert.equal(merged.firstAcceptedPath, '/Photos/2026/a.txt');
    assert.deepEqual(merged.emptyFolders, ['/Reports']);
    assert.equal(merged.addedFileCount, 2);
  });

  it('returns no scroll target for unchanged drops and targets accepted folders on folder-only appends', () => {
    const file = new File(['file'], 'file.txt', { lastModified: 100 });
    const staged = [{ file, virtualPath: '/file.txt' }];
    const duplicate = mergeDroppedUpload(staged, [], {
      files: [{ file: new File(['file'], 'file.txt', { lastModified: 100 }), virtualPath: '/file.txt' }],
      emptyFolders: [],
    }, '/');
    const empty = mergeDroppedUpload(staged, [], { files: [], emptyFolders: [] }, '/');
    const folders = mergeDroppedUpload(staged, [], { files: [], emptyFolders: ['/Empty'] }, '/');

    assert.equal(duplicate.duplicateFileCount, 1);
    assert.equal(duplicate.firstAcceptedPath, null);
    assert.equal(empty.firstAcceptedPath, null);
    assert.equal(folders.firstAcceptedPath, '/Empty');
    assert.deepEqual(folders.emptyFolders, ['/Empty']);
    assert.equal(folders.addedEmptyFolderCount, 1);
  });

  it('prunes a staged empty parent when an accepted empty descendant populates it', () => {
    const merged = mergeDroppedUpload([], ['/Reports'], {
      files: [], emptyFolders: ['/Reports/Archive'],
    }, '/');

    assert.deepEqual(merged.emptyFolders, ['/Reports/Archive']);
    assert.equal(merged.addedEmptyFolderCount, 1);
    assert.equal(merged.firstAcceptedPath, '/Reports/Archive');
    assert.deepEqual(merged.conflictingPaths, []);
  });

  it('targets the first surviving new empty folder after pruning parents within a drop', () => {
    for (const emptyFolders of [['/A', '/A/B'], ['/A/B', '/A']]) {
      const merged = mergeDroppedUpload([], [], { files: [], emptyFolders }, '/');

      assert.deepEqual(merged.emptyFolders, ['/A/B']);
      assert.equal(merged.addedEmptyFolderCount, 1);
      assert.equal(merged.firstAcceptedPath, '/A/B');
    }

    const merged = mergeDroppedUpload([], [], {
      files: [], emptyFolders: ['/A', '/Other', '/A/B'],
    }, '/');
    assert.deepEqual(merged.emptyFolders, ['/Other', '/A/B']);
    assert.equal(merged.addedEmptyFolderCount, 2);
    assert.equal(merged.firstAcceptedPath, '/Other');
  });

  it('normalizes staged empty folders before collision checks and counting additions', () => {
    const merged = mergeDroppedUpload([], ['//Reports//Empty///', 'Reports/Empty/', '//Photos///', '/'], {
      files: [{ file: new File(['blocked'], 'Reports'), virtualPath: '//Reports/' }],
      emptyFolders: ['/Reports/Empty', '//Photos/', '/Other//Empty///'],
    }, '/');

    assert.deepEqual(merged.emptyFolders, ['/Reports/Empty', '/Photos', '/Other/Empty']);
    assert.deepEqual(merged.conflictingPaths, ['/Reports']);
    assert.equal(merged.addedEmptyFolderCount, 1);
    assert.equal(merged.firstAcceptedPath, '/Other/Empty');

    const repeated = mergeDroppedUpload([], ['//Reports//Empty///'], {
      files: [], emptyFolders: ['/Reports/Empty/'],
    }, '/');
    assert.deepEqual(repeated.emptyFolders, ['/Reports/Empty']);
    assert.equal(repeated.addedEmptyFolderCount, 0);
    assert.equal(repeated.firstAcceptedPath, null);
  });

  it('keeps staged item keys usable for account allocations and conflict overrides after collisions and appends', () => {
    const staged = [{ file: new File(['original'], 'a.txt'), virtualPath: '/Reports/a.txt' }];
    const [original] = normalizeStagedFiles(staged, '/');
    const allocatedAccount = makeAccount('allocated');
    const merged = mergeDroppedUpload(staged, [], {
      files: [
        { file: new File(['blocked'], 'Reports'), virtualPath: '/Reports' },
        { file: new File(['accepted'], 'b.txt'), virtualPath: '/Other/b.txt' },
      ],
      emptyFolders: [],
    }, '/');
    const normalized = normalizeStagedFiles(merged.files, '/');
    const { folderGroupByKey } = buildUploadDisplayModel(normalized, [], '/', {});
    const summaries = computeFolderSummaries({
      folderGroupByKey,
      accountsCount: 1,
      accountById: new Map([[allocatedAccount.id, allocatedAccount]]),
      previewByPath: new Map([[original.virtualPath, {
        virtualPath: original.virtualPath, sizeBytes: original.file.size,
        targetAccountId: 'automatic', rejected: false,
      }]]),
      conflictsByPath: {
        [original.virtualPath]: {
          id: 'existing', virtualPath: original.virtualPath, name: original.file.name,
          sizeBytes: 4, hash: null, accountId: allocatedAccount.id, updatedAt: 1,
        },
      },
      conflictActions: { [original.key]: 'replace' },
      fileProgress: {},
      contentMatchByKey: {},
      selectedAccounts: { [original.key]: allocatedAccount.id },
      budgets: computePoolTransferBudgets([allocatedAccount]),
    });
    const summary = summaries.get('folder::/Reports');

    assert.equal(merged.files[0], staged[0]);
    assert.equal(normalized[0].key, original.key);
    assert.ok(summary);
    assert.equal(summary.singleTargetAccId, allocatedAccount.id);
    assert.equal(summary.uniformFolderConflictAction, 'replace');
    assert.equal(summary.replacedBytes, 4);
    assert.equal(summary.actionableCount, 1);
    assert.equal(merged.firstAcceptedPath, '/Other/b.txt');
  });

  it('limits confirmation probes when full chunk acknowledgements alternate with rewinds', () => {
    const totalBytes = 524_288;
    const rewindOffset = 262_144;
    let attempts = 0;
    for (let expected = 1; expected <= 3; expected++) {
      attempts = nextUploadConfirmationAttempt(totalBytes, totalBytes, attempts);
      assert.equal(attempts, expected);
      attempts = nextUploadConfirmationAttempt(rewindOffset, totalBytes, attempts);
      assert.equal(attempts, expected);
    }
    assert.throws(() => nextUploadConfirmationAttempt(totalBytes, totalBytes, attempts), /did not confirm/);
  });

  it('classifies retryable/ambiguous upload errors vs fatal errors, bounds backoff, and gates lazy final MD5', () => {
    assert.equal(MAX_CHUNK_RETRIES, 4);
    assert.equal(MAX_SMALL_UPLOAD_RETRIES, 2);

    for (const status of [undefined, 408, 429, 500, 502, 503, 504]) {
      assert.deepEqual(classifyUploadChunkError(status), { retryable: true, ambiguous: true });
    }
    for (const status of [400, 401, 403, 404, 409, 413, 507]) {
      assert.deepEqual(classifyUploadChunkError(status), { retryable: false, ambiguous: false });
    }
    for (const code of ['CHECKSUM_MISMATCH', 'LOCAL_FILE_CHANGED', 'JOB_NOT_ACTIVE', 'INSTANCE_NOT_ACTIVE', 'PAIRING_REQUIRED']) {
      assert.deepEqual(classifyUploadChunkError(502, code), { retryable: false, ambiguous: false });
    }

    assert.deepEqual(classifySmallUploadError(429), { retryable: true });
    for (const status of [undefined, 400, 401, 409, 500, 502, 503, 504]) {
      assert.deepEqual(classifySmallUploadError(status), { retryable: false });
    }
    assert.deepEqual(classifySmallUploadError(429, 'INSUFFICIENT_STORAGE'), { retryable: false });

    assert.deepEqual(
      evaluateChunkAckOutcome({
        previousOffset: 262_144,
        nextOffset: 524_288,
        completed: false,
        consecutiveRetries: 3,
      }),
      { madeProgress: true, nextRetries: 0, shouldBackoff: false, shouldFail: false }
    );
    assert.deepEqual(
      evaluateChunkAckOutcome({
        previousOffset: 262_144,
        nextOffset: 262_144,
        completed: false,
        consecutiveRetries: 0,
      }),
      { madeProgress: false, nextRetries: 1, shouldBackoff: true, shouldFail: false }
    );
    assert.deepEqual(
      evaluateChunkAckOutcome({
        previousOffset: 262_144,
        nextOffset: 262_144,
        completed: false,
        consecutiveRetries: MAX_CHUNK_RETRIES,
      }),
      { madeProgress: false, nextRetries: MAX_CHUNK_RETRIES, shouldBackoff: false, shouldFail: true }
    );

    const d0 = computeUploadRetryDelayMs(0, 0.5);
    const d1 = computeUploadRetryDelayMs(1, 0.5);
    const d2 = computeUploadRetryDelayMs(2, 0.5);
    const d3 = computeUploadRetryDelayMs(3, 0.5);
    const dHigh = computeUploadRetryDelayMs(10, 1);
    assert.equal(d0, UPLOAD_RETRY_BASE_DELAY_MS);
    assert.equal(d1, 2_000);
    assert.equal(d2, 4_000);
    assert.equal(d3, 8_000);
    assert.equal(dHigh, UPLOAD_RETRY_MAX_DELAY_MS);
    assert.ok(computeUploadRetryDelayMs(0, 0) >= UPLOAD_RETRY_BASE_DELAY_MS);
    assert.ok(computeUploadRetryDelayMs(3, 1) <= UPLOAD_RETRY_MAX_DELAY_MS);

    assert.equal(shouldComputeFinalChunkMd5({ isFinal: false, needsLocalMd5: true }), false);
    assert.equal(shouldComputeFinalChunkMd5({ isFinal: true, needsLocalMd5: false }), false);
    assert.equal(shouldComputeFinalChunkMd5({ isFinal: true, needsLocalMd5: true }), true);
  });
});

describe('tableDrag pure logic', () => {
  it('builds single-item and multi-selected table drag payloads without mixing unrelated selections', () => {
    const folderEntry: SelectableItem = {
      kind: 'folder',
      data: {
        id: 'folder-1',
        poolId: 1,
        parentFolderId: null,
        name: 'Projects',
        virtualPath: '/Projects',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    };
    const fileEntry: SelectableItem = {
      kind: 'file',
      data: {
        id: 'file-1',
        poolId: 1,
        name: 'notes.txt',
        virtualPath: '/notes.txt',
        mimeType: 'text/plain',
        folderId: null,
        sizeBytes: 12,
        accountId: 'acc-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        isTrashed: false,
      },
    };
    const trashedEntry: SelectableItem = {
      kind: 'trash',
      data: {
        id: 'file-trash',
        poolId: 1,
        name: 'old.txt',
        virtualPath: '/old.txt',
        mimeType: 'text/plain',
        folderId: null,
        sizeBytes: 8,
        accountId: 'acc-1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        isTrashed: true,
      },
    };
    const items: SelectableItem[] = [folderEntry, fileEntry, trashedEntry];

    const folderPayload = dragItem(folderEntry);
    const filePayload = dragItem(fileEntry);
    const trashPayload = dragItem(trashedEntry);

    assert.deepEqual(folderPayload, {
      kind: 'folder',
      id: 'folder-1',
      name: 'Projects',
      virtualPath: '/Projects',
    });
    assert.equal(trashPayload.isTrashed, true);
    assert.equal(filePayload.isTrashed, undefined);

    assert.deepEqual(getDragPayload(filePayload, new Set(['folder-1']), items), [filePayload]);
    assert.deepEqual(getDragPayload(filePayload, new Set(['file-1']), items), [filePayload]);
    assert.deepEqual(getDragPayload(filePayload, new Set(['folder-1', 'file-1']), items), [
      folderPayload,
      filePayload,
    ]);
    assert.deepEqual(getDragPayload(filePayload, new Set(['file-1', 'missing-id']), items), [filePayload]);
  });
});
