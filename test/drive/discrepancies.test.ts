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
  let pendingAppPropertyDriveIds: typeof import('../../src/server/drive/core/localIndex.js').pendingAppPropertyDriveIds;
  let discrepancyCache: typeof import('../../src/server/drive/discrepancies/cache.js').discrepancyCache;
  let scanAccountDiscrepancies: typeof import('../../src/server/drive/discrepancies/scan.js').scanAccountDiscrepancies;
  let acceptExternalFile: typeof import('../../src/server/drive/discrepancies/actions.js').acceptExternalFile;
  let ejectFileToDriveRoot: typeof import('../../src/server/drive/discrepancies/actions.js').ejectFileToDriveRoot;
  let resolvePathConflict: typeof import('../../src/server/drive/discrepancies/conflicts.js').resolvePathConflict;
  let resolvePathConflictsBatch: typeof import('../../src/server/drive/discrepancies/conflicts.js').resolvePathConflictsBatch;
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
      syncMod,
      cacheMod,
      scanMod,
      detectorMod,
      conflictsMod,
      transferMod,
      outboxMod,
    ] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/storage/index.js'),
      import('../../src/server/drive/core/errors.js'),
      import('../../src/server/drive/core/localIndex.js'),
      import('../../src/server/drive/discrepancies/cache.js'),
      import('../../src/server/drive/discrepancies/scan.js'),
      import('../../src/server/drive/discrepancies/actions.js'),
      import('../../src/server/drive/discrepancies/conflicts.js'),
      import('../../src/server/drive/transfers/streaming.js'),
      import('../../src/server/drive/outbox/worker.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    MAX_SINGLE_FILE_BYTES = storageMod.MAX_SINGLE_FILE_BYTES;
    ItemConflictError = errorsMod.ItemConflictError;
    pendingAppPropertyDriveIds = syncMod.pendingAppPropertyDriveIds;
    discrepancyCache = cacheMod.discrepancyCache;
    scanAccountDiscrepancies = scanMod.scanAccountDiscrepancies;
    acceptExternalFile = detectorMod.acceptExternalFile;
    ejectFileToDriveRoot = detectorMod.ejectFileToDriveRoot;
    resolvePathConflict = conflictsMod.resolvePathConflict;
    resolvePathConflictsBatch = conflictsMod.resolvePathConflictsBatch;
    executeStreamingUpload = transferMod.executeStreamingUpload;
    drainOutbox = outboxMod.drainOutbox;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    startOutboxWorker = outboxMod.startOutboxWorker;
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
    poolId?: number;
    sizeBytes?: number;
    mimeType?: string;
    hash?: string | null;
    isTrashed?: boolean;
  }): void {
    const poolId = opts.poolId ?? 1;
    const parentDir = path.posix.dirname(opts.virtualPath);
    const folderId = parentDir === '/' || parentDir === '.' ? null : seedLocalFolder(poolId, parentDir);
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
        poolId,
        opts.virtualPath,
        name,
        opts.sizeBytes ?? 16,
        opts.mimeType ?? 'text/plain',
        opts.hash ?? null,
        opts.accountId,
        opts.driveFileId,
        folderId,
        opts.isTrashed ? 1 : 0,
        opts.isTrashed ? Math.floor(Date.now() / 1000) : null
      );
  }

  function getFakeFile(fileId: string) {
    return fakeDrive.getFile(fileId);
  }

  it('classifies all 5 buckets deterministically with sibling tie-breaking by discrepancyType, modifiedTime, and driveFileId', async () => {
    const { poolRootId: poolRoot1 } = registerAccountWithPoolRoot('acc-1', 'acc1@example.com');
    const { poolRootId: poolRoot2 } = registerAccountWithPoolRoot('acc-2', 'acc2@example.com');

    // Clean indexed baseline file (must not appear in any discrepancy bucket)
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

    // Bucket 1: overCeiling
    fakeDrive.seedFile('acc-1', {
      id: 'drv-huge',
      name: 'huge.bin',
      parents: [poolRoot1],
      content: 'x',
      sizeBytes: MAX_SINGLE_FILE_BYTES + 1,
    });

    // Bucket 2a: indexed conflicts (cross-account active occupant, exact duplicate vs differing content)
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

    // Bucket 3 & 4 + Bucket 2b (unindexed siblings): tie-breaking rule 1 (discrepancyType: modified beats unindexed)
    // Put the indexed file at a different original path so it is classified as 'modified' at /tie-type.txt
    // while another unindexed sibling also sits at /tie-type.txt with a newer modifiedTime.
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

    // Tie-breaking rule 2 (modifiedTime: newer wins)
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

    // Tie-breaking rule 3 (driveFileId: lexicographically smaller wins on identical modifiedTime)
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

    // Standalone modified file (hash drift at same path)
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

    // Bucket 5: missingRemote (404 deleted, trashed remotely, and moved outside pool to Drive root)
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

    // Active file must remain untrashed on Drive with intact appProperties and active in SQLite.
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

    // Clearing the fault allows replace_existing to converge cleanly.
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

    // Concurrent writer replaces /race.txt in SQLite before resolvePathConflict commits.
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

    // Zero PATCH mutations may have reached Google Drive.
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

    // Part A: single keep_both Drive 500 rolls back SQLite and leaves Drive untouched.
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

    // Part B: single keep_both concurrent insertion while GET is paused skips the taken copy path inside immediate tx.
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

    // Part C: batch keep_both with Drive fault on item 2 and concurrent racer inserting /batch (copy).txt mid-GET.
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

    // Concurrent writer takes /batch (copy).txt while batch metadata GET is in flight.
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

    // Failed item batch2 must not be renamed/stamped on Drive or left indexed in SQLite.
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

    // Expire the 30s discrepancy cache before resolving without replacedDriveFileId.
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

    // User externally moves the file from subA to subB on Drive before clicking Eject.
    fakeDrive.mutateFile('acc-1', movedFile.id, {
      removeParents: [subA.id],
      addParents: [subB.id],
    });

    fakeDrive.clearRequests();
    await ejectFileToDriveRoot('acc-1', movedFile.id);
    assert.ok(fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${movedFile.id}` }).length > 0);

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

    // Seed a file that exists locally and will be moved into a brand-new subfolder mid-scan.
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

    // Seed an accepted file still in pending_drive_sync (must never be flagged missingRemote).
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

    // Pause scanAccountDiscrepancies after resolveRemoteFolderTree finishes, right before listing files.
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

    // Concurrently upload a file into a brand-new mirrored folder not in validFolderIds.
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

    // Move relocated.txt into that newly created folder so the root folder listing misses it.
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

    // Part A: transient 500 during acceptExternalFile background stamp -> retried by drainOutbox.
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
      .prepare('SELECT attempts, last_error FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
      .get('acc-1', retryFile.id) as { attempts: number; last_error: string | null };
    assert.ok(failedRow.attempts >= 1);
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

    // Part B1: 404 during immediate stampAcceptedAppProperties deletes pending_drive_sync right away.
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

    // Part B2: 404 during drainOutbox deletes persisted pending_drive_sync row cleanly.
    const goneDrainId = 'drv-gone-drain';
    seedLocalFile({
      id: 'f-gone-drain',
      accountId: 'acc-1',
      driveFileId: goneDrainId,
      virtualPath: '/gone-drain.txt',
      sizeBytes: 5,
    });
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at)
         VALUES (?, ?, ?, ?, 1, 0)`
      )
      .run('acc-1', goneDrainId, '/gone-drain.txt', 'f-gone-drain');

    const drained404 = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained404.drained, true);
    assert.equal(
      env.sqlite
        .prepare('SELECT 1 FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
        .get('acc-1', goneDrainId),
      undefined
    );
  });
});
