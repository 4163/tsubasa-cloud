import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;

function md5Hex(content: string | Buffer): string {
  return crypto.createHash('md5').update(content).digest('hex');
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 15
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('S2-4: Discrepancy detector and conflict resolution', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let MAX_SINGLE_FILE_BYTES: number;
  let ItemConflictError: typeof import('../../src/server/drive/core/errors.js').ItemConflictError;
  let evaluateLiveDriveContentMatch: typeof import('../../src/server/drive/core/errors.js').evaluateLiveDriveContentMatch;
  let setCachedRemoteFolder: typeof import('../../src/server/drive/core/mirror.js').setCachedRemoteFolder;
  let pendingAppPropertyDriveIds: typeof import('../../src/server/drive/core/localIndex.js').pendingAppPropertyDriveIds;
  let discrepancyCache: typeof import('../../src/server/drive/discrepancies/cache.js').discrepancyCache;
  let inFlightScans: typeof import('../../src/server/drive/discrepancies/cache.js').inFlightScans;
  let scanGenerationByAccount: typeof import('../../src/server/drive/discrepancies/cache.js').scanGenerationByAccount;
  let getDiscrepancyCacheDebugSnapshot: typeof import('../../src/server/drive/discrepancies/cache.js').getDiscrepancyCacheDebugSnapshot;
  let scanAccountDiscrepancies: typeof import('../../src/server/drive/discrepancies/scan.js').scanAccountDiscrepancies;
  let acceptExternalFile: typeof import('../../src/server/drive/discrepancies/actions.js').acceptExternalFile;
  let acceptAllExternalFiles: typeof import('../../src/server/drive/discrepancies/actions.js').acceptAllExternalFiles;
  let ejectFileToDriveRoot: typeof import('../../src/server/drive/discrepancies/actions.js').ejectFileToDriveRoot;
  let resolvePathConflict: typeof import('../../src/server/drive/discrepancies/conflicts.js').resolvePathConflict;
  let resolvePathConflictsBatch: typeof import('../../src/server/drive/discrepancies/conflicts.js').resolvePathConflictsBatch;
  let createApp: typeof import('../../src/server/app.js').createApp;
  let executeStreamingUpload: typeof import('../../src/server/drive/transfers/streaming.js').executeStreamingUpload;
  let drainOutbox: typeof import('../../src/server/drive/outbox/worker.js').drainOutbox;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;
  let startOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').startOutboxWorker;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.005',
      },
    });

    const [
      authMod,
      debugMod,
      storageMod,
      errorsMod,
      mirrorMod,
      syncMod,
      cacheMod,
      scanMod,
      detectorMod,
      conflictsMod,
      transferMod,
      outboxMod,
      appMod,
    ] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/storage/index.js'),
      import('../../src/server/drive/core/errors.js'),
      import('../../src/server/drive/core/mirror.js'),
      import('../../src/server/drive/core/localIndex.js'),
      import('../../src/server/drive/discrepancies/cache.js'),
      import('../../src/server/drive/discrepancies/scan.js'),
      import('../../src/server/drive/discrepancies/actions.js'),
      import('../../src/server/drive/discrepancies/conflicts.js'),
      import('../../src/server/drive/transfers/streaming.js'),
      import('../../src/server/drive/outbox/worker.js'),
      import('../../src/server/app.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    MAX_SINGLE_FILE_BYTES = storageMod.MAX_SINGLE_FILE_BYTES;
    ItemConflictError = errorsMod.ItemConflictError;
    evaluateLiveDriveContentMatch = errorsMod.evaluateLiveDriveContentMatch;
    setCachedRemoteFolder = mirrorMod.setCachedRemoteFolder;
    pendingAppPropertyDriveIds = syncMod.pendingAppPropertyDriveIds;
    discrepancyCache = cacheMod.discrepancyCache;
    inFlightScans = cacheMod.inFlightScans;
    scanGenerationByAccount = cacheMod.scanGenerationByAccount;
    getDiscrepancyCacheDebugSnapshot = cacheMod.getDiscrepancyCacheDebugSnapshot;
    scanAccountDiscrepancies = scanMod.scanAccountDiscrepancies;
    acceptExternalFile = detectorMod.acceptExternalFile;
    acceptAllExternalFiles = detectorMod.acceptAllExternalFiles;
    ejectFileToDriveRoot = detectorMod.ejectFileToDriveRoot;
    resolvePathConflict = conflictsMod.resolvePathConflict;
    resolvePathConflictsBatch = conflictsMod.resolvePathConflictsBatch;
    executeStreamingUpload = transferMod.executeStreamingUpload;
    drainOutbox = outboxMod.drainOutbox;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    startOutboxWorker = outboxMod.startOutboxWorker;
    createApp = appMod.createApp;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function registerAccountWithPoolRoot(
    accountId: string,
    email: string,
    poolId = 1
  ): { handle: FakeDriveAccountHandle; poolRootId: string } {
    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
    });

    const poolFolder = fakeDrive.seedFolder(accountId, {
      name: `_Tsubasa~ Pool ${poolId}`,
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: String(poolId),
      },
    });

    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.json`),
      JSON.stringify({
        installed: {
          client_id: handle.clientId,
          client_secret: handle.clientSecret,
          redirect_uris: ['http://localhost:3001/api/auth/callback'],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.tokens.json`),
      JSON.stringify({
        access_token: handle.accessToken,
        refresh_token: handle.refreshToken,
        expiry_date: Date.now() + 3_600_000,
      }),
      'utf8'
    );

    authPool.scan();

    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, handle.quotaLimitBytes, poolFolder.id);

    return { handle, poolRootId: poolFolder.id };
  }

  function seedLocalFolder(poolId: number, virtualPath: string): string {
    const segments = virtualPath.split('/').filter(Boolean);
    let current = '';
    let parentId: string | null = null;
    for (const segment of segments) {
      current += `/${segment}`;
      const id = `${poolId}:${current}`;
      env.sqlite
        .prepare(
          `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(id, poolId, current, segment, parentId);
      parentId = id;
    }
    return `${poolId}:${virtualPath}`;
  }

  function seedLocalFile(opts: {
    id: string;
    accountId: string;
    driveFileId: string;
    virtualPath: string;
    sizeBytes?: number;
    hash?: string | null;
  }): void {
    const parentDir = path.posix.dirname(opts.virtualPath);
    const folderId = parentDir === '/' || parentDir === '.' ? null : seedLocalFolder(1, parentDir);
    const name = path.posix.basename(opts.virtualPath);
    env.sqlite
      .prepare(
        `INSERT INTO files (
          id, pool_id, virtual_path, name, size_bytes, mime_type, hash,
          account_id, drive_file_id, folder_id, is_trashed, trashed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch())`
      )
      .run(
        opts.id,
        1,
        opts.virtualPath,
        name,
        opts.sizeBytes ?? 16,
        'text/plain',
        opts.hash ?? null,
        opts.accountId,
        opts.driveFileId,
        folderId,
        0,
        null
      );
  }

  function getFakeFile(fileId: string) {
    return fakeDrive.getFile(fileId);
  }

  it('classifies all 5 buckets deterministically with sibling tie-breaking by discrepancyType, modifiedTime, and driveFileId', async () => {
    const { poolRootId: poolRoot1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: poolRoot2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    const cleanBody = 'clean-baseline';
    const cleanFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-clean',
      name: 'clean.txt',
      parents: [poolRoot1],
      content: cleanBody,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-clean' },
    });
    seedLocalFile({
      id: 'f-clean',
      accountId: 'acc-1',
      driveFileId: cleanFile.id,
      virtualPath: '/clean.txt',
      sizeBytes: cleanBody.length,
      hash: md5Hex(cleanBody),
    });

    fakeDrive.seedFile('acc-1', {
      id: 'drv-huge',
      name: 'huge.bin',
      parents: [poolRoot1],
      content: 'x',
      sizeBytes: MAX_SINGLE_FILE_BYTES + 1,
    });

    const sharedExactBody = 'identical-bytes';
    const acc2Exact = fakeDrive.seedFile('acc-2', {
      id: 'drv-acc2-exact',
      name: 'shared-exact.txt',
      parents: [poolRoot2],
      content: sharedExactBody,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-acc2-exact' },
    });
    seedLocalFile({
      id: 'f-acc2-exact',
      accountId: 'acc-2',
      driveFileId: acc2Exact.id,
      virtualPath: '/shared-exact.txt',
      sizeBytes: sharedExactBody.length,
      hash: md5Hex(sharedExactBody),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-acc1-exact',
      name: 'shared-exact.txt',
      parents: [poolRoot1],
      content: sharedExactBody,
    });

    const acc2Diff = fakeDrive.seedFile('acc-2', {
      id: 'drv-acc2-diff',
      name: 'shared-diff.txt',
      parents: [poolRoot2],
      content: 'version-a',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-acc2-diff' },
    });
    seedLocalFile({
      id: 'f-acc2-diff',
      accountId: 'acc-2',
      driveFileId: acc2Diff.id,
      virtualPath: '/shared-diff.txt',
      sizeBytes: 'version-a'.length,
      hash: md5Hex('version-a'),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-acc1-diff',
      name: 'shared-diff.txt',
      parents: [poolRoot1],
      content: 'version-b-longer',
    });

    const tieModified = fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-type-mod',
      name: 'tie-type.txt',
      parents: [poolRoot1],
      content: 'modified-content-v2',
      modifiedTime: '2026-01-01T00:00:00.000Z',
    });
    seedLocalFile({
      id: 'f-tie-type-mod',
      accountId: 'acc-1',
      driveFileId: tieModified.id,
      virtualPath: '/old-location.txt',
      sizeBytes: 5,
      hash: md5Hex('short'),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-type-unidx',
      name: 'tie-type.txt',
      parents: [poolRoot1],
      content: 'unindexed-newer',
      modifiedTime: '2026-03-01T00:00:00.000Z',
    });

    fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-time-old',
      name: 'tie-time.txt',
      parents: [poolRoot1],
      content: 'older-copy',
      modifiedTime: '2026-01-10T00:00:00.000Z',
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-time-new',
      name: 'tie-time.txt',
      parents: [poolRoot1],
      content: 'newer-copy',
      modifiedTime: '2026-02-15T00:00:00.000Z',
    });

    const sameTs = '2026-02-20T12:00:00.000Z';
    fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-id-b',
      name: 'tie-id.txt',
      parents: [poolRoot1],
      content: 'same-body',
      modifiedTime: sameTs,
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-tie-id-a',
      name: 'tie-id.txt',
      parents: [poolRoot1],
      content: 'same-body',
      modifiedTime: sameTs,
    });

    const standaloneMod = fakeDrive.seedFile('acc-1', {
      id: 'drv-mod-solo',
      name: 'solo-mod.txt',
      parents: [poolRoot1],
      content: 'changed-bytes',
    });
    seedLocalFile({
      id: 'f-mod-solo',
      accountId: 'acc-1',
      driveFileId: standaloneMod.id,
      virtualPath: '/solo-mod.txt',
      sizeBytes: 'changed-bytes'.length,
      hash: md5Hex('original-byte'),
    });

    seedLocalFile({
      id: 'f-miss-404',
      accountId: 'acc-1',
      driveFileId: 'drv-does-not-exist',
      virtualPath: '/miss-404.txt',
      sizeBytes: 10,
    });

    const trashedRemote = fakeDrive.seedFile('acc-1', {
      id: 'drv-miss-trashed',
      name: 'miss-trashed.txt',
      parents: [poolRoot1],
      content: 'trashed',
      trashed: true,
    });
    seedLocalFile({
      id: 'f-miss-trashed',
      accountId: 'acc-1',
      driveFileId: trashedRemote.id,
      virtualPath: '/miss-trashed.txt',
      sizeBytes: 7,
    });

    const outsidePool = fakeDrive.seedFile('acc-1', {
      id: 'drv-miss-outside',
      name: 'miss-outside.txt',
      parents: ['root'],
      content: 'outside',
    });
    seedLocalFile({
      id: 'f-miss-outside',
      accountId: 'acc-1',
      driveFileId: outsidePool.id,
      virtualPath: '/miss-outside.txt',
      sizeBytes: 7,
    });

    const report = await scanAccountDiscrepancies('acc-1', true);

    assert.deepEqual(
      report.overCeiling.map((i) => i.driveFileId),
      ['drv-huge']
    );

    assert.deepEqual(
      report.modified.map((i) => ({ id: i.driveFileId, path: i.virtualPath })),
      [
        { id: 'drv-mod-solo', path: '/solo-mod.txt' },
        { id: 'drv-tie-type-mod', path: '/tie-type.txt' },
      ]
    );

    assert.deepEqual(
      report.unindexed.map((i) => ({ id: i.driveFileId, path: i.virtualPath })),
      [
        { id: 'drv-tie-id-a', path: '/tie-id.txt' },
        { id: 'drv-tie-time-new', path: '/tie-time.txt' },
      ]
    );

    assert.deepEqual(
      report.conflicts.map((c) => ({
        id: c.driveFileId,
        path: c.virtualPath,
        source: c.conflictSource,
        existingDriveId: c.existingFile.driveFileId,
        exact: c.isExactDuplicate,
      })),
      [
        {
          id: 'drv-acc1-diff',
          path: '/shared-diff.txt',
          source: 'indexed',
          existingDriveId: 'drv-acc2-diff',
          exact: false,
        },
        {
          id: 'drv-acc1-exact',
          path: '/shared-exact.txt',
          source: 'indexed',
          existingDriveId: 'drv-acc2-exact',
          exact: true,
        },
        {
          id: 'drv-tie-id-b',
          path: '/tie-id.txt',
          source: 'unindexed',
          existingDriveId: 'drv-tie-id-a',
          exact: true,
        },
        {
          id: 'drv-tie-time-old',
          path: '/tie-time.txt',
          source: 'unindexed',
          existingDriveId: 'drv-tie-time-new',
          exact: false,
        },
        {
          id: 'drv-tie-type-unidx',
          path: '/tie-type.txt',
          source: 'unindexed',
          existingDriveId: 'drv-tie-type-mod',
          exact: false,
        },
      ]
    );

    assert.deepEqual(
      report.missingRemote.map((m) => m.driveFileId),
      ['drv-does-not-exist', 'drv-miss-outside', 'drv-miss-trashed']
    );
  });

  function markPending(accountId: string, driveFileId: string): void {
    const inserted = env.sqlite.prepare(`
      INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id)
      SELECT account_id, drive_file_id, virtual_path, id FROM files WHERE account_id = ? AND drive_file_id = ?
    `).run(accountId, driveFileId);
    assert.equal(inserted.changes, 1);
    pendingAppPropertyDriveIds.add(driveFileId);
  }

  function duplicateState(driveFileId: string, accountId = 'acc-1') {
    return {
      file: env.sqlite.prepare('SELECT * FROM files WHERE account_id = ? AND drive_file_id = ?').get(accountId, driveFileId),
      pending: env.sqlite.prepare('SELECT * FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
        .get(accountId, driveFileId),
    };
  }

  function cachedConflictIds() {
    const entry = discrepancyCache.get('acc-1');
    assert.ok(entry);
    return entry.report.conflicts.map((item) => item.driveFileId);
  }

  async function seedDuplicates(ids: string[]) {
    stopOutboxWorker();
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    for (const id of ids) {
      const localId = `local-${id}`;
      const name = `${id}.txt`;
      const hash = md5Hex(id);
      const original = fakeDrive.seedFile('acc-1', { name, parents: [poolRootId], content: id });
      seedLocalFile({
        id: `original-${id}`, accountId: 'acc-1', driveFileId: original.id,
        virtualPath: `/${name}`, sizeBytes: id.length, hash,
      });
      fakeDrive.seedFile('acc-1', {
        id, name, parents: [poolRootId], content: id,
        appProperties: {
          tsubasa_managed: 'true', tsubasa_virtual_id: localId, tsubasa_checksum: hash,
          tsubasa_virtual_path: `/old-${name}`, tsubasa_folder_path: '/', unrelated: 'keep',
        },
      });
      seedLocalFile({
        id: localId, accountId: 'acc-1', driveFileId: id, virtualPath: `/old-${name}`, sizeBytes: id.length, hash,
      });
      markPending('acc-1', id);
    }
    const report = await scanAccountDiscrepancies('acc-1', true);
    assert.deepEqual(report.conflicts.filter((item) => item.isExactDuplicate).map((item) => item.driveFileId), ids);
    assert.deepEqual(cachedConflictIds(), ids);
  }

  function assertDeduplicated(id: string): void {
    const remote = getFakeFile(id);
    assert.ok(remote);
    assert.equal(remote.trashed, true);
    assert.deepEqual(remote.appProperties, { unrelated: 'keep' });
    assert.deepEqual(duplicateState(id), { file: undefined, pending: undefined });
    assert.equal(pendingAppPropertyDriveIds.has(id), false);
    assert.ok(env.sqlite.prepare('SELECT 1 FROM files WHERE id = ?').get(`original-${id}`));
  }

  it('deduplicate trashes the duplicate and clears records only for the selected account', async () => {
    const driveFileId = 'duplicate';
    registerAccountWithPoolRoot('acc-2', 'acc2@example.com');
    seedLocalFile({ id: 'other', accountId: 'acc-2', driveFileId, virtualPath: '/other.txt' });
    const report = await scanAccountDiscrepancies('acc-2', true);
    assert.deepEqual(report.missingRemote.map((item) => item.driveFileId), [driveFileId]);
    markPending('acc-2', driveFileId);
    const other = duplicateState(driveFileId, 'acc-2');
    await seedDuplicates([driveFileId, 'untouched']);

    assert.deepEqual(await resolvePathConflict('acc-1', driveFileId, 'deduplicate'), {
      resolution: 'deduplicate', accountId: 'acc-1', driveFileId,
    });
    assertDeduplicated(driveFileId);
    assert.deepEqual(cachedConflictIds(), ['untouched']);
    assert.deepEqual(duplicateState(driveFileId, 'acc-2'), other);
    assert.deepEqual(discrepancyCache.get('acc-2')?.report.missingRemote.map((item) => item.driveFileId), [driveFileId]);
  });

  function rejectDuplicateTrash(id: string) {
    return fakeDrive.addFault({
      account: 'acc-1', method: 'PATCH', pathPrefix: `/drive/v3/files/${id}`,
      status: 400, message: 'Duplicate trash rejected',
    });
  }

  function snapshotDuplicate(id: string) {
    const remote = getFakeFile(id);
    assert.ok(remote);
    const local = duplicateState(id);
    assert.ok(local.file && local.pending);
    assert.ok(pendingAppPropertyDriveIds.has(id));
    return { ...local, trashed: remote.trashed, appProperties: { ...remote.appProperties } };
  }

  it('deduplicate preserves the file, pending sync and conflict when Drive rejects trash', async () => {
    await seedDuplicates(['duplicate']);
    const before = snapshotDuplicate('duplicate');
    const fault = rejectDuplicateTrash('duplicate');
    try {
      await assert.rejects(resolvePathConflict('acc-1', 'duplicate', 'deduplicate'), /Duplicate trash rejected/);
      assert.deepEqual(snapshotDuplicate('duplicate'), before);
      assert.deepEqual(cachedConflictIds(), ['duplicate']);
    } finally {
      fakeDrive.removeFault(fault);
    }
  });

  it('batch deduplicate deletes only files that Drive successfully trashed', async () => {
    const ids = ['first', 'middle', 'third'];
    await seedDuplicates(ids);
    const before = snapshotDuplicate('middle');
    const fault = rejectDuplicateTrash('middle');
    try {
      const result = await resolvePathConflictsBatch('acc-1', ids.map((driveFileId) => ({ driveFileId })), 'deduplicate');
      assert.equal(result.resolvedCount, 2);
      assert.equal(result.failedCount, 1);
      assert.deepEqual(result.results, [
        { driveFileId: 'first', success: true },
        { driveFileId: 'middle', success: false, error: 'Duplicate trash rejected' },
        { driveFileId: 'third', success: true },
      ]);
      assertDeduplicated('first');
      assertDeduplicated('third');
      assert.deepEqual(snapshotDuplicate('middle'), before);
      assert.deepEqual(cachedConflictIds(), ['middle']);
    } finally {
      fakeDrive.removeFault(fault);
    }
  });

  for (const changedState of ['removed', 'moved', 'replaced'] as const) {
    it(`rejects an expected indexed target that was ${changedState} before replacement`, async () => {
      const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
      const old = fakeDrive.seedFile('acc-1', { name: 'stale.txt', parents: [poolRootId], content: 'old' });
      const incoming = fakeDrive.seedFile('acc-1', { name: 'stale.txt', parents: [poolRootId], content: 'new' });
      seedLocalFile({ id: 'old-local', accountId: 'acc-1', driveFileId: old.id, virtualPath: '/stale.txt', sizeBytes: 3 });
      if (changedState === 'moved') {
        env.sqlite.prepare('UPDATE files SET virtual_path = ?, name = ? WHERE id = ?').run('/moved.txt', 'moved.txt', 'old-local');
      } else {
        env.sqlite.prepare('DELETE FROM files WHERE id = ?').run('old-local');
        if (changedState === 'replaced') {
          seedLocalFile({ id: 'winner', accountId: 'acc-1', driveFileId: 'winner-drive', virtualPath: '/stale.txt', sizeBytes: 4 });
        }
      }
      fakeDrive.clearRequests();
      await assert.rejects(() => resolvePathConflict('acc-1', incoming.id, 'replace_existing', '/stale.txt', old.id, {
        source: 'indexed', fileId: 'old-local', accountId: 'acc-1', driveFileId: old.id,
      }), ItemConflictError);
      assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
      assert.equal(getFakeFile(old.id)?.trashed, false);
    });
  }

  it('rejects an expected unindexed sibling after an external rename', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const old = fakeDrive.seedFile('acc-1', { name: 'moved.txt', parents: [poolRootId], content: 'old' });
    const incoming = fakeDrive.seedFile('acc-1', { name: 'stale.txt', parents: [poolRootId], content: 'new' });
    await assert.rejects(() => resolvePathConflict('acc-1', incoming.id, 'replace_existing', '/stale.txt', old.id, {
      source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: old.id,
    }), ItemConflictError);
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
    assert.equal(getFakeFile(old.id)?.trashed, false);
  });

  for (const mode of ['single', 'batch'] as const) {
    for (const roundTrip of [false, true]) {
      it(`preserves a concurrent rename${roundTrip ? ' away and back' : ''} after a failed ${mode} keep_both PATCH and replays in order`, async () => {
        const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
        const incoming = fakeDrive.seedFile('acc-1', { name: 'race.txt', parents: [poolRootId], content: 'incoming' });
        const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, once: true });
        const fault = fakeDrive.addFault({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, status: 500 });
        stopOutboxWorker();
        const operation = mode === 'single'
          ? resolvePathConflict('acc-1', incoming.id, 'keep_both', '/race.txt').then(() => false, () => true)
          : resolvePathConflictsBatch('acc-1', [{ driveFileId: incoming.id, targetVirtualPath: '/race.txt' }], 'keep_both')
            .then((result) => result.failedCount === 1);
        try {
          await fakeDrive.waitForBarrierHit(barrier);
          const row = env.sqlite.prepare('SELECT * FROM files WHERE drive_file_id = ?').get(incoming.id) as { id: string; name: string; updated_at: number };
          const { renameItem } = await import('../../src/server/drive/operations/crud.js');
          await renameItem('file', row.id, 'newer.txt');
          if (roundTrip) {
            await renameItem('file', row.id, row.name);
            env.sqlite.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(row.updated_at, row.id);
            assert.deepEqual(env.sqlite.prepare('SELECT * FROM files WHERE id = ?').get(row.id), row);
          }
        } finally {
          fakeDrive.releaseBarrier(barrier);
        }
        assert.equal(await operation, true);
        const current = env.sqlite.prepare('SELECT virtual_path FROM files WHERE drive_file_id = ?').get(incoming.id) as { virtual_path: string };
        assert.equal(current.virtual_path, roundTrip ? '/race (copy).txt' : '/newer.txt');
        const durable = env.sqlite.prepare('SELECT payload_json FROM drive_outbox WHERE drive_file_id = ? ORDER BY rowid').all(incoming.id) as Array<{ payload_json: string }>;
        assert.equal(durable.length, roundTrip ? 3 : 2);
        assert.equal((JSON.parse(durable[0].payload_json) as { checksum: string }).checksum, md5Hex('incoming'));
        fakeDrive.removeFault(fault);
        startOutboxWorker();
        assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
        assert.equal(getFakeFile(incoming.id)?.name, roundTrip ? 'race (copy).txt' : 'newer.txt');
        assert.equal(getFakeFile(incoming.id)?.appProperties.tsubasa_checksum, md5Hex('incoming'));
      });
    }
  }

  it('preserves a provisional file after a folder rename away and back before a failed PATCH', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const docs = fakeDrive.seedFolder('acc-1', { name: 'docs', parents: [poolRootId] });
    const incoming = fakeDrive.seedFile('acc-1', { name: 'race.txt', parents: [docs.id], content: 'incoming' });
    const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, once: true });
    const fault = fakeDrive.addFault({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, status: 500 });
    stopOutboxWorker();
    const operation = resolvePathConflict('acc-1', incoming.id, 'keep_both', '/docs/race.txt').then(() => false, () => true);
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      const row = env.sqlite.prepare('SELECT * FROM files WHERE drive_file_id = ?').get(incoming.id) as { id: string; updated_at: number };
      const { renameItem } = await import('../../src/server/drive/operations/crud.js');
      await renameItem('folder', '/docs', 'temporary');
      await renameItem('folder', '/temporary', 'docs');
      env.sqlite.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(row.updated_at, row.id);
      assert.deepEqual(env.sqlite.prepare('SELECT * FROM files WHERE id = ?').get(row.id), row);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    assert.equal(await operation, true);
    assert.ok(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(incoming.id));
    fakeDrive.removeFault(fault);
    startOutboxWorker();
    assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
    assert.equal(getFakeFile(incoming.id)?.name, 'race (copy).txt');
  });

  it('rolls back a failed batch item while later sibling PATCHes remain in flight', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const docs = fakeDrive.seedFolder('acc-1', { name: 'docs', parents: [poolRootId] });
    const incoming = Array.from({ length: 12 }, (_, index) => fakeDrive.seedFile('acc-1', {
      name: `sibling-${index}.txt`, parents: [docs.id], content: `body-${index}`,
    }));
    stopOutboxWorker();
    fakeDrive.addFault({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming[0].id}`, status: 400 });
    const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming[1].id}`, once: true });
    const operation = resolvePathConflictsBatch('acc-1', incoming.map((file) => ({
      driveFileId: file.id, targetVirtualPath: `/docs/${file.name}`,
    })), 'keep_both');
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      await waitForCondition(() => !env.sqlite.prepare('SELECT 1 FROM drive_outbox WHERE drive_file_id = ?').get(incoming[0].id));
      assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(incoming[0].id), undefined);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    const result = await operation;
    assert.equal(result.failedCount, 1);
    assert.equal(result.resolvedCount, 11);
    assert.equal(env.sqlite.prepare('SELECT 1 FROM drive_outbox WHERE drive_file_id = ?').get(incoming[0].id), undefined);
    assert.equal(getFakeFile(incoming[0].id)?.name, 'sibling-0.txt');
    assert.equal(getFakeFile(incoming[0].id)?.appProperties.tsubasa_managed, undefined);
  });

  it('rejects duplicate incoming IDs in one keep_both batch', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const incoming = fakeDrive.seedFile('acc-1', { name: 'duplicate.txt', parents: [poolRootId], content: 'incoming' });
    const result = await resolvePathConflictsBatch('acc-1', [
      { driveFileId: incoming.id, targetVirtualPath: '/duplicate.txt' },
      { driveFileId: incoming.id, targetVirtualPath: '/duplicate.txt' },
    ], 'keep_both');
    assert.equal(result.resolvedCount, 1);
    assert.equal(result.failedCount, 1);
    assert.equal(result.results[0].virtualPath, '/duplicate (copy).txt');
    assert.equal(result.results[1].success, false);
    assert.equal(getFakeFile(incoming.id)?.name, 'duplicate (copy).txt');
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM files WHERE drive_file_id = ?').get(incoming.id) as { count: number }).count, 1);
  });

  it('rejects replacement while the target has older queued work in another account', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    registerAccountWithPoolRoot('acc-2', 'acc2@example.com');
    const incoming = fakeDrive.seedFile('acc-1', { name: 'busy.txt', parents: [poolRootId], content: 'new' });
    seedLocalFile({ id: 'old-local', accountId: 'acc-2', driveFileId: 'old-drive', virtualPath: '/busy.txt', sizeBytes: 3 });
    stopOutboxWorker();
    const { enqueueDriveOutbox } = await import('../../src/server/drive/outbox/worker.js');
    enqueueDriveOutbox([{ accountId: 'acc-2', poolId: 1, opType: 'file_rename', driveFileId: 'old-drive',
      payload: { fileId: 'old-local', driveFileId: 'old-drive', newName: 'busy.txt', newVirtualPath: '/busy.txt' } }]);
    await assert.rejects(() => resolvePathConflict('acc-1', incoming.id, 'replace_existing', '/busy.txt', 'old-drive', {
      source: 'indexed', fileId: 'old-local', accountId: 'acc-2', driveFileId: 'old-drive',
    }), ItemConflictError);
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
  });

  it('keeps an unindexed target safe if it moves while the incoming PATCH is in flight', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const old = fakeDrive.seedFile('acc-1', { name: 'shared.txt', parents: [poolRootId], content: 'old' });
    const incoming = fakeDrive.seedFile('acc-1', { name: 'shared.txt', parents: [poolRootId], content: 'new' });
    const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, once: true });
    stopOutboxWorker();
    const operation = resolvePathConflict('acc-1', incoming.id, 'replace_existing', '/shared.txt', old.id, {
      source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: old.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      fakeDrive.mutateFile('acc-1', old.id, { name: 'moved.txt' });
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    await operation;
    assert.equal(getFakeFile(old.id)?.trashed, false);
    const remaining = env.sqlite.prepare('SELECT op_type FROM drive_outbox WHERE drive_file_id = ?').get(old.id) as { op_type: string };
    assert.equal(remaining.op_type, 'file_trash');
  });

  it('recovers an interrupted replacement PATCH with checksum before trashing its old target', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const old = fakeDrive.seedFile('acc-1', { name: 'old.txt', parents: [poolRootId], content: 'old' });
    const incoming = fakeDrive.seedFile('acc-1', { name: 'incoming.txt', parents: [poolRootId], content: 'new' });
    seedLocalFile({ id: 'old-local', accountId: 'acc-1', driveFileId: old.id, virtualPath: '/old.txt', sizeBytes: 3 });
    const { captureCommitSnapshot, persistCommittedPatch } = await import('../../src/server/drive/discrepancies/provisional.js');
    const { upsertIndexedFileInCurrentTx } = await import('../../src/server/drive/discrepancies/indexing.js');
    stopOutboxWorker();
    env.sqlite.transaction(() => {
      const snapshot = captureCommitSnapshot(1, 'acc-1', incoming.id, '/old.txt', 'old-local');
      upsertIndexedFileInCurrentTx({ poolId: 1, accountId: 'acc-1', driveFileId: incoming.id, virtualPath: '/old.txt',
        sizeBytes: 3, mimeType: 'text/plain', hash: md5Hex('new'), resolvedFileId: 'incoming-local',
        replacedActiveFile: { id: 'old-local', accountId: 'acc-1', driveFileId: old.id } });
      persistCommittedPatch(snapshot, 1, { fileId: 'incoming-local', driveFileId: incoming.id, newName: 'old.txt',
        newVirtualPath: '/old.txt', checksum: md5Hex('new'),
        conditionalTrash: { fileId: 'old-local', accountId: 'acc-1', poolId: 1, driveFileId: old.id, virtualPath: '/old.txt' } });
    }).immediate();
    assert.equal(getFakeFile(old.id)?.trashed, false);
    const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${incoming.id}`, once: true });
    startOutboxWorker();
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      assert.equal(getFakeFile(old.id)?.trashed, false);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
    assert.equal(getFakeFile(incoming.id)?.name, 'old.txt');
    assert.equal(getFakeFile(incoming.id)?.appProperties.tsubasa_checksum, md5Hex('new'));
    assert.equal(getFakeFile(old.id)?.trashed, true);
  });

  it('replace_existing rolls back cleanly on Drive step 2 failure and never trashes active file', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const activeDrive = fakeDrive.seedFile('acc-1', {
      id: 'drv-active',
      name: 'doc.txt',
      parents: [poolRootId],
      content: 'active-v1',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'file-active' },
    });
    seedLocalFile({
      id: 'file-active',
      accountId: 'acc-1',
      driveFileId: activeDrive.id,
      virtualPath: '/doc.txt',
      sizeBytes: 'active-v1'.length,
      hash: md5Hex('active-v1'),
    });

    const incomingDrive = fakeDrive.seedFile('acc-1', {
      id: 'drv-incoming',
      name: 'doc.txt',
      parents: [poolRootId],
      content: 'incoming-v2-updated',
    });

    const faultId = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${incomingDrive.id}`,
      status: 500,
      message: 'Injected step-2 Drive failure',
    });

    await assert.rejects(
      () => resolvePathConflict('acc-1', incomingDrive.id, 'replace_existing', '/doc.txt'),
      /500|Injected step-2 Drive failure/i
    );

    const activeAfterFail = getFakeFile(activeDrive.id);
    assert.ok(activeAfterFail);
    assert.equal(activeAfterFail.trashed, false);
    assert.equal(activeAfterFail.appProperties.tsubasa_managed, 'true');
    assert.equal(activeAfterFail.appProperties.tsubasa_virtual_id, 'file-active');

    const incomingAfterFail = getFakeFile(incomingDrive.id);
    assert.ok(incomingAfterFail);
    assert.equal(incomingAfterFail.trashed, false);
    assert.equal(incomingAfterFail.appProperties.tsubasa_managed, undefined);

    const activeSqlRow = env.sqlite
      .prepare('SELECT id, drive_file_id, size_bytes FROM files WHERE pool_id = 1 AND virtual_path = ? AND is_trashed = 0')
      .get('/doc.txt') as { id: string; drive_file_id: string; size_bytes: number } | undefined;
    assert.deepEqual(activeSqlRow, {
      id: 'file-active',
      drive_file_id: 'drv-active',
      size_bytes: 'active-v1'.length,
    });

    const pendingCount = (
      env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM pending_drive_sync').get() as { cnt: number }
    ).cnt;
    assert.equal(pendingCount, 0);

    fakeDrive.removeFault(faultId);
    const resolved = await resolvePathConflict('acc-1', incomingDrive.id, 'replace_existing', '/doc.txt');
    assert.equal(resolved.resolution, 'replace_existing');
    assert.equal(resolved.replacedDriveFileId, activeDrive.id);

    assert.equal(getFakeFile(activeDrive.id)?.trashed, true);
    assert.equal(getFakeFile(activeDrive.id)?.appProperties.tsubasa_managed, undefined);
    assert.equal(getFakeFile(incomingDrive.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(
      (
        env.sqlite
          .prepare('SELECT drive_file_id FROM files WHERE pool_id = 1 AND virtual_path = ? AND is_trashed = 0')
          .get('/doc.txt') as { drive_file_id: string }
      ).drive_file_id,
      incomingDrive.id
    );
  });

  it('replace_existing aborts before any Drive mutation on concurrent SQLite ItemConflictError', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const oldActive = fakeDrive.seedFile('acc-1', {
      id: 'drv-old-active',
      name: 'race.txt',
      parents: [poolRootId],
      content: 'old-v1',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'file-old' },
    });
    seedLocalFile({
      id: 'file-old',
      accountId: 'acc-1',
      driveFileId: oldActive.id,
      virtualPath: '/race.txt',
      sizeBytes: 6,
    });

    const incoming = fakeDrive.seedFile('acc-1', {
      id: 'drv-race-incoming',
      name: 'race.txt',
      parents: [poolRootId],
      content: 'incoming-v2',
    });

    const concurrentWinner = fakeDrive.seedFile('acc-1', {
      id: 'drv-concurrent-winner',
      name: 'race.txt',
      parents: [poolRootId],
      content: 'concurrent-v3',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'file-concurrent' },
    });

    const barrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${incoming.id}`,
      once: true,
    });

    fakeDrive.clearRequests();
    const resolvePromise = resolvePathConflict(
      'acc-1',
      incoming.id,
      'replace_existing',
      '/race.txt',
      oldActive.id
    );

    await fakeDrive.waitForBarrierHit(barrierId);

    env.sqlite.prepare('DELETE FROM files WHERE id = ?').run('file-old');
    seedLocalFile({
      id: 'file-concurrent',
      accountId: 'acc-1',
      driveFileId: concurrentWinner.id,
      virtualPath: '/race.txt',
      sizeBytes: 13,
    });

    fakeDrive.releaseBarrier(barrierId);

    await assert.rejects(() => resolvePromise, ItemConflictError);

    const patchRequests = fakeDrive.getRequests({ method: 'PATCH' });
    assert.equal(patchRequests.length, 0);
    assert.equal(getFakeFile(oldActive.id)?.trashed, false);
    assert.equal(getFakeFile(concurrentWinner.id)?.trashed, false);
    assert.equal(getFakeFile(incoming.id)?.appProperties.tsubasa_managed, undefined);
  });

  it('replace_existing enqueues file_trash with virtualPath when Drive trash step fails, then drains cleanly', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const docsFolder = fakeDrive.seedFolder('acc-1', {
      name: 'docs',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });

    const oldActive = fakeDrive.seedFile('acc-1', {
      id: 'drv-docs-old',
      name: 'spec.txt',
      parents: [docsFolder.id],
      content: 'old-spec',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'file-docs-old' },
    });
    seedLocalFile({
      id: 'file-docs-old',
      accountId: 'acc-1',
      driveFileId: oldActive.id,
      virtualPath: '/docs/spec.txt',
      sizeBytes: 8,
    });

    const incoming = fakeDrive.seedFile('acc-1', {
      id: 'drv-docs-new',
      name: 'spec.txt',
      parents: [docsFolder.id],
      content: 'new-spec-v2',
    });

    stopOutboxWorker();
    const faultId = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${oldActive.id}`,
      status: 500,
    });

    const res = await resolvePathConflict('acc-1', incoming.id, 'replace_existing', '/docs/spec.txt');
    assert.equal(res.replacedDriveFileId, oldActive.id);
    assert.equal(getFakeFile(incoming.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(getFakeFile(oldActive.id)?.trashed, false);

    const outboxRow = env.sqlite
      .prepare('SELECT op_type, drive_file_id, payload_json FROM drive_outbox WHERE drive_file_id = ?')
      .get(oldActive.id) as { op_type: string; drive_file_id: string; payload_json: string } | undefined;
    assert.ok(outboxRow);
    assert.equal(outboxRow.op_type, 'file_trash');
    const payload = JSON.parse(outboxRow.payload_json) as {
      clearAppProperties?: boolean;
      virtualPath?: string;
    };
    assert.equal(payload.clearAppProperties, true);
    assert.equal(payload.virtualPath, '/docs/spec.txt');

    fakeDrive.removeFault(faultId);
    startOutboxWorker();
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(getFakeFile(oldActive.id)?.trashed, true);
    assert.equal(getFakeFile(oldActive.id)?.appProperties.tsubasa_managed, undefined);
  });

  it('single and batch keep_both prevent renamed Drive orphans under Drive failures and concurrent path races', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const baseFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-base',
      name: 'note.txt',
      parents: [poolRootId],
      content: 'base',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-base' },
    });
    seedLocalFile({
      id: 'f-base',
      accountId: 'acc-1',
      driveFileId: baseFile.id,
      virtualPath: '/note.txt',
      sizeBytes: 4,
    });

    const singleConflict = fakeDrive.seedFile('acc-1', {
      id: 'drv-single-kb',
      name: 'note.txt',
      parents: [poolRootId],
      content: 'conflict-1',
    });

    const singleFault = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${singleConflict.id}`,
      status: 500,
    });

    await assert.rejects(
      () => resolvePathConflict('acc-1', singleConflict.id, 'keep_both', '/note.txt'),
      /500/i
    );

    assert.equal(getFakeFile(singleConflict.id)?.name, 'note.txt');
    assert.equal(getFakeFile(singleConflict.id)?.appProperties.tsubasa_managed, undefined);
    assert.equal(
      env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(singleConflict.id),
      undefined
    );
    fakeDrive.removeFault(singleFault);

    const getBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${singleConflict.id}`,
      once: true,
    });
    const singlePromise = resolvePathConflict('acc-1', singleConflict.id, 'keep_both', '/note.txt');
    await fakeDrive.waitForBarrierHit(getBarrier);

    const racerDrive = fakeDrive.seedFile('acc-1', {
      id: 'drv-racer-copy',
      name: 'note (copy).txt',
      parents: [poolRootId],
      content: 'racer',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-racer' },
    });
    seedLocalFile({
      id: 'f-racer',
      accountId: 'acc-1',
      driveFileId: racerDrive.id,
      virtualPath: '/note (copy).txt',
      sizeBytes: 5,
    });

    fakeDrive.releaseBarrier(getBarrier);
    const singleRes = await singlePromise;
    assert.equal(singleRes.virtualPath, '/note (copy 2).txt');
    assert.equal(getFakeFile(singleConflict.id)?.name, 'note (copy 2).txt');
    assert.equal(getFakeFile(singleConflict.id)?.appProperties.tsubasa_managed, 'true');

    const batch1 = fakeDrive.seedFile('acc-1', {
      id: 'drv-b1',
      name: 'batch.txt',
      parents: [poolRootId],
      content: 'b1',
    });
    const batch2 = fakeDrive.seedFile('acc-1', {
      id: 'drv-b2',
      name: 'batch.txt',
      parents: [poolRootId],
      content: 'b2',
    });
    const batch3 = fakeDrive.seedFile('acc-1', {
      id: 'drv-b3',
      name: 'batch.txt',
      parents: [poolRootId],
      content: 'b3',
    });
    const batchBase = fakeDrive.seedFile('acc-1', {
      id: 'drv-batch-base',
      name: 'batch.txt',
      parents: [poolRootId],
      content: 'batch-base',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-batch-base' },
    });
    seedLocalFile({
      id: 'f-batch-base',
      accountId: 'acc-1',
      driveFileId: batchBase.id,
      virtualPath: '/batch.txt',
      sizeBytes: 10,
    });

    const batchGetBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${batch1.id}`,
      once: true,
    });
    const batch2Fault = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${batch2.id}`,
      status: 500,
    });

    const batchPromise = resolvePathConflictsBatch(
      'acc-1',
      [
        { driveFileId: batch1.id, targetVirtualPath: '/batch.txt' },
        { driveFileId: batch2.id, targetVirtualPath: '/batch.txt' },
        { driveFileId: batch3.id, targetVirtualPath: '/batch.txt' },
      ],
      'keep_both'
    );
    await fakeDrive.waitForBarrierHit(batchGetBarrier);

    const batchRacer = fakeDrive.seedFile('acc-1', {
      id: 'drv-batch-racer',
      name: 'batch (copy).txt',
      parents: [poolRootId],
      content: 'batch-racer',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-batch-racer' },
    });
    seedLocalFile({
      id: 'f-batch-racer',
      accountId: 'acc-1',
      driveFileId: batchRacer.id,
      virtualPath: '/batch (copy).txt',
      sizeBytes: 11,
    });
    fakeDrive.releaseBarrier(batchGetBarrier);

    const batchRes = await batchPromise;
    fakeDrive.removeFault(batch2Fault);

    assert.equal(batchRes.resolvedCount, 2);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(batchRes.results[0].success, true);
    assert.equal(batchRes.results[0].virtualPath, '/batch (copy 2).txt');
    assert.equal(batchRes.results[1].success, false);
    assert.equal(batchRes.results[2].success, true);
    assert.equal(batchRes.results[2].virtualPath, '/batch (copy 4).txt');

    assert.equal(getFakeFile(batch2.id)?.name, 'batch.txt');
    assert.equal(getFakeFile(batch2.id)?.appProperties.tsubasa_managed, undefined);
    assert.equal(
      env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(batch2.id),
      undefined
    );
    assert.equal(getFakeFile(batch1.id)?.name, 'batch (copy 2).txt');
    assert.equal(getFakeFile(batch3.id)?.name, 'batch (copy 4).txt');
  });

  it('replace_existing trashes competing unindexed sibling even after 30s discrepancyCache expiry', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const sibPrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-sib-primary',
      name: 'dup.txt',
      parents: [poolRootId],
      content: 'newer-primary',
      modifiedTime: '2026-03-01T10:00:00.000Z',
    });
    const sibConflict = fakeDrive.seedFile('acc-1', {
      id: 'drv-sib-conflict',
      name: 'dup.txt',
      parents: [poolRootId],
      content: 'older-conflict',
      modifiedTime: '2026-02-01T10:00:00.000Z',
    });

    const initialReport = await scanAccountDiscrepancies('acc-1', true);
    assert.deepEqual(
      initialReport.unindexed.map((u) => u.driveFileId),
      [sibPrimary.id]
    );
    assert.deepEqual(
      initialReport.conflicts.map((c) => ({ id: c.driveFileId, source: c.conflictSource })),
      [{ id: sibConflict.id, source: 'unindexed' }]
    );

    const cacheEntry = discrepancyCache.get('acc-1');
    assert.ok(cacheEntry);
    cacheEntry.expiresAt = Date.now() - 1;

    const resolved = await resolvePathConflict('acc-1', sibConflict.id, 'replace_existing', '/dup.txt');
    assert.equal(resolved.replacedDriveFileId, sibPrimary.id);
    assert.equal(getFakeFile(sibPrimary.id)?.trashed, true);
    assert.equal(getFakeFile(sibPrimary.id)?.appProperties.tsubasa_managed, undefined);
    assert.equal(getFakeFile(sibConflict.id)?.trashed, false);
    assert.equal(getFakeFile(sibConflict.id)?.appProperties.tsubasa_managed, 'true');

    const followUp = await scanAccountDiscrepancies('acc-1', true);
    assert.equal(followUp.conflicts.length, 0);
    assert.equal(followUp.unindexed.length, 0);
    assert.equal(followUp.missingRemote.length, 0);
  });

  it('ejectFileToDriveRoot fetches live parents after external folder move instead of trusting stale cache', async () => {
    const { handle, poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const subA = fakeDrive.seedFolder('acc-1', { name: 'subA', parents: [poolRootId] });
    const subB = fakeDrive.seedFolder('acc-1', { name: 'subB', parents: [poolRootId] });
    const movedFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-eject-moved',
      name: 'stray.txt',
      parents: [subA.id],
      content: 'stray-data',
    });

    const report = await scanAccountDiscrepancies('acc-1', true);
    assert.deepEqual(
      report.unindexed.map((u) => u.driveFileId),
      [movedFile.id]
    );

    fakeDrive.mutateFile('acc-1', movedFile.id, {
      removeParents: [subA.id],
      addParents: [subB.id],
    });

    await ejectFileToDriveRoot('acc-1', movedFile.id);

    const ejected = getFakeFile(movedFile.id);
    assert.ok(ejected);
    assert.deepEqual(ejected.parents, [handle.rootFolderId]);
    assert.equal(ejected.appProperties.tsubasa_managed, undefined);

    const followUp = await scanAccountDiscrepancies('acc-1', true);
    assert.equal(followUp.unindexed.length, 0);
  });

  it('guards concurrent uploads into newly mirrored folders and pending syncs from missingRemote false positives', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const baseBody = 'already-indexed';
    const baseDrive = fakeDrive.seedFile('acc-1', {
      id: 'drv-existing-base',
      name: 'base.txt',
      parents: [poolRootId],
      content: baseBody,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-existing-base' },
    });
    seedLocalFile({
      id: 'f-existing-base',
      accountId: 'acc-1',
      driveFileId: baseDrive.id,
      virtualPath: '/base.txt',
      sizeBytes: baseBody.length,
      hash: md5Hex(baseBody),
    });

    const movedBody = 'relocated-mid-scan';
    const movedDrive = fakeDrive.seedFile('acc-1', {
      id: 'drv-moved-mid-scan',
      name: 'relocated.txt',
      parents: [poolRootId],
      content: movedBody,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-moved-mid-scan' },
    });
    seedLocalFile({
      id: 'f-moved-mid-scan',
      accountId: 'acc-1',
      driveFileId: movedDrive.id,
      virtualPath: '/relocated.txt',
      sizeBytes: movedBody.length,
      hash: md5Hex(movedBody),
    });

    seedLocalFile({
      id: 'f-pending-sync',
      accountId: 'acc-1',
      driveFileId: 'drv-pending-sync',
      virtualPath: '/pending.txt',
      sizeBytes: 12,
    });
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at)
         VALUES (?, ?, ?, ?, 0, ?)`
      )
      .run('acc-1', 'drv-pending-sync', '/pending.txt', 'f-pending-sync', Date.now() + 60_000);

    const listBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: {
        q: `('${poolRootId}' in parents) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      },
      once: true,
    });

    const scanPromise = scanAccountDiscrepancies('acc-1', true);
    await fakeDrive.waitForBarrierHit(listBarrier);

    const uploadPayload = Buffer.from('concurrent-upload-bytes', 'utf8');
    const uploaded = await executeStreamingUpload(
      {
        virtualPath: '/fresh-dir/concurrent.txt',
        sizeBytes: uploadPayload.length,
        mimeType: 'text/plain',
        poolId: 1,
      },
      Readable.toWeb(Readable.from([uploadPayload])) as ReadableStream<Uint8Array>
    );
    assert.equal(uploaded.virtualPath, '/fresh-dir/concurrent.txt');

    const freshFolder = fakeDrive
      .getState()
      .files.find((f) => f.name === 'fresh-dir' && f.mimeType === 'application/vnd.google-apps.folder');
    assert.ok(freshFolder);
    fakeDrive.mutateFile('acc-1', movedDrive.id, {
      removeParents: [poolRootId],
      addParents: [freshFolder.id],
    });

    fakeDrive.releaseBarrier(listBarrier);
    const report = await scanPromise;

    assert.equal(report.missingRemote.length, 0);
    assert.equal(report.unindexed.length, 0);
    assert.equal(report.conflicts.length, 0);
  });

  it('retries failed pending_drive_sync stamps via drainOutbox and cleans up 404 rows immediately', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const retryFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-retry-stamp',
      name: 'retry.txt',
      parents: [poolRootId],
      content: 'retry-content',
    });

    const faultId = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${retryFile.id}`,
      status: 500,
      message: 'Temporary stamp error',
    });

    const accepted = await acceptExternalFile('acc-1', retryFile.id, '/retry.txt', {
      name: 'retry.txt',
      sizeBytes: 'retry-content'.length,
      mimeType: 'text/plain',
      hash: md5Hex('retry-content'),
    });

    await waitForCondition(() => {
      const row = env.sqlite
        .prepare('SELECT attempts, last_error FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
        .get('acc-1', retryFile.id) as { attempts: number; last_error: string | null } | undefined;
      return Boolean(row && row.attempts >= 1 && !pendingAppPropertyDriveIds.has(retryFile.id));
    });

    const failedRow = env.sqlite
      .prepare('SELECT last_error FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
      .get('acc-1', retryFile.id) as { last_error: string | null };
    assert.match(failedRow.last_error ?? '', /500|Temporary stamp error/i);

    fakeDrive.removeFault(faultId);
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(
      env.sqlite
        .prepare('SELECT 1 FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
        .get('acc-1', retryFile.id),
      undefined
    );
    assert.equal(getFakeFile(retryFile.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(getFakeFile(retryFile.id)?.appProperties.tsubasa_virtual_id, accepted.id);

    const goneFastId = 'drv-gone-fast';
    fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${goneFastId}`,
      status: 404,
      message: 'File not found',
    });

    await acceptExternalFile('acc-1', goneFastId, '/gone-fast.txt', {
      name: 'gone-fast.txt',
      sizeBytes: 5,
      mimeType: 'text/plain',
      hash: null,
    });

    await waitForCondition(() => {
      const row = env.sqlite
        .prepare('SELECT 1 FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
        .get('acc-1', goneFastId);
      return row === undefined && !pendingAppPropertyDriveIds.has(goneFastId);
    });
  });

  it('sets updatedAtSource provenance and prevents Google Workspace or hashless files from being exact duplicates', async () => {
    assert.equal(
      evaluateLiveDriveContentMatch(
        { size: '0', mimeType: 'application/vnd.google-apps.document', md5Checksum: md5Hex('') },
        { size: '0', mimeType: 'application/vnd.google-apps.document', md5Checksum: md5Hex('') }
      ),
      'unverified'
    );
    assert.equal(
      evaluateLiveDriveContentMatch(
        { size: '0', mimeType: 'application/octet-stream', md5Checksum: null, sha256Checksum: null },
        { size: '0', mimeType: 'application/octet-stream', md5Checksum: null, sha256Checksum: null }
      ),
      'unverified'
    );
    assert.equal(
      evaluateLiveDriveContentMatch(
        { size: '0', mimeType: 'application/octet-stream', md5Checksum: md5Hex('') },
        { size: '0', mimeType: 'application/octet-stream', md5Checksum: md5Hex('') }
      ),
      'identical'
    );
    assert.equal(
      evaluateLiveDriveContentMatch(
        { size: '12', mimeType: 'text/plain', md5Checksum: md5Hex('same'), sha256Checksum: 'aaa' },
        { size: '12', mimeType: 'text/plain', md5Checksum: md5Hex('same'), sha256Checksum: 'bbb' }
      ),
      'different'
    );
    assert.equal(
      evaluateLiveDriveContentMatch(
        { size: '12', mimeType: 'text/plain', sha256Checksum: 'abc123' },
        { size: '12', mimeType: 'text/plain', sha256Checksum: 'ABC123' }
      ),
      'identical'
    );

    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const indexedBase = fakeDrive.seedFile('acc-1', {
      id: 'drv-idx-base',
      name: 'indexed-exact.bin',
      parents: [poolRootId],
      content: 'exact-payload',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-idx-base' },
    });
    seedLocalFile({
      id: 'f-idx-base',
      accountId: 'acc-1',
      driveFileId: indexedBase.id,
      virtualPath: '/indexed-exact.bin',
      sizeBytes: 'exact-payload'.length,
      hash: md5Hex('exact-payload'),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-idx-dup',
      name: 'indexed-exact.bin',
      parents: [poolRootId],
      content: 'exact-payload',
    });

    fakeDrive.seedFile('acc-1', {
      id: 'drv-gdoc-1',
      name: 'notes',
      mimeType: 'application/vnd.google-apps.document',
      parents: [poolRootId],
      content: '',
      modifiedTime: '2026-04-02T00:00:00.000Z',
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-gdoc-2',
      name: 'notes',
      mimeType: 'application/vnd.google-apps.document',
      parents: [poolRootId],
      content: '',
      modifiedTime: '2026-04-01T00:00:00.000Z',
    });

    fakeDrive.seedFile('acc-1', {
      id: 'drv-zero-1',
      name: 'empty.bin',
      mimeType: 'application/octet-stream',
      parents: [poolRootId],
      content: '',
      modifiedTime: '2026-04-02T00:00:00.000Z',
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-zero-2',
      name: 'empty.bin',
      mimeType: 'application/octet-stream',
      parents: [poolRootId],
      content: '',
      modifiedTime: '2026-04-01T00:00:00.000Z',
    });

    const report = await scanAccountDiscrepancies('acc-1', true);
    const byId = new Map(report.conflicts.map((c) => [c.driveFileId, c]));

    assert.equal(byId.get('drv-idx-dup')?.isExactDuplicate, true);
    assert.equal(byId.get('drv-idx-dup')?.existingFile.updatedAtSource, 'index');
    assert.equal(byId.get('drv-gdoc-2')?.isExactDuplicate, false);
    assert.equal(byId.get('drv-gdoc-2')?.existingFile.updatedAtSource, 'drive');
    assert.equal(byId.get('drv-zero-2')?.isExactDuplicate, true);
    assert.equal(byId.get('drv-zero-2')?.existingFile.updatedAtSource, 'drive');
  });

  it('promotes cached unindexed conflict targets on acceptExternalFile and acceptAllExternalFiles (warm and expired cache)', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const singlePrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-single-pri',
      name: 'single.wav',
      parents: [poolRootId],
      content: 'single-audio',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const singleDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-single-dup',
      name: 'single.wav',
      parents: [poolRootId],
      content: 'single-audio',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });

    const scan1 = await scanAccountDiscrepancies('acc-1', true);
    const singleConflictBefore = scan1.conflicts.find((c) => c.driveFileId === singleDup.id);
    assert.ok(singleConflictBefore);
    assert.equal(singleConflictBefore.conflictSource, 'unindexed');
    assert.equal(singleConflictBefore.existingFile.fileId, '');
    assert.equal(singleConflictBefore.existingFile.updatedAt, '2026-10-28T16:02:31.000Z');
    assert.equal(singleConflictBefore.existingFile.updatedAtSource, 'drive');

    const acceptedSingle = await acceptExternalFile('acc-1', singlePrimary.id, '/single.wav');
    const cachedAfterSingle = discrepancyCache.get('acc-1')?.report.conflicts.find((c) => c.driveFileId === singleDup.id);
    assert.ok(cachedAfterSingle);
    assert.equal(cachedAfterSingle.conflictSource, 'indexed');
    assert.equal(cachedAfterSingle.existingFile.fileId, acceptedSingle.id);
    assert.equal(cachedAfterSingle.existingFile.updatedAt, '2026-10-28T16:02:31.000Z');
    assert.equal(cachedAfterSingle.existingFile.updatedAtSource, 'drive');

    const replacedAfterSingle = await resolvePathConflict('acc-1', singleDup.id, 'replace_existing', '/single.wav', singlePrimary.id, {
      source: 'indexed',
      fileId: acceptedSingle.id,
      accountId: 'acc-1',
      driveFileId: singlePrimary.id,
    });
    assert.equal(replacedAfterSingle.replacedDriveFileId, singlePrimary.id);
    assert.equal(getFakeFile(singlePrimary.id)?.trashed, true);

    const bulkPrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-bulk-pri',
      name: 'bulk.wav',
      parents: [poolRootId],
      content: 'bulk-audio',
      modifiedTime: '2026-10-28T16:05:10.000Z',
    });
    const bulkDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-bulk-dup',
      name: 'bulk.wav',
      parents: [poolRootId],
      content: 'bulk-audio',
      modifiedTime: '2026-10-28T16:05:01.000Z',
    });

    const scan2 = await scanAccountDiscrepancies('acc-1', true);
    const bulkPrimaryItem = scan2.unindexed.find((u) => u.driveFileId === bulkPrimary.id);
    assert.ok(bulkPrimaryItem);

    discrepancyCache.delete('acc-1');
    const bulkRes = await acceptAllExternalFiles('acc-1', [bulkPrimaryItem], [bulkPrimary.id]);
    assert.equal(bulkRes.acceptedCount, 1);
    assert.equal(bulkRes.skippedConflicts.length, 0);
    assert.equal(bulkRes.promotedTargets.length, 1);
    assert.equal(bulkRes.promotedTargets[0].driveFileId, bulkPrimary.id);
    assert.equal(bulkRes.promotedTargets[0].virtualPath, '/bulk.wav');
    assert.ok(bulkRes.promotedTargets[0].fileId.length > 0);

    const replacedAfterBulk = await resolvePathConflict('acc-1', bulkDup.id, 'replace_existing', '/bulk.wav', bulkPrimary.id, {
      source: 'indexed',
      fileId: bulkRes.promotedTargets[0].fileId,
      accountId: 'acc-1',
      driveFileId: bulkPrimary.id,
    });
    assert.equal(replacedAfterBulk.replacedDriveFileId, bulkPrimary.id);
    assert.equal(getFakeFile(bulkPrimary.id)?.trashed, true);
  });

  it('revalidates live Drive metadata on deduplicate for unindexed, cross-account indexed, modified-primary, duplicate folders, and requireExactMatch=false', async () => {
    const { poolRootId: root1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: root2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    const assetsA = fakeDrive.seedFolder('acc-1', { name: 'assets', parents: [root1] });
    const assetsB = fakeDrive.seedFolder('acc-1', { name: 'assets', parents: [root1] });
    const dupFolderPrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-dupfolder-pri',
      name: 'same.wav',
      parents: [assetsA.id],
      content: 'dup-folder-bytes',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const dupFolderExtra = fakeDrive.seedFile('acc-1', {
      id: 'drv-dupfolder-extra',
      name: 'same.wav',
      parents: [assetsB.id],
      content: 'dup-folder-bytes',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });
    const dupFolderScan = await scanAccountDiscrepancies('acc-1', true);
    const dupFolderConflict = dupFolderScan.conflicts.find((c) => c.driveFileId === dupFolderExtra.id);
    assert.ok(dupFolderConflict);
    assert.equal(dupFolderConflict.conflictSource, 'unindexed');
    assert.equal(dupFolderConflict.isExactDuplicate, true);
    discrepancyCache.delete('acc-1');

    await resolvePathConflict('acc-1', dupFolderExtra.id, 'deduplicate', '/assets/same.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: dupFolderPrimary.id,
    });
    assert.equal(getFakeFile(dupFolderExtra.id)?.trashed, true);
    assert.equal(getFakeFile(dupFolderPrimary.id)?.trashed, false);

    const crossKept = fakeDrive.seedFile('acc-2', {
      id: 'drv-cross-kept',
      name: 'cross.bin',
      parents: [root2],
      content: 'cross-account-identical',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-cross-kept' },
    });
    seedLocalFile({
      id: 'f-cross-kept',
      accountId: 'acc-2',
      driveFileId: crossKept.id,
      virtualPath: '/cross.bin',
      sizeBytes: 'cross-account-identical'.length,
      hash: md5Hex('cross-account-identical'),
    });
    const crossDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-cross-dup',
      name: 'cross.bin',
      parents: [root1],
      content: 'cross-account-identical',
    });

    await resolvePathConflict('acc-1', crossDup.id, 'deduplicate', '/cross.bin', undefined, {
      source: 'indexed',
      fileId: 'f-cross-kept',
      accountId: 'acc-2',
      driveFileId: crossKept.id,
    });
    assert.equal(getFakeFile(crossDup.id)?.trashed, true);
    assert.equal(getFakeFile(crossKept.id)?.trashed, false);

    const modPrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-mod-pri',
      name: 'moved-pri.wav',
      parents: [root1],
      content: 'mod-primary-bytes',
      modifiedTime: '2026-10-28T16:00:00.000Z',
    });
    seedLocalFile({
      id: 'f-mod-pri',
      accountId: 'acc-1',
      driveFileId: modPrimary.id,
      virtualPath: '/old-mod-pri.wav',
      sizeBytes: 3,
      hash: md5Hex('old'),
    });
    const modDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-mod-dup',
      name: 'moved-pri.wav',
      parents: [root1],
      content: 'mod-primary-bytes',
      modifiedTime: '2026-10-28T16:05:00.000Z',
    });
    await resolvePathConflict('acc-1', modDup.id, 'deduplicate', '/moved-pri.wav', undefined, {
      source: 'unindexed',
      fileId: 'f-mod-pri',
      accountId: 'acc-1',
      driveFileId: modPrimary.id,
    });
    assert.equal(getFakeFile(modDup.id)?.trashed, true);
    assert.equal(getFakeFile(modPrimary.id)?.trashed, false);

    const diffKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-diff-kept',
      name: 'notes.gdoc',
      mimeType: 'application/vnd.google-apps.document',
      parents: [root1],
      content: 'v1',
    });
    const diffDiscard = fakeDrive.seedFile('acc-1', {
      id: 'drv-diff-discard',
      name: 'notes.gdoc',
      mimeType: 'application/vnd.google-apps.document',
      parents: [root1],
      content: 'v2-longer',
    });
    await assert.rejects(
      () =>
        resolvePathConflict('acc-1', diffDiscard.id, 'deduplicate', '/notes.gdoc', undefined, {
          source: 'unindexed',
          fileId: '',
          accountId: 'acc-1',
          driveFileId: diffKept.id,
        }),
      ItemConflictError
    );
    assert.equal(getFakeFile(diffDiscard.id)?.trashed, false);

    await resolvePathConflict(
      'acc-1',
      diffDiscard.id,
      'deduplicate',
      '/notes.gdoc',
      undefined,
      {
        source: 'unindexed',
        fileId: '',
        accountId: 'acc-1',
        driveFileId: diffKept.id,
      },
      false
    );
    assert.equal(getFakeFile(diffDiscard.id)?.trashed, true);
    assert.equal(getFakeFile(diffKept.id)?.trashed, false);
  });

  it('refuses deduplicate with zero PATCH calls when kept copy is trashed, moved behind stale folder cache, hash-mismatched, hashless, or mutual in batch', async () => {
    const { poolRootId: root1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: root2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    const movedFolder = fakeDrive.seedFolder('acc-1', { name: 'sub', parents: [root1] });
    const keptMoved = fakeDrive.seedFile('acc-1', {
      id: 'drv-kept-moved',
      name: 'track.wav',
      parents: [movedFolder.id],
      content: 'same-audio',
    });
    const dupMoved = fakeDrive.seedFile('acc-1', {
      id: 'drv-dup-moved',
      name: 'track.wav',
      parents: [movedFolder.id],
      content: 'same-audio',
    });
    setCachedRemoteFolder(root1, '/sub', movedFolder.id);
    fakeDrive.mutateFile('acc-1', movedFolder.id, { name: 'renamed-sub' });
    fakeDrive.clearRequests();
    await assert.rejects(
      () =>
        resolvePathConflict('acc-1', dupMoved.id, 'deduplicate', '/sub/track.wav', undefined, {
          source: 'unindexed',
          fileId: '',
          accountId: 'acc-1',
          driveFileId: keptMoved.id,
        }),
      ItemConflictError
    );
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);

    const staleHashKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-stale-kept',
      name: 'hash.bin',
      parents: [root1],
      content: 'live-updated-bytes',
      appProperties: { tsubasa_checksum: md5Hex('original-bytes') },
    });
    const staleHashDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-stale-dup',
      name: 'hash.bin',
      parents: [root1],
      content: 'original-bytes',
      appProperties: { tsubasa_checksum: md5Hex('original-bytes') },
    });
    fakeDrive.clearRequests();
    await assert.rejects(
      () =>
        resolvePathConflict('acc-1', staleHashDup.id, 'deduplicate', '/hash.bin', undefined, {
          source: 'unindexed',
          fileId: '',
          accountId: 'acc-1',
          driveFileId: staleHashKept.id,
        }),
      ItemConflictError
    );
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);

    const crossKept = fakeDrive.seedFile('acc-2', {
      id: 'drv-cross-trashed',
      name: 'cross-gone.bin',
      parents: [root2],
      content: 'same-bytes',
      trashed: true,
    });
    seedLocalFile({
      id: 'f-cross-gone',
      accountId: 'acc-2',
      driveFileId: crossKept.id,
      virtualPath: '/cross-gone.bin',
      sizeBytes: 'same-bytes'.length,
      hash: md5Hex('same-bytes'),
    });
    const crossDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-cross-orphan',
      name: 'cross-gone.bin',
      parents: [root1],
      content: 'same-bytes',
    });
    fakeDrive.clearRequests();
    await assert.rejects(
      () =>
        resolvePathConflict(
          'acc-1',
          crossDup.id,
          'deduplicate',
          '/cross-gone.bin',
          undefined,
          {
            source: 'indexed',
            fileId: 'f-cross-gone',
            accountId: 'acc-2',
            driveFileId: crossKept.id,
          },
          false
        ),
      ItemConflictError
    );
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);

    const hashlessKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-hashless-kept',
      name: 'nohash.bin',
      parents: [root1],
      content: 'same-size',
    });
    const hashlessDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-hashless-dup',
      name: 'nohash.bin',
      parents: [root1],
      content: 'same-size',
    });
    const omitFault = fakeDrive.addFault({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: `/drive/v3/files/${hashlessDup.id}`,
      status: 200,
      body: {
        id: hashlessDup.id,
        name: 'nohash.bin',
        size: String('same-size'.length),
        mimeType: 'application/octet-stream',
        parents: [root1],
        trashed: false,
      },
    });
    try {
      fakeDrive.clearRequests();
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', hashlessDup.id, 'deduplicate', '/nohash.bin', undefined, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: hashlessKept.id,
          }),
        ItemConflictError
      );
      assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
    } finally {
      fakeDrive.removeFault(omitFault);
    }

    const pairA = fakeDrive.seedFile('acc-1', {
      id: 'drv-mutual-a',
      name: 'mutual.wav',
      parents: [root1],
      content: 'mutual-bytes',
    });
    const pairB = fakeDrive.seedFile('acc-1', {
      id: 'drv-mutual-b',
      name: 'mutual.wav',
      parents: [root1],
      content: 'mutual-bytes',
    });
    const dupBatchKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-dupbatch-kept',
      name: 'dupbatch.wav',
      parents: [root1],
      content: 'dupbatch-bytes',
    });
    const dupBatchExtra = fakeDrive.seedFile('acc-1', {
      id: 'drv-dupbatch-extra',
      name: 'dupbatch.wav',
      parents: [root1],
      content: 'dupbatch-bytes',
    });
    const chainA = fakeDrive.seedFile('acc-1', {
      id: 'drv-chain-a',
      name: 'chain.wav',
      parents: [root1],
      content: 'chain-bytes',
    });
    const chainB = fakeDrive.seedFile('acc-1', {
      id: 'drv-chain-b',
      name: 'chain.wav',
      parents: [root1],
      content: 'chain-bytes',
    });
    const chainC = fakeDrive.seedFile('acc-1', {
      id: 'drv-chain-c',
      name: 'chain.wav',
      parents: [root1],
      content: 'chain-bytes',
    });
    const validKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-valid-kept',
      name: 'valid.wav',
      parents: [root1],
      content: 'valid-bytes',
    });
    const validDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-valid-dup',
      name: 'valid.wav',
      parents: [root1],
      content: 'valid-bytes',
    });

    await scanAccountDiscrepancies('acc-1', true);
    fakeDrive.clearRequests();
    const batchRes = await resolvePathConflictsBatch(
      'acc-1',
      [
        {
          driveFileId: pairA.id,
          targetVirtualPath: '/mutual.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: pairB.id },
        },
        {
          driveFileId: pairB.id,
          targetVirtualPath: '/mutual.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: pairA.id },
        },
        {
          driveFileId: dupBatchExtra.id,
          targetVirtualPath: '/dupbatch.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: dupBatchKept.id },
        },
        {
          driveFileId: dupBatchExtra.id,
          targetVirtualPath: '/dupbatch.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: dupBatchKept.id },
        },
        {
          driveFileId: chainA.id,
          targetVirtualPath: '/chain.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: chainB.id },
        },
        {
          driveFileId: chainA.id,
          targetVirtualPath: '/chain.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: chainB.id },
        },
        {
          driveFileId: chainB.id,
          targetVirtualPath: '/chain.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: chainC.id },
        },
        {
          driveFileId: validDup.id,
          targetVirtualPath: '/valid.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: validKept.id },
        },
      ],
      'deduplicate'
    );
    assert.equal(batchRes.resolvedCount, 1);
    assert.equal(batchRes.failedCount, 7);
    assert.equal(batchRes.results[0].success, false);
    assert.equal(batchRes.results[0].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[1].success, false);
    assert.equal(batchRes.results[1].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[2].success, false);
    assert.equal(batchRes.results[2].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[3].success, false);
    assert.equal(batchRes.results[3].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[4].success, false);
    assert.equal(batchRes.results[4].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[5].success, false);
    assert.equal(batchRes.results[5].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[6].success, false);
    assert.equal(batchRes.results[6].code, 'ITEM_EXISTS');
    assert.equal(batchRes.results[7].success, true);
    assert.equal(getFakeFile(pairA.id)?.trashed, false);
    assert.equal(getFakeFile(pairB.id)?.trashed, false);
    assert.equal(getFakeFile(dupBatchExtra.id)?.trashed, false);
    assert.equal(getFakeFile(dupBatchKept.id)?.trashed, false);
    assert.equal(getFakeFile(chainA.id)?.trashed, false);
    assert.equal(getFakeFile(chainB.id)?.trashed, false);
    assert.equal(getFakeFile(chainC.id)?.trashed, false);
    assert.equal(getFakeFile(validDup.id)?.trashed, true);
    assert.equal(getFakeFile(validKept.id)?.trashed, false);
    assert.equal(discrepancyCache.get('acc-1'), undefined);
  });

  it('lists live Drive parent siblings on expired-cache keep_both, respects pagination and folders, and fails closed on incompleteSearch or per-parent errors', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const dirA = fakeDrive.seedFolder('acc-1', { name: 'dirA', parents: [poolRootId] });
    const dirB = fakeDrive.seedFolder('acc-1', { name: 'dirB', parents: [poolRootId] });

    fakeDrive.seedFile('acc-1', { id: 'drv-a-orig', name: 'song.wav', parents: [dirA.id], content: 'orig' });
    const copyFile = fakeDrive.seedFile('acc-1', { id: 'drv-a-copy1', name: 'song (copy).wav', parents: [dirA.id], content: 'copy1' });
    const copyFolder = fakeDrive.seedFolder('acc-1', { name: 'song (copy 2).wav', parents: [dirA.id] });
    const incomingA = fakeDrive.seedFile('acc-1', { id: 'drv-a-inc', name: 'song.wav', parents: [dirA.id], content: 'incoming' });

    const pagedPage1 = fakeDrive.addFault({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: `'${dirA.id}' in parents and trashed = false` },
      once: true,
      status: 200,
      body: {
        nextPageToken: 'page-2',
        files: [{ id: copyFile.id, name: 'song (copy).wav', parents: [dirA.id] }],
      },
    });
    const pagedPage2 = fakeDrive.addFault({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: `'${dirA.id}' in parents and trashed = false`, pageToken: 'page-2' },
      once: true,
      status: 200,
      body: {
        files: [{ id: copyFolder.id, name: 'song (copy 2).wav', parents: [dirA.id] }],
      },
    });

    try {
      discrepancyCache.delete('acc-1');
      const singleRes = await resolvePathConflict('acc-1', incomingA.id, 'keep_both', '/dirA/song.wav');
      assert.equal(singleRes.virtualPath, '/dirA/song (copy 3).wav');
      assert.equal(getFakeFile(incomingA.id)?.name, 'song (copy 3).wav');
    } finally {
      fakeDrive.removeFault(pagedPage1);
      fakeDrive.removeFault(pagedPage2);
    }

    const incomingInc = fakeDrive.seedFile('acc-1', { id: 'drv-inc-search', name: 'clip.wav', parents: [dirB.id], content: 'clip' });
    const incompleteFault = fakeDrive.addFault({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: `'${dirB.id}' in parents and trashed = false` },
      status: 200,
      body: { incompleteSearch: true, files: [] },
    });
    try {
      discrepancyCache.delete('acc-1');
      fakeDrive.clearRequests();
      await assert.rejects(
        () => resolvePathConflict('acc-1', incomingInc.id, 'keep_both', '/dirB/clip.wav'),
        ItemConflictError
      );
      assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
      assert.equal(getFakeFile(incomingInc.id)?.name, 'clip.wav');

      const batchA = fakeDrive.seedFile('acc-1', { id: 'drv-batch-a', name: 'song.wav', parents: [dirA.id], content: 'ba' });
      const batchB = fakeDrive.seedFile('acc-1', { id: 'drv-batch-b', name: 'clip.wav', parents: [dirB.id], content: 'bb' });
      const batchRes = await resolvePathConflictsBatch(
        'acc-1',
        [
          { driveFileId: batchA.id, targetVirtualPath: '/dirA/song.wav' },
          { driveFileId: batchB.id, targetVirtualPath: '/dirB/clip.wav' },
        ],
        'keep_both'
      );
      assert.equal(batchRes.resolvedCount, 1);
      assert.equal(batchRes.failedCount, 1);
      assert.equal(batchRes.results[0].success, true);
      assert.equal(batchRes.results[0].virtualPath, '/dirA/song (copy 4).wav');
      assert.equal(batchRes.results[1].success, false);
      assert.equal(batchRes.results[1].code, 'ITEM_EXISTS');
      assert.equal(getFakeFile(batchB.id)?.name, 'clip.wav');
    } finally {
      fakeDrive.removeFault(incompleteFault);
    }
  });

  it('validates new discrepancy route parameters and returns HTTP 409 on deduplicate divergence', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const app = createApp({ enableHttpLogger: false, enableCompress: false });

    const badAcceptAll = await app.request('/api/sync/resolve/accept-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-1', conflictTargetDriveFileIds: [''] }),
    });
    assert.equal(badAcceptAll.status, 400);

    const badConflict = await app.request('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: 'acc-1',
        driveFileId: 'drv-x',
        resolution: 'deduplicate',
        requireExactMatch: 'yes',
      }),
    });
    assert.equal(badConflict.status, 400);

    const badBatch = await app.request('/api/sync/resolve/conflicts-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: 'acc-1',
        resolution: 'deduplicate',
        items: [{ driveFileId: 'drv-x', expectedTarget: { source: 'bogus' } }],
      }),
    });
    assert.equal(badBatch.status, 400);

    const loneDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-http-lone',
      name: 'alone.wav',
      parents: [poolRootId],
      content: 'only-copy',
    });
    const staleRes = await app.request('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: 'acc-1',
        driveFileId: loneDup.id,
        resolution: 'deduplicate',
        targetVirtualPath: '/alone.wav',
        expectedTarget: {
          source: 'unindexed',
          fileId: '',
          accountId: 'acc-1',
          driveFileId: 'drv-missing-kept',
        },
      }),
    });
    assert.equal(staleRes.status, 409);
    const staleBody = (await staleRes.json()) as { code: string };
    assert.equal(staleBody.code, 'ITEM_EXISTS');
    assert.equal(getFakeFile(loneDup.id)?.trashed, false);
  });

  it('guards deduplicate against mid-validation local trash, retry divergence, and concurrent mutual trash while allowing shared kept targets', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    for (const mode of ['single', 'batch'] as const) {
      const kept = fakeDrive.seedFile('acc-1', {
        id: `drv-race-kept-${mode}`,
        name: `race-${mode}.wav`,
        parents: [poolRootId],
        content: 'race-audio',
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: `f-race-kept-${mode}` },
      });
      seedLocalFile({
        id: `f-race-kept-${mode}`,
        accountId: 'acc-1',
        driveFileId: kept.id,
        virtualPath: `/race-${mode}.wav`,
        sizeBytes: 'race-audio'.length,
        hash: md5Hex('race-audio'),
      });
      const dup = fakeDrive.seedFile('acc-1', {
        id: `drv-race-dup-${mode}`,
        name: `race-${mode}.wav`,
        parents: [poolRootId],
        content: 'race-audio',
      });

      const expected = {
        source: 'indexed' as const,
        fileId: `f-race-kept-${mode}`,
        accountId: 'acc-1',
        driveFileId: kept.id,
      };
      const barrier = fakeDrive.addBarrier({
        account: 'acc-1',
        method: 'GET',
        pathPrefix: `/drive/v3/files/${kept.id}`,
        once: true,
      });
      fakeDrive.clearRequests();
      const op =
        mode === 'single'
          ? resolvePathConflict('acc-1', dup.id, 'deduplicate', `/race-${mode}.wav`, undefined, expected).then(
              () => ({ ok: true, code: undefined as string | undefined }),
              (err) => ({ ok: false, code: err instanceof ItemConflictError ? 'ITEM_EXISTS' : 'OTHER' })
            )
          : resolvePathConflictsBatch(
              'acc-1',
              [{ driveFileId: dup.id, targetVirtualPath: `/race-${mode}.wav`, expectedTarget: expected }],
              'deduplicate'
            ).then((res) => ({ ok: res.resolvedCount === 1, code: res.results[0].code }));

      try {
        await fakeDrive.waitForBarrierHit(barrier);
        env.sqlite.prepare('UPDATE files SET is_trashed = 1 WHERE id = ?').run(`f-race-kept-${mode}`);
      } finally {
        fakeDrive.releaseBarrier(barrier);
      }
      const outcome = await op;
      assert.equal(outcome.ok, false);
      assert.equal(outcome.code, 'ITEM_EXISTS');
      assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
      assert.equal(getFakeFile(dup.id)?.trashed, false);
    }

    const retryKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-retry-kept',
      name: 'retry-dedup.wav',
      parents: [poolRootId],
      content: 'identical-v1',
    });
    const retryDup = fakeDrive.seedFile('acc-1', {
      id: 'drv-retry-dup',
      name: 'retry-dedup.wav',
      parents: [poolRootId],
      content: 'identical-v1',
    });
    const patchFault = fakeDrive.addFault({
      account: 'acc-1',
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${retryDup.id}`,
      once: true,
      status: 500,
      message: 'Transient trash failure',
    });
    const patchBarrier = fakeDrive.addBarrier({
      account: 'acc-1',
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${retryDup.id}`,
      once: true,
    });
    const retryOp = resolvePathConflict('acc-1', retryDup.id, 'deduplicate', '/retry-dedup.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: retryKept.id,
    });
    try {
      try {
        await fakeDrive.waitForBarrierHit(patchBarrier);
        fakeDrive.mutateFile('acc-1', retryKept.id, { content: 'changed-v2!!' });
      } finally {
        fakeDrive.releaseBarrier(patchBarrier);
      }
      await assert.rejects(() => retryOp, ItemConflictError);
    } finally {
      fakeDrive.removeFault(patchFault);
    }
    assert.equal(getFakeFile(retryDup.id)?.trashed, false);

    const concA = fakeDrive.seedFile('acc-1', {
      id: 'drv-conc-a',
      name: 'conc.wav',
      parents: [poolRootId],
      content: 'conc-bytes',
    });
    const concB = fakeDrive.seedFile('acc-1', {
      id: 'drv-conc-b',
      name: 'conc.wav',
      parents: [poolRootId],
      content: 'conc-bytes',
    });
    const concBarrier = fakeDrive.addBarrier({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: `/drive/v3/files/${concA.id}`,
      once: true,
    });
    const req1 = resolvePathConflict('acc-1', concA.id, 'deduplicate', '/conc.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: concB.id,
    });
    let req2: Promise<unknown>;
    try {
      await fakeDrive.waitForBarrierHit(concBarrier);
      req2 = resolvePathConflict('acc-1', concB.id, 'deduplicate', '/conc.wav', undefined, {
        source: 'unindexed',
        fileId: '',
        accountId: 'acc-1',
        driveFileId: concA.id,
      });
      await assert.rejects(() => req2, ItemConflictError);
    } finally {
      fakeDrive.releaseBarrier(concBarrier);
    }
    await req1;
    assert.equal(getFakeFile(concA.id)?.trashed, true);
    assert.equal(getFakeFile(concB.id)?.trashed, false);

    const sharedPrimary = fakeDrive.seedFile('acc-1', {
      id: 'drv-shared-pri',
      name: 'triple.wav',
      parents: [poolRootId],
      content: 'triple-bytes',
    });
    const sharedDup1 = fakeDrive.seedFile('acc-1', {
      id: 'drv-shared-dup1',
      name: 'triple.wav',
      parents: [poolRootId],
      content: 'triple-bytes',
    });
    const sharedDup2 = fakeDrive.seedFile('acc-1', {
      id: 'drv-shared-dup2',
      name: 'triple.wav',
      parents: [poolRootId],
      content: 'triple-bytes',
    });
    const sharedBatch = await resolvePathConflictsBatch(
      'acc-1',
      [
        {
          driveFileId: sharedDup1.id,
          targetVirtualPath: '/triple.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: sharedPrimary.id },
        },
        {
          driveFileId: sharedDup2.id,
          targetVirtualPath: '/triple.wav',
          expectedTarget: { source: 'unindexed', fileId: '', accountId: 'acc-1', driveFileId: sharedPrimary.id },
        },
      ],
      'deduplicate'
    );
    assert.equal(sharedBatch.resolvedCount, 2);
    assert.equal(sharedBatch.failedCount, 0);
    assert.equal(getFakeFile(sharedPrimary.id)?.trashed, false);
    assert.equal(getFakeFile(sharedDup1.id)?.trashed, true);
    assert.equal(getFakeFile(sharedDup2.id)?.trashed, true);
  });

  it('evaluates indexed conflict isExactDuplicate from live Drive metadata on both same-account and cross-account scans', async () => {
    const { poolRootId: root1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: root2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    const sameKept = fakeDrive.seedFile('acc-1', {
      id: 'drv-live-same-kept',
      name: 'same-live.bin',
      parents: [root1],
      content: 'aaaa-1111',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-live-same-kept' },
    });
    seedLocalFile({
      id: 'f-live-same-kept',
      accountId: 'acc-1',
      driveFileId: sameKept.id,
      virtualPath: '/same-live.bin',
      sizeBytes: 'aaaa-1111'.length,
      hash: md5Hex('aaaa-1111'),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-live-same-dup',
      name: 'same-live.bin',
      parents: [root1],
      content: 'aaaa-1111',
    });

    const crossKept = fakeDrive.seedFile('acc-2', {
      id: 'drv-live-cross-kept',
      name: 'cross-live.bin',
      parents: [root2],
      content: 'bbbb-2222',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-live-cross-kept' },
    });
    seedLocalFile({
      id: 'f-live-cross-kept',
      accountId: 'acc-2',
      driveFileId: crossKept.id,
      virtualPath: '/cross-live.bin',
      sizeBytes: 'bbbb-2222'.length,
      hash: md5Hex('bbbb-2222'),
    });
    fakeDrive.seedFile('acc-1', {
      id: 'drv-live-cross-dup',
      name: 'cross-live.bin',
      parents: [root1],
      content: 'bbbb-2222',
    });

    const initial = await scanAccountDiscrepancies('acc-1', true);
    assert.equal(initial.conflicts.find((c) => c.driveFileId === 'drv-live-same-dup')?.isExactDuplicate, true);
    assert.equal(initial.conflicts.find((c) => c.driveFileId === 'drv-live-cross-dup')?.isExactDuplicate, true);

    fakeDrive.mutateFile('acc-1', sameKept.id, { content: 'zzzz-9999' });
    fakeDrive.mutateFile('acc-2', crossKept.id, { content: 'yyyy-8888' });

    const rescanned = await scanAccountDiscrepancies('acc-1', true);
    assert.equal(rescanned.conflicts.find((c) => c.driveFileId === 'drv-live-same-dup')?.isExactDuplicate, false);
    assert.equal(rescanned.conflicts.find((c) => c.driveFileId === 'drv-live-cross-dup')?.isExactDuplicate, false);
  });

  it('validates live parent, trashed state, and remote path on keep_both and reserves scanned folder names under warm cache', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    fakeDrive.seedFile('acc-1', {
      id: 'drv-warm-orig',
      name: 'warm.wav',
      parents: [poolRootId],
      content: 'warm-orig',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const warmDup1 = fakeDrive.seedFile('acc-1', {
      id: 'drv-warm-dup1',
      name: 'warm.wav',
      parents: [poolRootId],
      content: 'warm-dup1',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });
    const warmDup2 = fakeDrive.seedFile('acc-1', {
      id: 'drv-warm-dup2',
      name: 'warm.wav',
      parents: [poolRootId],
      content: 'warm-dup2',
      modifiedTime: '2026-10-28T16:02:20.000Z',
    });
    fakeDrive.seedFolder('acc-1', { name: 'warm (copy).wav', parents: [poolRootId] });

    await scanAccountDiscrepancies('acc-1', true);
    const singleWarm = await resolvePathConflict('acc-1', warmDup1.id, 'keep_both', '/warm.wav');
    assert.equal(singleWarm.virtualPath, '/warm (copy 2).wav');
    assert.equal(getFakeFile(warmDup1.id)?.name, 'warm (copy 2).wav');

    const batchWarm = await resolvePathConflictsBatch(
      'acc-1',
      [{ driveFileId: warmDup2.id, targetVirtualPath: '/warm.wav' }],
      'keep_both'
    );
    assert.equal(batchWarm.resolvedCount, 1);
    assert.equal(batchWarm.results[0].virtualPath, '/warm (copy 3).wav');

    const parentless = fakeDrive.seedFile('acc-1', {
      id: 'drv-kb-parentless',
      name: 'orphan.wav',
      parents: [],
      content: 'orphan',
    });
    const trashed = fakeDrive.seedFile('acc-1', {
      id: 'drv-kb-trashed',
      name: 'trashed.wav',
      parents: [poolRootId],
      content: 'trashed',
      trashed: true,
    });
    const moved = fakeDrive.seedFile('acc-1', {
      id: 'drv-kb-moved',
      name: 'actual-name.wav',
      parents: [poolRootId],
      content: 'moved',
    });

    fakeDrive.clearRequests();
    await assert.rejects(() => resolvePathConflict('acc-1', parentless.id, 'keep_both', '/orphan.wav'), ItemConflictError);
    await assert.rejects(() => resolvePathConflict('acc-1', trashed.id, 'keep_both', '/trashed.wav'), ItemConflictError);
    await assert.rejects(() => resolvePathConflict('acc-1', moved.id, 'keep_both', '/stale-name.wav'), ItemConflictError);
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);

    const validKb = fakeDrive.seedFile('acc-1', {
      id: 'drv-kb-valid',
      name: 'good.wav',
      parents: [poolRootId],
      content: 'good',
    });
    fakeDrive.clearRequests();
    const batchInvalid = await resolvePathConflictsBatch(
      'acc-1',
      [
        { driveFileId: parentless.id, targetVirtualPath: '/orphan.wav' },
        { driveFileId: trashed.id, targetVirtualPath: '/trashed.wav' },
        { driveFileId: moved.id, targetVirtualPath: '/stale-name.wav' },
        { driveFileId: validKb.id, targetVirtualPath: '/good.wav' },
      ],
      'keep_both'
    );
    assert.equal(batchInvalid.resolvedCount, 1);
    assert.equal(batchInvalid.failedCount, 3);
    assert.equal(batchInvalid.results[0].code, 'ITEM_EXISTS');
    assert.equal(batchInvalid.results[1].code, 'ITEM_EXISTS');
    assert.equal(batchInvalid.results[2].code, 'ITEM_EXISTS');
    assert.equal(batchInvalid.results[3].success, true);
    assert.equal(batchInvalid.results[3].virtualPath, '/good (copy).wav');
    assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(parentless.id), undefined);
    assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(trashed.id), undefined);
    assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(moved.id), undefined);
  });

  it('coordinates replace_existing with destructive locks and rejects stale trashed incoming files', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const copyA = fakeDrive.seedFile('acc-1', {
      id: 'drv-rep-race-a',
      name: 'race-dup.wav',
      parents: [poolRootId],
      content: 'identical-race-bytes',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const copyB = fakeDrive.seedFile('acc-1', {
      id: 'drv-rep-race-b',
      name: 'race-dup.wav',
      parents: [poolRootId],
      content: 'identical-race-bytes',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });
    await scanAccountDiscrepancies('acc-1', true);

    const dedupBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${copyB.id}`,
      once: true,
    });
    const dedupPromise = resolvePathConflict('acc-1', copyB.id, 'deduplicate', '/race-dup.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: copyA.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(dedupBarrier);
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', copyB.id, 'replace_existing', '/race-dup.wav', copyA.id, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: copyA.id,
          }),
        ItemConflictError
      );
    } finally {
      fakeDrive.releaseBarrier(dedupBarrier);
    }
    await dedupPromise;
    assert.equal(getFakeFile(copyA.id)?.trashed, false);
    assert.equal(getFakeFile(copyB.id)?.trashed, true);

    fakeDrive.clearRequests();
    await assert.rejects(
      () =>
        resolvePathConflict('acc-1', copyB.id, 'replace_existing', '/race-dup.wav', copyA.id, {
          source: 'unindexed',
          fileId: '',
          accountId: 'acc-1',
          driveFileId: copyA.id,
        }),
      ItemConflictError
    );
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
    assert.equal(getFakeFile(copyA.id)?.trashed, false);

    const copyC = fakeDrive.seedFile('acc-1', {
      id: 'drv-rep-rev-c',
      name: 'reverse-race.wav',
      parents: [poolRootId],
      content: 'reverse-race-bytes',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const copyD = fakeDrive.seedFile('acc-1', {
      id: 'drv-rep-rev-d',
      name: 'reverse-race.wav',
      parents: [poolRootId],
      content: 'reverse-race-bytes',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });
    await scanAccountDiscrepancies('acc-1', true);

    const replaceBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${copyD.id}`,
      once: true,
    });
    const replacePromise = resolvePathConflict('acc-1', copyD.id, 'replace_existing', '/reverse-race.wav', copyC.id, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: copyC.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(replaceBarrier);
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', copyD.id, 'deduplicate', '/reverse-race.wav', undefined, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: copyC.id,
          }),
        ItemConflictError
      );
    } finally {
      fakeDrive.releaseBarrier(replaceBarrier);
    }
    const replaceResult = await replacePromise;
    assert.equal(replaceResult.replacedDriveFileId, copyC.id);
    assert.equal(getFakeFile(copyD.id)?.trashed, false);
    assert.equal(getFakeFile(copyC.id)?.trashed, true);
  });

  it('locks batch keep_both across cold-cache sibling listing against concurrent deduplicate, replace_existing, and eject', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const copyA = fakeDrive.seedFile('acc-1', {
      id: 'drv-bkb-a',
      name: 'batch-lock.wav',
      parents: [poolRootId],
      content: 'batch-lock-bytes',
    });
    const copyB = fakeDrive.seedFile('acc-1', {
      id: 'drv-bkb-b',
      name: 'batch-lock.wav',
      parents: [poolRootId],
      content: 'batch-lock-bytes',
    });
    discrepancyCache.delete('acc-1');

    const siblingListBarrier = fakeDrive.addBarrier({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: `'${poolRootId}' in parents and trashed = false` },
      once: true,
    });
    const batchKeepBothPromise = resolvePathConflictsBatch(
      'acc-1',
      [{ driveFileId: copyB.id, targetVirtualPath: '/batch-lock.wav' }],
      'keep_both'
    );
    try {
      await fakeDrive.waitForBarrierHit(siblingListBarrier);
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', copyB.id, 'deduplicate', '/batch-lock.wav', undefined, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: copyA.id,
          }),
        ItemConflictError
      );
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', copyA.id, 'replace_existing', '/batch-lock.wav', copyB.id, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: copyB.id,
          }),
        ItemConflictError
      );
      await assert.rejects(() => resolvePathConflict('acc-1', copyB.id, 'eject'), ItemConflictError);
    } finally {
      fakeDrive.releaseBarrier(siblingListBarrier);
    }
    const batchRes = await batchKeepBothPromise;
    assert.equal(batchRes.resolvedCount, 1);
    assert.equal(batchRes.results[0].virtualPath, '/batch-lock (copy).wav');
    assert.equal(getFakeFile(copyB.id)?.trashed, false);
    assert.equal(getFakeFile(copyA.id)?.trashed, false);

    const revA = fakeDrive.seedFile('acc-1', {
      id: 'drv-bkb-rev-a',
      name: 'batch-rev.wav',
      parents: [poolRootId],
      content: 'batch-rev-bytes',
    });
    const revB = fakeDrive.seedFile('acc-1', {
      id: 'drv-bkb-rev-b',
      name: 'batch-rev.wav',
      parents: [poolRootId],
      content: 'batch-rev-bytes',
    });
    const revOther = fakeDrive.seedFile('acc-1', {
      id: 'drv-bkb-rev-other',
      name: 'batch-other.wav',
      parents: [poolRootId],
      content: 'batch-other-bytes',
    });
    await scanAccountDiscrepancies('acc-1', true);

    const dedupBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${revB.id}`,
      once: true,
    });
    const dedupPromise = resolvePathConflict('acc-1', revB.id, 'deduplicate', '/batch-rev.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: revA.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(dedupBarrier);
      const concurrentBatch = await resolvePathConflictsBatch(
        'acc-1',
        [
          { driveFileId: revB.id, targetVirtualPath: '/batch-rev.wav' },
          { driveFileId: revOther.id, targetVirtualPath: '/batch-other.wav' },
        ],
        'keep_both'
      );
      assert.equal(concurrentBatch.resolvedCount, 1);
      assert.equal(concurrentBatch.failedCount, 1);
      assert.equal(concurrentBatch.results[0].success, false);
      assert.equal(concurrentBatch.results[0].code, 'ITEM_EXISTS');
      assert.equal(concurrentBatch.results[1].success, true);
    } finally {
      fakeDrive.releaseBarrier(dedupBarrier);
    }
    await dedupPromise;
    assert.equal(getFakeFile(revB.id)?.trashed, true);
    assert.equal(getFakeFile(revA.id)?.trashed, false);
    assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(revB.id), undefined);
  });

  it('prevents concurrent single keep_both and replace_existing from overwriting each other', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');

    const copyA = fakeDrive.seedFile('acc-1', {
      id: 'drv-skb-a',
      name: 'single-lock.wav',
      parents: [poolRootId],
      content: 'single-lock-a',
    });
    const copyB = fakeDrive.seedFile('acc-1', {
      id: 'drv-skb-b',
      name: 'single-lock.wav',
      parents: [poolRootId],
      content: 'single-lock-b',
    });

    const targetGetBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${copyA.id}`,
      once: true,
    });
    const replacePromise = resolvePathConflict('acc-1', copyB.id, 'replace_existing', '/single-lock.wav', copyA.id, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: copyA.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(targetGetBarrier);
      await assert.rejects(
        () => resolvePathConflict('acc-1', copyB.id, 'keep_both', '/single-lock.wav'),
        ItemConflictError
      );
    } finally {
      fakeDrive.releaseBarrier(targetGetBarrier);
    }
    const replaceRes = await replacePromise;
    assert.equal(replaceRes.replacedDriveFileId, copyA.id);
    assert.equal(getFakeFile(copyA.id)?.trashed, true);
    assert.equal(getFakeFile(copyB.id)?.trashed, false);
    assert.equal(getFakeFile(copyB.id)?.name, 'single-lock.wav');

    const revA = fakeDrive.seedFile('acc-1', {
      id: 'drv-skb-rev-a',
      name: 'single-rev.wav',
      parents: [poolRootId],
      content: 'single-rev-a',
    });
    const revB = fakeDrive.seedFile('acc-1', {
      id: 'drv-skb-rev-b',
      name: 'single-rev.wav',
      parents: [poolRootId],
      content: 'single-rev-b',
    });
    await scanAccountDiscrepancies('acc-1', true);

    const keepBothPatchBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${revB.id}`,
      once: true,
    });
    const keepBothPromise = resolvePathConflict('acc-1', revB.id, 'keep_both', '/single-rev.wav');
    try {
      await fakeDrive.waitForBarrierHit(keepBothPatchBarrier);
      await assert.rejects(
        () =>
          resolvePathConflict('acc-1', revB.id, 'replace_existing', '/single-rev.wav', revA.id, {
            source: 'unindexed',
            fileId: '',
            accountId: 'acc-1',
            driveFileId: revA.id,
          }),
        ItemConflictError
      );
    } finally {
      fakeDrive.releaseBarrier(keepBothPatchBarrier);
    }
    const keepBothRes = await keepBothPromise;
    assert.equal(keepBothRes.virtualPath, '/single-rev (copy).wav');
    assert.equal(getFakeFile(revB.id)?.trashed, false);
    assert.equal(getFakeFile(revA.id)?.trashed, false);
  });

  it('blocks move-to-root, eject-all, and accept routes while conflict mutation or kept locks are held', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const app = createApp({ enableHttpLogger: false, enableCompress: false });

    const copyA = fakeDrive.seedFile('acc-1', {
      id: 'drv-http-lock-a',
      name: 'http-lock.wav',
      parents: [poolRootId],
      content: 'http-lock-bytes',
    });
    const copyB = fakeDrive.seedFile('acc-1', {
      id: 'drv-http-lock-b',
      name: 'http-lock.wav',
      parents: [poolRootId],
      content: 'http-lock-bytes',
    });
    discrepancyCache.delete('acc-1');

    const siblingListBarrier = fakeDrive.addBarrier({
      account: 'acc-1',
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: `'${poolRootId}' in parents and trashed = false` },
      once: true,
    });
    const batchKeepBothPromise = resolvePathConflictsBatch(
      'acc-1',
      [{ driveFileId: copyB.id, targetVirtualPath: '/http-lock.wav' }],
      'keep_both'
    );
    try {
      await fakeDrive.waitForBarrierHit(siblingListBarrier);

      const moveToRootRes = await app.request('/api/sync/resolve/move-to-root', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'acc-1', driveFileId: copyB.id }),
      });
      assert.equal(moveToRootRes.status, 409);
      assert.equal(((await moveToRootRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

      const acceptRes = await app.request('/api/sync/resolve/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'acc-1',
          driveFileId: copyB.id,
          virtualPath: '/http-lock.wav',
          sizeBytes: 'http-lock-bytes'.length,
        }),
      });
      assert.equal(acceptRes.status, 409);
      assert.equal(((await acceptRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

      const acceptAllRes = await app.request('/api/sync/resolve/accept-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'acc-1',
          items: [
            {
              driveFileId: copyB.id,
              virtualPath: '/http-lock.wav',
              sizeBytes: 'http-lock-bytes'.length,
            },
          ],
        }),
      });
      assert.equal(acceptAllRes.status, 200);
      const acceptAllBody = (await acceptAllRes.json()) as {
        acceptedCount: number;
        skippedConflicts: Array<{ driveFileId: string }>;
      };
      assert.equal(acceptAllBody.acceptedCount, 0);
      assert.equal(acceptAllBody.skippedConflicts.length, 1);
      assert.equal(acceptAllBody.skippedConflicts[0].driveFileId, copyB.id);
    } finally {
      fakeDrive.releaseBarrier(siblingListBarrier);
    }
    const batchRes = await batchKeepBothPromise;
    assert.equal(batchRes.resolvedCount, 1);
    assert.equal(batchRes.results[0].virtualPath, '/http-lock (copy).wav');
    assert.deepEqual(getFakeFile(copyB.id)?.parents, [poolRootId]);
    assert.equal(getFakeFile(copyB.id)?.trashed, false);
    assert.equal(
      (
        env.sqlite
          .prepare('SELECT virtual_path FROM files WHERE drive_file_id = ? AND is_trashed = 0')
          .get(copyB.id) as { virtual_path: string } | undefined
      )?.virtual_path,
      '/http-lock (copy).wav'
    );
    assert.deepEqual(getFakeFile(copyA.id)?.parents, [poolRootId]);

    const kept = fakeDrive.seedFile('acc-1', {
      id: 'drv-eject-all-kept',
      name: 'eject-race.wav',
      parents: [poolRootId],
      content: 'eject-race-bytes',
      modifiedTime: '2026-10-28T16:02:31.000Z',
    });
    const extra = fakeDrive.seedFile('acc-1', {
      id: 'drv-eject-all-extra',
      name: 'eject-race.wav',
      parents: [poolRootId],
      content: 'eject-race-bytes',
      modifiedTime: '2026-10-28T16:02:26.000Z',
    });
    await scanAccountDiscrepancies('acc-1', true);

    const dedupPatchBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${extra.id}`,
      once: true,
    });
    const dedupPromise = resolvePathConflict('acc-1', extra.id, 'deduplicate', '/eject-race.wav', undefined, {
      source: 'unindexed',
      fileId: '',
      accountId: 'acc-1',
      driveFileId: kept.id,
    });
    try {
      await fakeDrive.waitForBarrierHit(dedupPatchBarrier);

      const moveKeptRes = await app.request('/api/sync/resolve/move-to-root', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'acc-1', driveFileId: kept.id }),
      });
      assert.equal(moveKeptRes.status, 409);
      assert.equal(((await moveKeptRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

      const ejectAllRes = await app.request('/api/sync/resolve/eject-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'acc-1' }),
      });
      assert.equal(ejectAllRes.status, 200);
      const ejectAllBody = (await ejectAllRes.json()) as { ejectedCount: number; failedCount: number };
      assert.equal(ejectAllBody.failedCount >= 1, true);
      assert.deepEqual(getFakeFile(kept.id)?.parents, [poolRootId]);
    } finally {
      fakeDrive.releaseBarrier(dedupPatchBarrier);
    }
    await dedupPromise;
    assert.equal(getFakeFile(extra.id)?.trashed, true);
    assert.equal(getFakeFile(kept.id)?.trashed, false);
    assert.deepEqual(getFakeFile(kept.id)?.parents, [poolRootId]);
  });

  it('blocks move-to-root during slow-path accept and serializes move-to-root after in-flight metadata stamps', async () => {
    const { handle, poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const app = createApp({ enableHttpLogger: false, enableCompress: false });

    const nestedFolder = fakeDrive.seedFolder('acc-1', { name: 'nested-accept', parents: [poolRootId] });
    const slowFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-slow-accept',
      name: 'slow.wav',
      parents: [nestedFolder.id],
      content: 'slow-accept-bytes',
    });
    discrepancyCache.delete('acc-1');

    const parentGetBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${nestedFolder.id}`,
      once: true,
    });
    const slowAcceptPromise = app.request('/api/sync/resolve/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: 'acc-1', driveFileId: slowFile.id }),
    });
    try {
      await fakeDrive.waitForBarrierHit(parentGetBarrier);
      const ejectDuringAccept = await app.request('/api/sync/resolve/move-to-root', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: 'acc-1', driveFileId: slowFile.id }),
      });
      assert.equal(ejectDuringAccept.status, 409);
      assert.equal(((await ejectDuringAccept.json()) as { code?: string }).code, 'ITEM_EXISTS');
    } finally {
      fakeDrive.releaseBarrier(parentGetBarrier);
    }
    const slowAcceptRes = await slowAcceptPromise;
    assert.equal(slowAcceptRes.status, 200);
    assert.deepEqual(getFakeFile(slowFile.id)?.parents, [nestedFolder.id]);
    assert.equal(
      (
        env.sqlite
          .prepare('SELECT virtual_path FROM files WHERE drive_file_id = ? AND is_trashed = 0')
          .get(slowFile.id) as { virtual_path: string } | undefined
      )?.virtual_path,
      '/nested-accept/slow.wav'
    );

    const metadataOnlyPatchRegex = (fileId: string): string =>
      `^/drive/v3/files/${fileId}\\?(?!.*(?:addParents|removeParents)=)`;

    for (const mode of ['accept', 'accept-all'] as const) {
      const stampFile = fakeDrive.seedFile('acc-1', {
        id: `drv-stamp-race-${mode}`,
        name: `stamp-${mode}.wav`,
        parents: [poolRootId],
        content: `stamp-bytes-${mode}`,
      });
      fakeDrive.clearRequests();
      const stampPatchBarrier = fakeDrive.addBarrier({
        method: 'PATCH',
        pathRegex: metadataOnlyPatchRegex(stampFile.id),
        once: true,
      });

      const acceptResponse =
        mode === 'accept'
          ? await app.request('/api/sync/resolve/accept', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                accountId: 'acc-1',
                driveFileId: stampFile.id,
                virtualPath: `/stamp-${mode}.wav`,
                sizeBytes: `stamp-bytes-${mode}`.length,
              }),
            })
          : await app.request('/api/sync/resolve/accept-all', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                accountId: 'acc-1',
                items: [
                  {
                    driveFileId: stampFile.id,
                    virtualPath: `/stamp-${mode}.wav`,
                    sizeBytes: `stamp-bytes-${mode}`.length,
                  },
                ],
              }),
            });
      assert.equal(acceptResponse.status, 200);

      let ejectSettled = false;
      let ejectPromise: Promise<Response>;
      try {
        await fakeDrive.waitForBarrierHit(stampPatchBarrier);
        ejectPromise = Promise.resolve(
          app.request('/api/sync/resolve/move-to-root', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountId: 'acc-1', driveFileId: stampFile.id }),
          })
        ).finally(() => {
          ejectSettled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(ejectSettled, false);
        assert.equal(
          fakeDrive.getState().barriers.find((b) => b.id === stampPatchBarrier)?.hitCount,
          1
        );
        const movePatchesBeforeRelease = fakeDrive
          .getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${stampFile.id}` })
          .filter((req) => req.query.addParents === 'root');
        assert.equal(movePatchesBeforeRelease.length, 0);
      } finally {
        fakeDrive.releaseBarrier(stampPatchBarrier);
      }

      const ejectRes = await ejectPromise;
      assert.equal(ejectRes.status, 200);
      const patchesAfter = fakeDrive.getRequests({
        method: 'PATCH',
        pathPrefix: `/drive/v3/files/${stampFile.id}`,
      });
      const stampPatches = patchesAfter.filter((req) => req.query.addParents === undefined);
      const movePatches = patchesAfter.filter((req) => req.query.addParents === 'root');
      assert.equal(stampPatches.length, 1);
      assert.equal(movePatches.length, 1);
      assert.ok(movePatches[0].seq > stampPatches[0].seq);

      const remoteAfter = getFakeFile(stampFile.id);
      assert.deepEqual(remoteAfter?.parents, [handle.rootFolderId]);
      assert.equal(remoteAfter?.appProperties.tsubasa_managed, undefined);
      assert.equal(remoteAfter?.appProperties.tsubasa_virtual_id, undefined);
      assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(stampFile.id), undefined);
      assert.equal(
        env.sqlite.prepare('SELECT 1 FROM pending_drive_sync WHERE drive_file_id = ?').get(stampFile.id),
        undefined
      );
    }

    const { stampAcceptedAppProperties } = await import('../../src/server/drive/discrepancies/indexing.js');
    const { getOutboxDebugSnapshot, runDrainCycle } = await import('../../src/server/drive/outbox/worker.js');

    const overlapFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-stamp-overlap',
      name: 'overlap.wav',
      parents: [poolRootId],
      content: 'overlap-bytes',
    });
    fakeDrive.clearRequests();
    const delayFault = fakeDrive.addFault({
      method: 'PATCH',
      pathRegex: metadataOnlyPatchRegex(overlapFile.id),
      once: true,
      delayMs: 250,
    });
    try {
      const acceptOverlap = await app.request('/api/sync/resolve/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: 'acc-1',
          driveFileId: overlapFile.id,
          virtualPath: '/overlap.wav',
          sizeBytes: 'overlap-bytes'.length,
        }),
      });
      assert.equal(acceptOverlap.status, 200);
      const acceptedOverlap = (await acceptOverlap.json()) as { id: string };

      const waitDeadline = Date.now() + 2_000;
      while (
        fakeDrive.getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${overlapFile.id}` }).length < 1 &&
        Date.now() < waitDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(
        fakeDrive.getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${overlapFile.id}` }).length,
        1
      );

      await stampAcceptedAppProperties('acc-1', [
        { driveFileId: overlapFile.id, fileId: acceptedOverlap.id },
      ]);

      let overlapEjectSettled = false;
      const ejectOverlapPromise = Promise.resolve(
        app.request('/api/sync/resolve/move-to-root', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'acc-1', driveFileId: overlapFile.id }),
        })
      ).finally(() => {
        overlapEjectSettled = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(overlapEjectSettled, false);
      assert.equal(
        fakeDrive
          .getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${overlapFile.id}` })
          .filter((req) => req.query.addParents === 'root').length,
        0
      );

      const ejectOverlapRes = await ejectOverlapPromise;
      assert.equal(ejectOverlapRes.status, 200);

      const overlapPatches = fakeDrive.getRequests({
        method: 'PATCH',
        pathPrefix: `/drive/v3/files/${overlapFile.id}`,
      });
      const overlapStampPatches = overlapPatches.filter((req) => req.query.addParents === undefined);
      const overlapMovePatches = overlapPatches.filter((req) => req.query.addParents === 'root');
      assert.equal(overlapStampPatches.length, 2);
      assert.deepEqual(
        overlapStampPatches.map((req) => req.status),
        [200, 200]
      );
      assert.equal(overlapMovePatches.length, 1);
      assert.ok(overlapMovePatches[0].seq > Math.max(...overlapStampPatches.map((req) => req.seq)));

      const overlapRemoteAfter = getFakeFile(overlapFile.id);
      assert.deepEqual(overlapRemoteAfter?.parents, [handle.rootFolderId]);
      assert.equal(overlapRemoteAfter?.appProperties.tsubasa_managed, undefined);
      assert.equal(overlapRemoteAfter?.appProperties.tsubasa_virtual_id, undefined);
    } finally {
      fakeDrive.removeFault(delayFault);
    }

    const outboxFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-outbox-stamp-race',
      name: 'outbox-stamp.wav',
      parents: [poolRootId],
      content: 'outbox-stamp-bytes',
    });
    seedLocalFile({
      id: 'file-outbox-stamp',
      accountId: 'acc-1',
      driveFileId: outboxFile.id,
      virtualPath: '/outbox-stamp.wav',
      sizeBytes: 'outbox-stamp-bytes'.length,
    });
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at)
         VALUES (?, ?, ?, ?, 1, 'prior error', 0)`
      )
      .run('acc-1', outboxFile.id, '/outbox-stamp.wav', 'file-outbox-stamp');

    fakeDrive.clearRequests();
    const outboxBarrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathRegex: metadataOnlyPatchRegex(outboxFile.id),
      once: true,
    });
    const drainPromise = drainOutbox({ timeoutMs: 5_000 });
    let outboxEjectSettled = false;
    let outboxEjectPromise: Promise<Response>;
    try {
      await fakeDrive.waitForBarrierHit(outboxBarrier);
      outboxEjectPromise = Promise.resolve(
        app.request('/api/sync/resolve/move-to-root', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId: 'acc-1', driveFileId: outboxFile.id }),
        })
      ).finally(() => {
        outboxEjectSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(outboxEjectSettled, false);
      assert.equal(
        fakeDrive.getState().barriers.find((b) => b.id === outboxBarrier)?.hitCount,
        1
      );
      assert.equal(
        fakeDrive
          .getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${outboxFile.id}` })
          .filter((req) => req.query.addParents === 'root').length,
        0
      );
    } finally {
      fakeDrive.releaseBarrier(outboxBarrier);
    }
    const [outboxEjectRes] = await Promise.all([outboxEjectPromise, drainPromise]);
    assert.equal(outboxEjectRes.status, 200);
    const outboxPatches = fakeDrive.getRequests({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${outboxFile.id}`,
    });
    const outboxStampPatches = outboxPatches.filter((req) => req.query.addParents === undefined);
    const outboxMovePatches = outboxPatches.filter((req) => req.query.addParents === 'root');
    assert.equal(outboxStampPatches.length, 1);
    assert.equal(outboxMovePatches.length, 1);
    assert.ok(outboxMovePatches[0].seq > outboxStampPatches[0].seq);
    const outboxRemoteAfter = getFakeFile(outboxFile.id);
    assert.deepEqual(outboxRemoteAfter?.parents, [handle.rootFolderId]);
    assert.equal(outboxRemoteAfter?.appProperties.tsubasa_managed, undefined);
    assert.equal(outboxRemoteAfter?.appProperties.tsubasa_virtual_id, undefined);
    assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(outboxFile.id), undefined);
    assert.equal(
      env.sqlite.prepare('SELECT 1 FROM pending_drive_sync WHERE drive_file_id = ?').get(outboxFile.id),
      undefined
    );

    const spinFile = fakeDrive.seedFile('acc-1', {
      id: 'drv-eject-spin-403',
      name: 'forbidden-wake.wav',
      parents: [poolRootId],
      content: 'forbidden-wake-bytes',
    });
    seedLocalFile({
      id: 'file-eject-spin-403',
      accountId: 'acc-1',
      driveFileId: spinFile.id,
      virtualPath: '/forbidden-wake.wav',
      sizeBytes: 'forbidden-wake-bytes'.length,
    });
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at)
         VALUES (?, ?, ?, ?, 0, NULL, 0)`
      )
      .run('acc-1', spinFile.id, '/forbidden-wake.wav', 'file-eject-spin-403');

    startOutboxWorker();
    fakeDrive.clearRequests();
    const ejectGetBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${spinFile.id}`,
      once: true,
    });
    const forbiddenFault = fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${spinFile.id}`,
      status: 403,
      once: true,
    });
    let forbiddenRes: Response;
    try {
      let forbiddenPromise: Promise<Response>;
      try {
        forbiddenPromise = Promise.resolve(
          app.request('/api/sync/resolve/move-to-root', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountId: 'acc-1', driveFileId: spinFile.id }),
          })
        );
        await fakeDrive.waitForBarrierHit(ejectGetBarrier);

        await stampAcceptedAppProperties('acc-1', [
          { driveFileId: spinFile.id, fileId: 'file-eject-spin-403' },
        ]);
        await runDrainCycle();
        assert.equal(getOutboxDebugSnapshot().drainTimerAt, null);
        assert.equal(
          fakeDrive.getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${spinFile.id}` }).length,
          0
        );
      } finally {
        fakeDrive.releaseBarrier(ejectGetBarrier);
      }

      forbiddenRes = await forbiddenPromise;
    } finally {
      fakeDrive.removeFault(forbiddenFault);
    }
    assert.equal(forbiddenRes.status >= 400, true);
    assert.ok(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(spinFile.id));
    assert.deepEqual(getFakeFile(spinFile.id)?.parents, [poolRootId]);

    const wakeDeadline = Date.now() + 2_000;
    while (
      getFakeFile(spinFile.id)?.appProperties.tsubasa_managed !== 'true' &&
      Date.now() < wakeDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(getFakeFile(spinFile.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(getFakeFile(spinFile.id)?.appProperties.tsubasa_virtual_id, 'file-eject-spin-403');
    assert.equal(
      env.sqlite.prepare('SELECT 1 FROM pending_drive_sync WHERE drive_file_id = ?').get(spinFile.id),
      undefined
    );
  });

  it('returns 499 REQUEST_ABORTED for pre-aborted external-changes requests without calling Drive or bumping generation', async () => {
    registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const app = createApp();
    const genBefore = scanGenerationByAccount.get('acc-1');
    fakeDrive.clearRequests();

    const controller = new AbortController();
    controller.abort(new DOMException('Caller already aborted', 'AbortError'));

    const res = await app.request('/api/sync/external-changes/acc-1?refresh=1', {
      signal: controller.signal,
    });
    assert.equal(res.status, 499);
    assert.deepEqual(await res.json(), {
      error: 'Discrepancy scan aborted',
      code: 'REQUEST_ABORTED',
    });
    assert.equal(fakeDrive.getRequests().length, 0);
    assert.equal(discrepancyCache.get('acc-1'), undefined);
    assert.equal(inFlightScans.size, 0);
    assert.equal(scanGenerationByAccount.get('acc-1'), genBefore);
  });

  it('cancels a sole-waiter scan mid-flight via HTTP abort without mutating the shared Drive client', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    fakeDrive.seedFile('acc-1', {
      id: 'drv-live-only',
      name: 'live-only.txt',
      parents: [poolRootId],
      content: 'live-body',
    });
    seedLocalFile({
      id: 'f-missing-local',
      accountId: 'acc-1',
      driveFileId: 'drv-missing-remote',
      virtualPath: '/missing.txt',
      sizeBytes: 12,
    });

    const app = createApp();
    fakeDrive.clearRequests();
    const folderBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: {
        q: `('${poolRootId}' in parents) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      },
      once: true,
    });

    const controller = new AbortController();
    let abortedRes: Response;
    try {
      const reqPromise = Promise.resolve(
        app.request('/api/sync/external-changes/acc-1?refresh=1', {
          signal: controller.signal,
        })
      );
      await fakeDrive.waitForBarrierHit(folderBarrier);
      controller.abort();
      abortedRes = await reqPromise;
    } finally {
      fakeDrive.releaseBarrier(folderBarrier);
    }

    assert.equal(abortedRes.status, 499);
    assert.deepEqual(await abortedRes.json(), {
      error: 'Discrepancy scan aborted',
      code: 'REQUEST_ABORTED',
    });
    assert.equal(inFlightScans.has('acc-1'), false);
    assert.equal(discrepancyCache.has('acc-1'), false);
    assert.deepEqual(getDiscrepancyCacheDebugSnapshot(), {
      cachedAccounts: [],
      inFlightScanAccounts: [],
    });

    const followUpFileLists = fakeDrive
      .getRequests({ method: 'GET', pathPrefix: '/drive/v3/files' })
      .filter((req) => req.query.q?.includes("mimeType != 'application/vnd.google-apps.folder'"));
    const followUpMissingGets = fakeDrive.getRequests({
      method: 'GET',
      pathPrefix: '/drive/v3/files/drv-missing-remote',
    });
    assert.equal(followUpFileLists.length, 0);
    assert.equal(followUpMissingGets.length, 0);

    const healthyRes = await app.request('/api/sync/external-changes/acc-1');
    assert.equal(healthyRes.status, 200);
    const report = (await healthyRes.json()) as {
      scannedFiles: number;
      unindexed: Array<{ driveFileId: string }>;
      missingRemote: Array<{ driveFileId: string }>;
    };
    assert.equal(report.scannedFiles, 1);
    assert.deepEqual(
      report.unindexed.map((item) => item.driveFileId),
      ['drv-live-only']
    );
    assert.deepEqual(
      report.missingRemote.map((item) => item.driveFileId),
      ['drv-missing-remote']
    );
    assert.equal(discrepancyCache.has('acc-1'), true);
  });

  it('reference-counts concurrent inFlightScans waiters and protects forceRefresh replacements from obsolete aborts', async () => {
    const { poolRootId } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    fakeDrive.seedFile('acc-1', {
      id: 'drv-shared-scan',
      name: 'shared-scan.txt',
      parents: [poolRootId],
      content: 'shared-scan-body',
    });
    seedLocalFile({
      id: 'f-shared-missing',
      accountId: 'acc-1',
      driveFileId: 'drv-shared-missing',
      virtualPath: '/shared-missing.txt',
      sizeBytes: 8,
    });

    const fileListQuery = `('${poolRootId}' in parents) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`;

    fakeDrive.clearRequests();
    const sharedBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: fileListQuery },
      once: true,
    });
    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    const waiter1 = scanAccountDiscrepancies('acc-1', false, { signal: ctrl1.signal });
    const waiter2 = scanAccountDiscrepancies('acc-1', false, { signal: ctrl2.signal });

    try {
      await fakeDrive.waitForBarrierHit(sharedBarrier);
      const entry = inFlightScans.get('acc-1');
      assert.ok(entry);
      assert.equal(entry.waiterCount, 2);

      ctrl1.abort();
      await assert.rejects(() => waiter1, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
      assert.equal(entry.waiterCount, 1);
      assert.equal(entry.controller.signal.aborted, false);
      assert.equal(inFlightScans.get('acc-1'), entry);
    } finally {
      fakeDrive.releaseBarrier(sharedBarrier);
    }

    const report2 = await waiter2;
    assert.equal(report2.scannedFiles, 1);
    assert.equal(discrepancyCache.has('acc-1'), true);
    assert.equal(inFlightScans.has('acc-1'), false);
    assert.equal(
      fakeDrive
        .getRequests({ method: 'GET', pathPrefix: '/drive/v3/files' })
        .filter((req) => req.query.q === fileListQuery).length,
      1
    );

    discrepancyCache.delete('acc-1');
    fakeDrive.clearRequests();
    const bothAbortBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: fileListQuery },
      once: true,
    });
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const waiterA = scanAccountDiscrepancies('acc-1', false, { signal: ctrlA.signal });
    const waiterB = scanAccountDiscrepancies('acc-1', false, { signal: ctrlB.signal });

    try {
      await fakeDrive.waitForBarrierHit(bothAbortBarrier);
      const entry = inFlightScans.get('acc-1');
      assert.ok(entry);
      assert.equal(entry.waiterCount, 2);

      ctrlA.abort();
      await assert.rejects(() => waiterA, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
      assert.equal(entry.waiterCount, 1);
      assert.equal(entry.controller.signal.aborted, false);

      ctrlB.abort();
      await assert.rejects(() => waiterB, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
      assert.equal(entry.waiterCount, 0);
      assert.equal(entry.controller.signal.aborted, true);
      assert.equal(inFlightScans.has('acc-1'), false);
    } finally {
      fakeDrive.releaseBarrier(bothAbortBarrier);
    }

    assert.equal(discrepancyCache.has('acc-1'), false);
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', pathPrefix: '/drive/v3/files/drv-shared-missing' }).length,
      0
    );

    const obsoleteBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: { q: fileListQuery },
      once: true,
    });
    const obsoleteCtrl = new AbortController();
    const replacementCtrl = new AbortController();
    const obsoleteScan = scanAccountDiscrepancies('acc-1', false, { signal: obsoleteCtrl.signal });
    let replacementBarrier: string | null = null;
    let replacementScan: Promise<Awaited<ReturnType<typeof scanAccountDiscrepancies>>> | null = null;

    try {
      await fakeDrive.waitForBarrierHit(obsoleteBarrier);
      const obsoleteEntry = inFlightScans.get('acc-1');
      assert.ok(obsoleteEntry);

      replacementBarrier = fakeDrive.addBarrier({
        method: 'GET',
        pathPrefix: '/drive/v3/files',
        queryMatch: {
          q: `('${poolRootId}' in parents) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        },
        once: true,
      });
      replacementScan = scanAccountDiscrepancies('acc-1', true, { signal: replacementCtrl.signal });
      const replacementEntry = inFlightScans.get('acc-1');
      assert.ok(replacementEntry);
      assert.notEqual(replacementEntry, obsoleteEntry);

      await fakeDrive.waitForBarrierHit(replacementBarrier);
      obsoleteCtrl.abort();
      await assert.rejects(() => obsoleteScan, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
      assert.equal(inFlightScans.get('acc-1'), replacementEntry);
      assert.equal(replacementEntry.controller.signal.aborted, false);
    } finally {
      fakeDrive.releaseBarrier(obsoleteBarrier);
      if (replacementBarrier) {
        fakeDrive.releaseBarrier(replacementBarrier);
      }
      void obsoleteScan.catch(() => {});
    }

    const replacementReport = await replacementScan!;
    assert.equal(replacementReport.scannedFiles, 1);
    assert.equal(inFlightScans.has('acc-1'), false);
    assert.equal(discrepancyCache.has('acc-1'), true);
  });

  it('formats cross-account and same-account occupant updatedAt from Unix seconds and suppresses mid-scan local commits', async () => {
    const { poolRootId: poolRoot1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: poolRoot2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    const crossBody = 'cross-account-identical';
    const acc2File = fakeDrive.seedFile('acc-2', {
      id: 'drv-acc2-ts',
      name: 'shared-ts.txt',
      parents: [poolRoot2],
      content: crossBody,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-acc2-ts' },
    });
    seedLocalFile({
      id: 'f-acc2-ts',
      accountId: 'acc-2',
      driveFileId: acc2File.id,
      virtualPath: '/shared-ts.txt',
      sizeBytes: crossBody.length,
      hash: md5Hex(crossBody),
    });
    env.sqlite.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(1735689600, 'f-acc2-ts');

    fakeDrive.seedFile('acc-1', {
      id: 'drv-acc1-ts-incoming',
      name: 'shared-ts.txt',
      parents: [poolRoot1],
      content: crossBody,
    });

    const ownOrig = fakeDrive.seedFile('acc-1', {
      id: 'drv-own-orig-ts',
      name: 'own-ts.txt',
      parents: [poolRoot1],
      content: 'own-original',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-own-orig-ts' },
    });
    seedLocalFile({
      id: 'f-own-orig-ts',
      accountId: 'acc-1',
      driveFileId: ownOrig.id,
      virtualPath: '/own-ts.txt',
      sizeBytes: 'own-original'.length,
      hash: md5Hex('own-original'),
    });
    env.sqlite.prepare('UPDATE files SET updated_at = ? WHERE id = ?').run(1735776000, 'f-own-orig-ts');

    fakeDrive.seedFile('acc-1', {
      id: 'drv-own-dup-ts',
      name: 'own-ts.txt',
      parents: [poolRoot1],
      content: 'own-different-bytes',
    });

    const midCommitRemote = fakeDrive.seedFile('acc-1', {
      id: 'drv-mid-commit',
      name: 'mid-commit.txt',
      parents: [poolRoot1],
      content: 'mid-commit-bytes',
    });

    const listBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      queryMatch: {
        q: `('${poolRoot1}' in parents) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      },
      once: true,
    });

    const scanPromise = scanAccountDiscrepancies('acc-1', true);
    try {
      await fakeDrive.waitForBarrierHit(listBarrier);
      seedLocalFile({
        id: 'f-mid-commit',
        accountId: 'acc-1',
        driveFileId: midCommitRemote.id,
        virtualPath: '/mid-commit.txt',
        sizeBytes: 'mid-commit-bytes'.length,
        hash: md5Hex('mid-commit-bytes'),
      });
    } finally {
      fakeDrive.releaseBarrier(listBarrier);
    }

    const report = await scanPromise;
    assert.equal(report.unindexed.length, 0);
    assert.deepEqual(
      report.conflicts.map((conflict) => ({
        driveFileId: conflict.driveFileId,
        virtualPath: conflict.virtualPath,
        isExactDuplicate: conflict.isExactDuplicate,
        existingAccountId: conflict.existingFile.accountId,
        existingAccountEmail: conflict.existingFile.accountEmail,
        existingUpdatedAt: conflict.existingFile.updatedAt,
        existingUpdatedAtSource: conflict.existingFile.updatedAtSource,
      })),
      [
        {
          driveFileId: 'drv-own-dup-ts',
          virtualPath: '/own-ts.txt',
          isExactDuplicate: false,
          existingAccountId: 'acc-1',
          existingAccountEmail: 'acc1@example.com',
          existingUpdatedAt: '2025-01-02T00:00:00.000Z',
          existingUpdatedAtSource: 'index',
        },
        {
          driveFileId: 'drv-acc1-ts-incoming',
          virtualPath: '/shared-ts.txt',
          isExactDuplicate: true,
          existingAccountId: 'acc-2',
          existingAccountEmail: 'acc2@example.com',
          existingUpdatedAt: '2025-01-01T00:00:00.000Z',
          existingUpdatedAtSource: 'index',
        },
      ]
    );
  });

  it('uses indexed SQLite query plans for discrepancy scan account and pool-path lookups', () => {
    registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    registerAccountWithPoolRoot('acc-2', 'acc2@example.com');
    registerAccountWithPoolRoot('acc-3', 'acc3@example.com');

    for (let i = 0; i < 60; i += 1) {
      const accountId = `acc-${(i % 3) + 1}`;
      seedLocalFile({
        id: `f-plan-${i}`,
        accountId,
        driveFileId: `drv-plan-${i}`,
        virtualPath: `/plan/file-${i}.txt`,
        sizeBytes: 16,
      });
    }

    const planText = (sql: string, ...params: unknown[]): string => {
      const rows = env.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      return rows.map((row) => row.detail).join(' | ');
    };

    const knownFilesPlan = planText(
      'SELECT id, drive_file_id, virtual_path, size_bytes, hash, updated_at FROM files WHERE account_id = ? AND pool_id = ? AND is_trashed = 0',
      'acc-1',
      1
    );
    assert.match(knownFilesPlan, /SEARCH files USING INDEX (files_account_pool_trashed_idx|files_pool_trashed_account_size_idx)/);
    assert.doesNotMatch(knownFilesPlan, /\bSCAN files\b/);

    const activeAfterPlan = planText(
      'SELECT id, drive_file_id, virtual_path FROM files WHERE account_id = ? AND pool_id = ? AND is_trashed = 0',
      'acc-1',
      1
    );
    assert.match(activeAfterPlan, /SEARCH files USING INDEX (files_account_pool_trashed_idx|files_pool_trashed_account_size_idx)/);
    assert.doesNotMatch(activeAfterPlan, /\bSCAN files\b/);

    const poolPathPlan = planText(
      'SELECT id, account_id, drive_file_id, size_bytes, hash, updated_at FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1',
      1,
      '/plan/file-1.txt'
    );
    assert.match(poolPathPlan, /SEARCH files USING INDEX (files_pool_path_idx|files_pool_trashed_path_idx)/);
    assert.doesNotMatch(poolPathPlan, /\bSCAN files\b/);

    const poolAccountsPlan = planText(
      'SELECT id, email, display_name, root_folder_id FROM accounts WHERE pool_id = ?',
      1
    );
    assert.match(poolAccountsPlan, /SEARCH accounts USING INDEX accounts_pool_idx/);
    assert.doesNotMatch(poolAccountsPlan, /\bSCAN accounts\b/);
  });
});
