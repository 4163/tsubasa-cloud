import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;

describe('S2-2: Drive outbox ordering, retry, idempotency, and drain', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let getDriveDebugState: typeof import('../../src/server/drive/debugState.js').getDriveDebugState;
  let enqueueDriveOutbox: typeof import('../../src/server/drive/outbox/worker.js').enqueueDriveOutbox;
  let drainOutbox: typeof import('../../src/server/drive/outbox/worker.js').drainOutbox;
  let getMaxOutboxId: typeof import('../../src/server/drive/outbox/worker.js').getMaxOutboxId;
  let runDrainCycle: typeof import('../../src/server/drive/outbox/worker.js').runDrainCycle;
  let startOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').startOutboxWorker;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;
  let drainOutboxForAccount: typeof import('../../src/server/drive/outbox/queue.js').drainOutboxForAccount;
  let getBlockedOutboxTargetsSnapshot: typeof import('../../src/server/drive/outbox/queue.js').getBlockedOutboxTargetsSnapshot;
  let getPendingDriveSyncDriveIds: typeof import('../../src/server/drive/outbox/queue.js').getPendingDriveSyncDriveIds;
  let insertOutboxEntries: typeof import('../../src/server/drive/outbox/queue.js').insertOutboxEntries;
  let MAX_OUTBOX_ATTEMPTS: number;
  let selectNextReadyForAccount: typeof import('../../src/server/drive/outbox/queue.js').selectNextReadyForAccount;
  let moveItems: typeof import('../../src/server/drive/operations/move.js').moveItems;
  let trashFile: typeof import('../../src/server/drive/operations/trash.js').trashFile;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [authMod, debugMod, outboxMod, outboxQueueMod, moveMod, trashMod] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/outbox/worker.js'),
      import('../../src/server/drive/outbox/queue.js'),
      import('../../src/server/drive/operations/move.js'),
      import('../../src/server/drive/operations/trash.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    getDriveDebugState = debugMod.getDriveDebugState;
    enqueueDriveOutbox = outboxMod.enqueueDriveOutbox;
    drainOutbox = outboxMod.drainOutbox;
    getMaxOutboxId = outboxMod.getMaxOutboxId;
    runDrainCycle = outboxMod.runDrainCycle;
    startOutboxWorker = outboxMod.startOutboxWorker;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    drainOutboxForAccount = outboxQueueMod.drainOutboxForAccount;
    getBlockedOutboxTargetsSnapshot = outboxQueueMod.getBlockedOutboxTargetsSnapshot;
    getPendingDriveSyncDriveIds = outboxQueueMod.getPendingDriveSyncDriveIds;
    insertOutboxEntries = outboxQueueMod.insertOutboxEntries;
    MAX_OUTBOX_ATTEMPTS = outboxQueueMod.MAX_OUTBOX_ATTEMPTS;
    selectNextReadyForAccount = outboxQueueMod.selectNextReadyForAccount;
    moveItems = moveMod.moveItems;
    trashFile = trashMod.trashFile;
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

  function registerAccount(
    accountId: string,
    email: string,
    options: { poolId?: number; expiredAccessToken?: boolean } = {}
  ): FakeDriveAccountHandle {
    const poolId = options.poolId ?? 1;
    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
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
        expiry_date: options.expiredAccessToken
          ? Date.now() - 60_000
          : Date.now() + 3_600_000,
      }),
      'utf8'
    );

    authPool.scan();

    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, handle.quotaLimitBytes, handle.rootFolderId);

    return handle;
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
    isTrashed?: boolean;
  }): void {
    const poolId = opts.poolId ?? 1;
    const dir = path.posix.dirname(opts.virtualPath);
    const folderId = dir === '/' || dir === '.' ? null : seedLocalFolder(poolId, dir);
    const name = path.posix.basename(opts.virtualPath);
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, trashed_at)
         VALUES (?, ?, ?, ?, ?, 'text/plain', NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        poolId,
        opts.virtualPath,
        name,
        opts.sizeBytes ?? 16,
        opts.accountId,
        opts.driveFileId,
        folderId,
        opts.isTrashed ? 1 : 0,
        opts.isTrashed ? Math.floor(Date.now() / 1000) : null
      );
  }

  function markOutboxFailedWithFutureBackoff(outboxId: string, backoffMs = 60_000): void {
    env.sqlite
      .prepare(
        `UPDATE drive_outbox
         SET status = 'failed', attempts = 1, next_retry_at = ?, last_error = 'transient error'
         WHERE id = ?`
      )
      .run(Date.now() + backoffMs, outboxId);
  }

  it('Finding #1: blocks folder_prune_account and folder_rename_account from leapfrogging retrying file_move (with path normalization)', async () => {
    const acc = registerAccount('acc-f1-move', 'f1-move@example.com');
    const srcFolder = fakeDrive.seedFolder(acc.email, {
      name: 'src-dir',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const remoteFile = fakeDrive.seedFile(acc.email, {
      name: 'doc.txt',
      parents: [srcFolder.id],
      content: 'hello',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'file-move-1' },
    });

    seedLocalFile({
      id: 'file-move-1',
      accountId: acc.accountId,
      driveFileId: remoteFile.id,
      virtualPath: '/src-dir/doc.txt',
    });
    seedLocalFolder(1, '/dst-dir');

    stopOutboxWorker();
    await moveItems([{ id: 'file-move-1', type: 'file' }], '/dst-dir', 1, 'reject');

    const moveRow = env.sqlite
      .prepare(`SELECT id, payload_json FROM drive_outbox WHERE account_id = ? AND op_type = 'file_move'`)
      .get(acc.accountId) as { id: string; payload_json: string } | undefined;
    assert.ok(moveRow, 'moveItems should enqueue a file_move outbox entry');
    const movePayload = JSON.parse(moveRow.payload_json) as {
      sourceFolder?: string;
      oldVirtualPath?: string;
    };
    assert.equal(movePayload.sourceFolder, '/src-dir');
    assert.equal(movePayload.oldVirtualPath, '/src-dir/doc.txt');

    markOutboxFailedWithFutureBackoff(moveRow.id);

    const [pruneId, renameId, unrelatedId] = insertOutboxEntries([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_prune_account',
        payload: { sourceFolderPathsToPrune: ['/src-dir/'] },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_rename_account',
        payload: {
          oldFolderPath: '/src-dir/',
          newFolderPath: '/src-renamed/',
          newName: 'src-renamed',
          files: [],
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_prune_account',
        payload: { sourceFolderPathsToPrune: ['/unrelated-dir'] },
      },
    ]);

    const now = Date.now();
    const blocked = getBlockedOutboxTargetsSnapshot(now);
    const blockedIds = new Set(blocked.map((b) => b.outboxId));
    assert.ok(blockedIds.has(pruneId), 'folder_prune_account on source folder must be blocked');
    assert.ok(blockedIds.has(renameId), 'folder_rename_account on source folder must be blocked');
    assert.ok(!blockedIds.has(unrelatedId), 'unrelated folder_prune_account must not be blocked');

    const next = selectNextReadyForAccount(acc.accountId, now);
    assert.equal(next?.id, unrelatedId, 'only the unrelated op should be eligible to run');
  });

  it('Finding #1: blocks folder ops on source folder behind retrying file_trash (payload virtualPath and legacy SQLite fallback)', async () => {
    const acc = registerAccount('acc-f1-trash', 'f1-trash@example.com');
    const docsFolder = fakeDrive.seedFolder(acc.email, {
      name: 'docs',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const f1 = fakeDrive.seedFile(acc.email, {
      name: 'a.txt',
      parents: [docsFolder.id],
      content: 'a',
    });
    const f2 = fakeDrive.seedFile(acc.email, {
      name: 'b.txt',
      parents: [docsFolder.id],
      content: 'b',
    });

    seedLocalFile({
      id: 'file-trash-1',
      accountId: acc.accountId,
      driveFileId: f1.id,
      virtualPath: '/docs/a.txt',
    });
    seedLocalFile({
      id: 'file-trash-2',
      accountId: acc.accountId,
      driveFileId: f2.id,
      virtualPath: '/legacy/sub/b.txt',
    });

    stopOutboxWorker();
    await trashFile('file-trash-1');

    const trashRow = env.sqlite
      .prepare(`SELECT id, payload_json FROM drive_outbox WHERE account_id = ? AND op_type = 'file_trash'`)
      .get(acc.accountId) as { id: string; payload_json: string } | undefined;
    assert.ok(trashRow);
    assert.equal(
      (JSON.parse(trashRow.payload_json) as { virtualPath?: string }).virtualPath,
      '/docs/a.txt'
    );
    markOutboxFailedWithFutureBackoff(trashRow.id);

    const [legacyTrashId, pruneDocsId, renameLegacyParentId] = insertOutboxEntries([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_trash',
        driveFileId: f2.id,
        payload: { fileId: 'file-trash-2', driveFileId: f2.id },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_prune_account',
        payload: { sourceFolderPathsToPrune: ['/docs'] },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_rename_account',
        payload: {
          oldFolderPath: '/legacy',
          newFolderPath: '/legacy-renamed',
          newName: 'legacy-renamed',
          files: [],
        },
      },
    ]);
    markOutboxFailedWithFutureBackoff(legacyTrashId);

    const now = Date.now();
    assert.equal(
      selectNextReadyForAccount(acc.accountId, now),
      undefined,
      'neither prune on /docs nor ancestor rename on /legacy may leapfrog retrying file_trash ops'
    );
    const blockedIds = new Set(getBlockedOutboxTargetsSnapshot(now).map((b) => b.outboxId));
    assert.ok(blockedIds.has(pruneDocsId));
    assert.ok(blockedIds.has(renameLegacyParentId));
  });

  it('Finding #1: unrelated root-level "/" file ops do not head-of-line block each other while same-driveFileId ops still serialize', async () => {
    const acc = registerAccount('acc-f1-root', 'f1-root@example.com');
    const rootA = fakeDrive.seedFile(acc.email, {
      name: 'a.txt',
      parents: [acc.rootFolderId],
      content: 'a',
    });
    const rootB = fakeDrive.seedFile(acc.email, {
      name: 'b.txt',
      parents: [acc.rootFolderId],
      content: 'b',
    });

    stopOutboxWorker();
    const [blockedRootAId, sameFileAId, unrelatedRootBId] = insertOutboxEntries([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_move',
        driveFileId: rootA.id,
        payload: {
          fileId: 'root-a',
          driveFileId: rootA.id,
          oldVirtualPath: '/a.txt',
          sourceFolder: '/',
          newVirtualPath: '/a-renamed.txt',
          destFolder: '/',
          wasTrashed: false,
          newName: 'a-renamed.txt',
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: rootA.id,
        payload: {
          fileId: 'root-a',
          driveFileId: rootA.id,
          newName: 'a-final.txt',
          newVirtualPath: '/a-final.txt',
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: rootB.id,
        payload: {
          fileId: 'root-b',
          driveFileId: rootB.id,
          newName: 'b-renamed.txt',
          newVirtualPath: '/b-renamed.txt',
        },
      },
    ]);
    markOutboxFailedWithFutureBackoff(blockedRootAId);

    const next = selectNextReadyForAccount(acc.accountId, Date.now());
    assert.equal(next?.id, unrelatedRootBId, 'unrelated root file must not be blocked by "/"');

    const blockedIds = new Set(getBlockedOutboxTargetsSnapshot(Date.now()).map((b) => b.outboxId));
    assert.ok(blockedIds.has(sameFileAId), 'second op on same driveFileId must stay blocked');
    assert.ok(!blockedIds.has(unrelatedRootBId), 'unrelated root file must not appear blocked');

    startOutboxWorker();
    await runDrainCycle();

    assert.equal(fakeDrive.getFile(rootB.id)?.name, 'b-renamed.txt');
    assert.equal(fakeDrive.getFile(rootA.id)?.name, 'a.txt');
    const remainingIds = (
      env.sqlite
        .prepare('SELECT id FROM drive_outbox WHERE account_id = ? ORDER BY rowid ASC')
        .all(acc.accountId) as Array<{ id: string }>
    ).map((r) => r.id);
    assert.deepEqual(remainingIds, [blockedRootAId, sameFileAId]);
  });

  it('Finding #2: folder_rename_account and folder_move_account tolerate 404/410 on one item and complete remaining folders + duplicate cleanup', async () => {
    const acc = registerAccount('acc-f2-folder', 'f2-folder@example.com');

    const alpha1 = fakeDrive.seedFolder(acc.email, {
      name: 'alpha',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const alpha2 = fakeDrive.seedFolder(acc.email, {
      name: 'alpha',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const alphaEmpty = fakeDrive.seedFolder(acc.email, {
      name: 'alpha',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(acc.email, { name: 'c1.txt', parents: [alpha1.id], content: '1' });
    fakeDrive.seedFile(acc.email, { name: 'c2.txt', parents: [alpha2.id], content: '2' });

    fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${alpha1.id}`,
      status: 404,
      reason: 'notFound',
      message: 'Folder gone remotely',
    });

    enqueueDriveOutbox([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_rename_account',
        payload: {
          oldFolderPath: '/alpha',
          newFolderPath: '/beta',
          newName: 'beta',
          files: [],
        },
      },
    ]);

    const renameRes = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(renameRes.drained, true);
    assert.equal(renameRes.dead, 0);
    assert.equal(fakeDrive.getFile(alpha2.id)?.name, 'beta');
    assert.equal(fakeDrive.getFile(alphaEmpty.id)?.trashed, true);

    fakeDrive.clearFaults();

    const src1 = fakeDrive.seedFolder(acc.email, {
      name: 'src',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const src2 = fakeDrive.seedFolder(acc.email, {
      name: 'src',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const srcEmpty = fakeDrive.seedFolder(acc.email, {
      name: 'src',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const dstFolder = fakeDrive.seedFolder(acc.email, {
      name: 'dst',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(acc.email, { name: 'm1.txt', parents: [src1.id], content: '1' });
    fakeDrive.seedFile(acc.email, { name: 'm2.txt', parents: [src2.id], content: '2' });

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${src1.id}`,
      status: 410,
      reason: 'gone',
      message: 'Folder permanently gone',
    });

    enqueueDriveOutbox([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_move_account',
        payload: {
          oldFolderPath: '/src',
          newFolderPath: '/dst/src',
          destFolder: '/dst',
          files: [],
        },
      },
    ]);

    const moveRes = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(moveRes.drained, true);
    assert.equal(moveRes.dead, 0);
    assert.deepEqual(fakeDrive.getFile(src2.id)?.parents, [dstFolder.id]);
    assert.equal(fakeDrive.getFile(srcEmpty.id)?.trashed, true);
  });

  it('Finding #2: folder_merge_account tolerates missing 404/410 file, moves remaining files, ensures target folders, and prunes source folder', async () => {
    const acc = registerAccount('acc-f2-merge', 'f2-merge@example.com');
    const srcFolder = fakeDrive.seedFolder(acc.email, {
      name: 'merge-src',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const dstFolder = fakeDrive.seedFolder(acc.email, {
      name: 'merge-dst',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const liveFile = fakeDrive.seedFile(acc.email, {
      name: 'keep.txt',
      parents: [srcFolder.id],
      content: 'keep',
    });

    enqueueDriveOutbox([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_merge_account',
        payload: {
          oldFolderPath: '/merge-src',
          sourceFolderPathsToPrune: ['/merge-src'],
          ensuredFolderPaths: ['/merge-dst/empty-sub'],
          files: [
            {
              id: 'file-missing',
              driveFileId: 'nonexistent-drive-file',
              newVirtualPath: '/merge-dst/gone.txt',
              destFolder: '/merge-dst',
              wasTrashed: false,
            },
            {
              id: 'file-live',
              driveFileId: liveFile.id,
              newVirtualPath: '/merge-dst/keep.txt',
              destFolder: '/merge-dst',
              wasTrashed: false,
            },
          ],
        },
      },
    ]);

    const res = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(res.drained, true);
    assert.equal(res.dead, 0);
    assert.deepEqual(fakeDrive.getFile(liveFile.id)?.parents, [dstFolder.id]);
    assert.equal(fakeDrive.getFile(srcFolder.id)?.trashed, true, 'emptied source folder must be pruned');

    const ensuredSub = fakeDrive
      .getState()
      .files.find(
        (f) =>
          f.name === 'empty-sub' &&
          f.mimeType === 'application/vnd.google-apps.folder' &&
          f.parents.includes(dstFolder.id) &&
          !f.trashed
      );
    assert.ok(ensuredSub, 'ensuredFolderPaths must still be created after a 404 item');
  });

  it('Finding #3: post-commit crash retries never send identical addParents and removeParents across file_move, file_restore, folder_move_account, and folder_merge_account', async () => {
    const acc = registerAccount('acc-f3', 'f3@example.com');
    const staleFolder = fakeDrive.seedFolder(acc.email, {
      name: 'stale',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const targetFolder = fakeDrive.seedFolder(acc.email, {
      name: 'target',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });

    const movedFile = fakeDrive.seedFile(acc.email, {
      name: 'already-moved.txt',
      parents: [targetFolder.id],
      content: 'abc',
    });
    const multiParentFile = fakeDrive.seedFile(acc.email, {
      name: 'multi.txt',
      parents: [targetFolder.id, staleFolder.id],
      content: 'def',
    });
    const restoreFile = fakeDrive.seedFile(acc.email, {
      name: 'restored.txt',
      parents: [targetFolder.id],
      trashed: true,
      content: 'ghi',
    });
    const movedFolder = fakeDrive.seedFolder(acc.email, {
      name: 'nested',
      parents: [staleFolder.id, targetFolder.id],
      appProperties: { tsubasa_managed: 'true' },
    });
    const sameParentFolder = fakeDrive.seedFolder(acc.email, {
      name: 'already-there',
      parents: [targetFolder.id],
      appProperties: { tsubasa_managed: 'true' },
    });
    const mergeSrcFolder = fakeDrive.seedFolder(acc.email, {
      name: 'merge-src',
      parents: [acc.rootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const alreadyMergedFile = fakeDrive.seedFile(acc.email, {
      name: 'done.txt',
      parents: [targetFolder.id],
      content: 'jkl',
    });

    fakeDrive.clearRequests();

    enqueueDriveOutbox([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_move',
        driveFileId: movedFile.id,
        payload: {
          fileId: 'f-moved',
          driveFileId: movedFile.id,
          oldVirtualPath: '/stale/already-moved.txt',
          sourceFolder: '/stale',
          newVirtualPath: '/target/renamed.txt',
          destFolder: '/target',
          wasTrashed: false,
          newName: 'renamed.txt',
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_move',
        driveFileId: multiParentFile.id,
        payload: {
          fileId: 'f-multi',
          driveFileId: multiParentFile.id,
          oldVirtualPath: '/stale/multi.txt',
          sourceFolder: '/stale',
          newVirtualPath: '/target/multi.txt',
          destFolder: '/target',
          wasTrashed: false,
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_restore',
        driveFileId: restoreFile.id,
        payload: {
          fileId: 'f-restore',
          driveFileId: restoreFile.id,
          restoredPath: '/target/restored.txt',
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_move_account',
        payload: {
          oldFolderPath: '/stale/nested',
          newFolderPath: '/target/nested',
          destFolder: '/target',
          files: [],
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_move_account',
        payload: {
          oldFolderPath: '/target/already-there',
          newFolderPath: '/target/already-there',
          destFolder: '/target',
          files: [],
        },
      },
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'folder_merge_account',
        payload: {
          oldFolderPath: '/merge-src',
          sourceFolderPathsToPrune: ['/merge-src'],
          ensuredFolderPaths: [],
          files: [
            {
              id: 'f-merged',
              driveFileId: alreadyMergedFile.id,
              newVirtualPath: '/target/done.txt',
              destFolder: '/target',
              wasTrashed: false,
            },
          ],
        },
      },
    ]);

    const res = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(res.drained, true);
    assert.equal(res.dead, 0);

    const patchReqs = fakeDrive.getRequests({ method: 'PATCH', pathPrefix: '/drive/v3/files/' });
    for (const req of patchReqs) {
      const addList = (req.query.addParents ?? '').split(',').filter(Boolean);
      const removeList = (req.query.removeParents ?? '').split(',').filter(Boolean);
      const overlap = addList.filter((id) => removeList.includes(id));
      assert.deepEqual(
        overlap,
        [],
        `PATCH ${req.path} must never send identical addParents and removeParents`
      );
    }

    const movedPatch = patchReqs.find((r) => r.path === `/drive/v3/files/${movedFile.id}`);
    assert.ok(movedPatch);
    assert.equal(movedPatch.query.addParents, undefined);
    assert.equal(movedPatch.query.removeParents, undefined);
    assert.deepEqual(fakeDrive.getFile(movedFile.id)?.parents, [targetFolder.id]);
    assert.equal(fakeDrive.getFile(movedFile.id)?.name, 'renamed.txt');

    const multiPatch = patchReqs.find((r) => r.path === `/drive/v3/files/${multiParentFile.id}`);
    assert.ok(multiPatch);
    assert.equal(multiPatch.query.addParents, undefined);
    assert.equal(multiPatch.query.removeParents, staleFolder.id);
    assert.deepEqual(fakeDrive.getFile(multiParentFile.id)?.parents, [targetFolder.id]);

    const restorePatch = patchReqs.find((r) => r.path === `/drive/v3/files/${restoreFile.id}`);
    assert.ok(restorePatch);
    assert.equal(restorePatch.query.addParents, undefined);
    assert.equal(restorePatch.query.removeParents, undefined);
    assert.equal(fakeDrive.getFile(restoreFile.id)?.trashed, false);

    const folderMovePatch = patchReqs.find((r) => r.path === `/drive/v3/files/${movedFolder.id}`);
    assert.ok(folderMovePatch);
    assert.equal(folderMovePatch.query.addParents, undefined);
    assert.equal(folderMovePatch.query.removeParents, staleFolder.id);
    assert.deepEqual(fakeDrive.getFile(movedFolder.id)?.parents, [targetFolder.id]);

    const sameParentPatch = patchReqs.find(
      (r) => r.path === `/drive/v3/files/${sameParentFolder.id}`
    );
    assert.ok(sameParentPatch);
    assert.equal(sameParentPatch.query.addParents, undefined);
    assert.equal(sameParentPatch.query.removeParents, undefined);
    assert.deepEqual(fakeDrive.getFile(sameParentFolder.id)?.parents, [targetFolder.id]);

    const mergePatch = patchReqs.find((r) => r.path === `/drive/v3/files/${alreadyMergedFile.id}`);
    assert.ok(mergePatch);
    assert.equal(mergePatch.query.addParents, undefined);
    assert.equal(mergePatch.query.removeParents, undefined);
    assert.deepEqual(fakeDrive.getFile(alreadyMergedFile.id)?.parents, [targetFolder.id]);
    assert.equal(fakeDrive.getFile(mergeSrcFolder.id)?.trashed, true);
  });

  it('Finding #4: HTTP 401 and OAuth invalid_grant mark account sync error for both drive_outbox and pending_drive_sync', async () => {
    const acc401 = registerAccount('acc-401', 'auth401@example.com');
    const file401 = fakeDrive.seedFile(acc401.email, {
      name: 'secret.txt',
      parents: [acc401.rootFolderId],
      content: 'x',
    });
    fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${file401.id}`,
      status: 401,
      reason: 'authError',
      message: 'Invalid Credentials',
    });

    enqueueDriveOutbox([
      {
        accountId: acc401.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: file401.id,
        payload: {
          fileId: 'f-401',
          driveFileId: file401.id,
          newName: 'secret-2.txt',
          newVirtualPath: '/secret-2.txt',
        },
      },
    ]);

    const res401 = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(res401.drained, true);
    assert.equal(res401.dead, 1);

    const accRow401 = env.sqlite
      .prepare('SELECT sync_state FROM accounts WHERE id = ?')
      .get(acc401.accountId) as { sync_state: string };
    assert.equal(accRow401.sync_state, 'error');
    assert.match(getDriveDebugState().lastSyncErrors[acc401.accountId]?.message ?? '', /401|Invalid Credentials/);

    const accGrant = registerAccount('acc-grant', 'grant@example.com', {
      expiredAccessToken: true,
    });
    const fileGrant = fakeDrive.seedFile(accGrant.email, {
      name: 'revoked.txt',
      parents: [accGrant.rootFolderId],
      content: 'y',
    });
    fakeDrive.revokeAccountTokens(accGrant.email);

    enqueueDriveOutbox([
      {
        accountId: accGrant.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: fileGrant.id,
        payload: {
          fileId: 'f-grant',
          driveFileId: fileGrant.id,
          newName: 'revoked-2.txt',
          newVirtualPath: '/revoked-2.txt',
        },
      },
    ]);

    const resGrant = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(resGrant.drained, true);
    assert.equal(resGrant.dead, 2);

    const accRowGrant = env.sqlite
      .prepare('SELECT sync_state FROM accounts WHERE id = ?')
      .get(accGrant.accountId) as { sync_state: string };
    assert.equal(accRowGrant.sync_state, 'error');
    assert.match(getDriveDebugState().lastSyncErrors[accGrant.accountId]?.message ?? '', /invalid_grant/);

    const accPds = registerAccount('acc-pds-401', 'pds401@example.com');
    const filePds = fakeDrive.seedFile(accPds.email, {
      name: 'stamp.txt',
      parents: [accPds.rootFolderId],
      content: 'z',
    });
    seedLocalFile({
      id: 'f-pds-401',
      accountId: accPds.accountId,
      driveFileId: filePds.id,
      virtualPath: '/stamp.txt',
    });
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at)
         VALUES (?, ?, '/stamp.txt', 'f-pds-401', 0, 0)`
      )
      .run(accPds.accountId, filePds.id);

    fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${filePds.id}`,
      status: 401,
      reason: 'authError',
      message: 'Unauthorized',
    });

    const resPds = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(resPds.drained, true);
    assert.equal(resPds.dead, 3);

    const pdsRow = env.sqlite
      .prepare('SELECT attempts FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?')
      .get(accPds.accountId, filePds.id) as { attempts: number };
    assert.equal(pdsRow.attempts, MAX_OUTBOX_ATTEMPTS);

    const accRowPds = env.sqlite
      .prepare('SELECT sync_state FROM accounts WHERE id = ?')
      .get(accPds.accountId) as { sync_state: string };
    assert.equal(accRowPds.sync_state, 'error');
    assert.ok(getDriveDebugState().lastSyncErrors[accPds.accountId]);
  });

  it('Finding #4: drainOutboxForAccount rejects promptly on backoff re-failure and workerStopped instead of hanging 60s', async () => {
    const acc = registerAccount('acc-f4-hang', 'hang@example.com');
    const remoteFile = fakeDrive.seedFile(acc.email, {
      name: 'flaky.txt',
      parents: [acc.rootFolderId],
      content: 'flaky',
    });

    fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${remoteFile.id}`,
      status: 503,
      reason: 'backendError',
      message: 'Service Unavailable',
    });

    insertOutboxEntries([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: remoteFile.id,
        payload: {
          fileId: 'f-flaky',
          driveFileId: remoteFile.id,
          newName: 'flaky-2.txt',
          newVirtualPath: '/flaky-2.txt',
        },
      },
    ]);

    const t0 = Date.now();
    await assert.rejects(
      () => drainOutboxForAccount(acc.accountId, 15_000),
      /waiting for retry backoff/
    );
    assert.ok(Date.now() - t0 < 5_000, 'drainOutboxForAccount must reject promptly on backoff instead of hanging');

    stopOutboxWorker();
    const t1 = Date.now();
    await assert.rejects(
      () => drainOutboxForAccount(acc.accountId, 15_000),
      /worker is stopped/
    );
    assert.ok(Date.now() - t1 < 500, 'drainOutboxForAccount must reject immediately when workerStopped is true');

    fakeDrive.clearFaults();
    startOutboxWorker();
    const barrierId = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${remoteFile.id}`,
      once: true,
    });

    const drainPromise = drainOutboxForAccount(acc.accountId, 15_000);
    await fakeDrive.waitForBarrierHit(barrierId, 5_000);

    const t2 = Date.now();
    stopOutboxWorker();
    await assert.rejects(() => drainPromise, /worker stopped/);
    assert.ok(Date.now() - t2 < 500, 'stopOutboxWorker must wake active drainOutboxForAccount immediately');

    fakeDrive.releaseBarrier(barrierId);
    const settleDeadline = Date.now() + 2_000;
    while (
      getDriveDebugState().outbox.activeAccountDrains.includes(acc.accountId) &&
      Date.now() < settleDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

  it('Finding #4: drainOutbox accounts for pending_drive_sync (stamping, 404 cleanup, getPendingDriveSyncDriveIds, and scoped minId)', async () => {
    const acc = registerAccount('acc-f4-pds', 'pds@example.com');
    const liveFile = fakeDrive.seedFile(acc.email, {
      name: 'needs-stamp.txt',
      parents: [acc.rootFolderId],
      content: 'data',
    });

    seedLocalFile({
      id: 'f-stamp',
      accountId: acc.accountId,
      driveFileId: liveFile.id,
      virtualPath: '/needs-stamp.txt',
    });
    seedLocalFile({
      id: 'f-missing-pds',
      accountId: acc.accountId,
      driveFileId: 'gone-remote-id',
      virtualPath: '/gone.txt',
    });
    seedLocalFile({
      id: 'f-old-exhausted',
      accountId: acc.accountId,
      driveFileId: 'old-exhausted-id',
      virtualPath: '/old-exhausted.txt',
    });

    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at)
         VALUES (?, 'old-exhausted-id', '/old-exhausted.txt', 'f-old-exhausted', ?, 'prior failure', 0)`
      )
      .run(acc.accountId, MAX_OUTBOX_ATTEMPTS);

    const minId = getMaxOutboxId();

    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at)
         VALUES
           (?, ?, '/needs-stamp.txt', 'f-stamp', 0, 0),
           (?, 'gone-remote-id', '/gone.txt', 'f-missing-pds', 0, 0)`
      )
      .run(acc.accountId, liveFile.id, acc.accountId);

    const pendingSet = getPendingDriveSyncDriveIds(acc.accountId);
    assert.deepEqual(
      Array.from(pendingSet).sort(),
      ['gone-remote-id', liveFile.id, 'old-exhausted-id'].sort()
    );

    const scopedRes = await drainOutbox({ minId, timeoutMs: 5_000 });
    assert.equal(scopedRes.drained, true);
    assert.equal(scopedRes.remaining, 0);
    assert.equal(scopedRes.dead, 0, 'pre-existing exhausted pending_drive_sync should not pollute scoped minId dead count');
    assert.equal(scopedRes.timedOut, false);

    assert.equal(fakeDrive.getFile(liveFile.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(fakeDrive.getFile(liveFile.id)?.appProperties.tsubasa_virtual_id, 'f-stamp');

    assert.deepEqual(Array.from(getPendingDriveSyncDriveIds(acc.accountId)), ['old-exhausted-id']);

    const unscopedRes = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(unscopedRes.drained, true);
    assert.equal(unscopedRes.remaining, 0);
    assert.equal(unscopedRes.dead, 1);
  });
  it('preserves a replacement target indexed while its final metadata check is in flight', async () => {
    const accountId = 'acc-reindexed';
    const account = registerAccount(accountId, 'reindexed@example.com');
    const target = fakeDrive.seedFile(accountId, {
      name: 'target.txt', parents: [account.rootFolderId], content: 'old',
    });
    const barrier = fakeDrive.addBarrier({ method: 'GET', pathPrefix: `/drive/v3/files/${target.id}`, once: true });
    insertOutboxEntries([{
      accountId, poolId: 1, opType: 'file_trash', driveFileId: target.id,
      payload: {
        fileId: target.id, driveFileId: target.id, virtualPath: '/target.txt',
        expectedName: target.name, expectedParents: target.parents, requireUnindexed: true,
      },
    }]);
    startOutboxWorker();
    const cycle = runDrainCycle();
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      seedLocalFile({ id: 'recovered', accountId, driveFileId: target.id, virtualPath: '/recovered.txt' });
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await cycle;
      stopOutboxWorker();
    }
    assert.equal(fakeDrive.getFile(target.id)?.trashed, false);
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
    assert.deepEqual(env.sqlite.prepare('SELECT status FROM drive_outbox WHERE drive_file_id = ?').get(target.id),
      { status: 'failed' });
  });

  it('schedules the actionable folder retry instead of overdue dependent stamps and rows', async () => {
    const acc = registerAccount('acc-actionable', 'actionable@example.com');
    const remote = fakeDrive.seedFile(acc.email, { name: 'old.txt', parents: [acc.rootFolderId], content: 'data' });
    seedLocalFile({ id: 'actionable-file', accountId: acc.accountId, driveFileId: remote.id, virtualPath: '/renamed/new.txt' });
    const [folderId] = insertOutboxEntries([{
      accountId: acc.accountId, poolId: 1, opType: 'folder_rename_account',
      payload: { oldFolderPath: '/original', newFolderPath: '/renamed', newName: 'renamed', files: [{ id: 'actionable-file', driveFileId: remote.id, newVirtualPath: '/renamed/new.txt' }] },
    }, {
      accountId: acc.accountId, poolId: 1, opType: 'file_rename', driveFileId: remote.id,
      payload: { fileId: 'actionable-file', driveFileId: remote.id, newName: 'new.txt', newVirtualPath: '/renamed/new.txt' },
    }]);
    const retryAt = Date.now() + 60_000;
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'failed', next_retry_at = ? WHERE id = ?").run(retryAt, folderId);
    env.sqlite.prepare('INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(acc.accountId, remote.id, '/renamed/new.txt', 'actionable-file', Date.now() - 1000);
    await runDrainCycle();
    const { getOutboxDebugSnapshot } = await import('../../src/server/drive/outbox/worker.js');
    const scheduledAt = getOutboxDebugSnapshot().drainTimerAt;
    assert.ok(scheduledAt !== null && scheduledAt >= retryAt && scheduledAt <= retryAt + 100);
    assert.equal(fakeDrive.getFile(remote.id)?.name, 'old.txt');
    const { deleteOutboxEntry } = await import('../../src/server/drive/outbox/queue.js');
    assert.equal(deleteOutboxEntry(folderId, false).outcome, 'deleted');
    const result = await drainOutbox({ timeoutMs: 5000 });
    assert.equal(result.drained, true);
    assert.equal(fakeDrive.getFile(remote.id)?.name, 'new.txt');
    assert.equal(getPendingDriveSyncDriveIds(acc.accountId).size, 0);
  });

  it('keeps dead rename blockers transitive while draining unrelated files and reports blocked drains', async () => {
    const acc = registerAccount('acc-dead-order', 'dead-order@example.com');
    const remote = fakeDrive.seedFile(acc.email, { name: 'initial.txt', parents: [acc.rootFolderId], content: 'data' });
    const unrelated = fakeDrive.seedFile(acc.email, { name: 'other.txt', parents: [acc.rootFolderId], content: 'other' });
    seedLocalFile({ id: 'dead-file', accountId: acc.accountId, driveFileId: remote.id, virtualPath: '/final.txt' });
    seedLocalFile({ id: 'other-file', accountId: acc.accountId, driveFileId: unrelated.id, virtualPath: '/other-final.txt' });
    const [deadId, dependentId, transitiveId] = insertOutboxEntries([{
      accountId: acc.accountId, opType: 'file_rename', driveFileId: remote.id,
      payload: { fileId: 'dead-file', driveFileId: remote.id, newName: 'older.txt', newVirtualPath: '/blocked/older.txt' },
    }, {
      accountId: acc.accountId, opType: 'file_rename', driveFileId: remote.id,
      payload: { fileId: 'dead-file', driveFileId: remote.id, newName: 'final.txt', newVirtualPath: '/next/final.txt' },
    }, {
      accountId: acc.accountId, opType: 'folder_prune_account',
      payload: { sourceFolderPathsToPrune: ['/next'] },
    }, {
      accountId: acc.accountId, opType: 'file_rename', driveFileId: unrelated.id,
      payload: { fileId: 'other-file', driveFileId: unrelated.id, newName: 'other-final.txt', newVirtualPath: '/other-final.txt' },
    }]);
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'dead', attempts = ? WHERE id = ?").run(MAX_OUTBOX_ATTEMPTS, deadId);
    env.sqlite.prepare('INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(acc.accountId, remote.id, '/final.txt', 'dead-file', Date.now() - 1000);
    const result = await drainOutbox({ timeoutMs: 5000 });
    assert.equal(result.drained, false);
    assert.equal(result.timedOut, false);
    assert.equal(result.remaining, 3);
    assert.equal(result.dead, 1);
    assert.equal(fakeDrive.getFile(remote.id)?.name, 'initial.txt');
    assert.equal(fakeDrive.getFile(remote.id)?.appProperties.tsubasa_managed, undefined);
    assert.equal(fakeDrive.getFile(unrelated.id)?.name, 'other-final.txt');
    const blocked = new Set(getBlockedOutboxTargetsSnapshot().map((entry) => entry.outboxId));
    assert.ok(blocked.has(dependentId));
    assert.ok(blocked.has(transitiveId));
    const { getOutboxDebugSnapshot } = await import('../../src/server/drive/outbox/worker.js');
    assert.equal(getOutboxDebugSnapshot().drainTimerAt, null);
    await assert.rejects(drainOutboxForAccount(acc.accountId, 5000), /dead item/);
    const { retryOutboxEntries } = await import('../../src/server/drive/outbox/queue.js');
    assert.equal(retryOutboxEntries(acc.accountId).retriedCount, 1);
    const retried = await drainOutbox({ timeoutMs: 5000 });
    assert.equal(retried.drained, true);
    assert.equal(fakeDrive.getFile(remote.id)?.name, 'final.txt');
    assert.equal(getPendingDriveSyncDriveIds(acc.accountId).size, 0);
  });

  it('returns scoped dead-blocked work promptly despite unrelated older retry deadlines', async () => {
    const account = registerAccount('acc-scoped-dead', 'scoped-dead@example.com');
    const blocked = fakeDrive.seedFile(account.email, { name: 'blocked.txt', parents: [account.rootFolderId], content: 'blocked' });
    const unrelated = fakeDrive.seedFile(account.email, { name: 'unrelated.txt', parents: [account.rootFolderId], content: 'unrelated' });
    const [deadId, retryId] = insertOutboxEntries([{
      accountId: account.accountId, opType: 'file_rename', driveFileId: blocked.id,
      payload: { fileId: 'scoped-blocked', driveFileId: blocked.id, newName: 'old.txt', newVirtualPath: '/blocked/old.txt' },
    }, {
      accountId: account.accountId, opType: 'file_rename', driveFileId: unrelated.id,
      payload: { fileId: 'scoped-unrelated', driveFileId: unrelated.id, newName: 'later.txt', newVirtualPath: '/unrelated/later.txt' },
    }]);
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'dead' WHERE id = ?").run(deadId);
    const unrelatedRetryAt = Date.now() + 60_000;
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'failed', next_retry_at = ? WHERE id = ?").run(unrelatedRetryAt, retryId);
    const minId = getMaxOutboxId();
    insertOutboxEntries([{
      accountId: account.accountId, opType: 'file_rename', driveFileId: blocked.id,
      payload: { fileId: 'scoped-blocked', driveFileId: blocked.id, newName: 'final.txt', newVirtualPath: '/next/final.txt' },
    }, {
      accountId: account.accountId, opType: 'folder_prune_account', payload: { sourceFolderPathsToPrune: ['/next'] },
    }]);
    const { getNextActionableRetryAt } = await import('../../src/server/drive/outbox/queue.js');
    assert.equal(getNextActionableRetryAt(), unrelatedRetryAt);
    assert.equal(getNextActionableRetryAt(minId), null);
    const result = await drainOutbox({ minId, timeoutMs: 2000 });
    assert.equal(result.drained, false);
    assert.equal(result.timedOut, false);
    assert.equal(result.remaining, 2);
    assert.equal(result.dead, 0);
    assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
  });

  it('includes older retry prerequisites when calculating a scoped drain deadline', async () => {
    const account = registerAccount('acc-scoped-retry', 'scoped-retry@example.com');
    const remote = fakeDrive.seedFile(account.email, { name: 'initial.txt', parents: [account.rootFolderId], content: 'data' });
    const [olderId] = insertOutboxEntries([{
      accountId: account.accountId, opType: 'file_rename', driveFileId: remote.id,
      payload: { fileId: 'scoped-retry', driveFileId: remote.id, newName: 'older.txt', newVirtualPath: '/older.txt' },
    }]);
    const retryAt = Date.now() + 150;
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'failed', next_retry_at = ? WHERE id = ?").run(retryAt, olderId);
    const minId = getMaxOutboxId();
    insertOutboxEntries([{
      accountId: account.accountId, opType: 'file_rename', driveFileId: remote.id,
      payload: { fileId: 'scoped-retry', driveFileId: remote.id, newName: 'final.txt', newVirtualPath: '/final.txt' },
    }]);
    const { getNextActionableRetryAt } = await import('../../src/server/drive/outbox/queue.js');
    assert.equal(getNextActionableRetryAt(minId), retryAt);
    const result = await drainOutbox({ minId, timeoutMs: 5000 });
    assert.equal(result.drained, true);
    assert.equal(result.timedOut, false);
    assert.equal(fakeDrive.getFile(remote.id)?.name, 'final.txt');
  });

  it('coalesces pool_meta_sync, wakes failed retries, reads latest pool state, and stays isolated from file/folder ops', async () => {
    const {
      enqueuePoolMetaSyncForAccount,
      enqueuePoolMetaSyncForPool,
      getPendingOutboxDriveIds,
      getPendingOutboxSuppressedFolderPaths,
    } = await import('../../src/server/drive/outbox/queue.js');

    const acc = registerAccount('acc-pool-meta', 'pool-meta@example.com');
    const poolRoot = fakeDrive.seedFolder(acc.email, {
      name: '_Tsubasa~ Pool 1',
      parents: ['root'],
      appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '1' },
      recordChange: false,
    });
    env.sqlite
      .prepare('UPDATE accounts SET root_folder_id = ? WHERE id = ?')
      .run(poolRoot.id, acc.accountId);
    const blockedFile = fakeDrive.seedFile(acc.email, {
      name: 'stuck.txt',
      parents: [poolRoot.id],
      content: 'stuck',
    });

    const poolUid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    env.sqlite
      .prepare("UPDATE pools SET name = 'First Name', slug = 'first-name', pool_uid = ?, meta_updated_at = 1700000100000 WHERE id = 1")
      .run(poolUid);

    const [deadFileOutboxId] = insertOutboxEntries([
      {
        accountId: acc.accountId,
        poolId: 1,
        opType: 'file_rename',
        driveFileId: blockedFile.id,
        payload: {
          fileId: 'stuck-file',
          driveFileId: blockedFile.id,
          newName: 'stuck-renamed.txt',
          newVirtualPath: '/stuck-renamed.txt',
        },
      },
    ]);
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'dead', attempts = ? WHERE id = ?").run(MAX_OUTBOX_ATTEMPTS, deadFileOutboxId);

    enqueuePoolMetaSyncForPool(1);
    const firstRow = env.sqlite
      .prepare("SELECT id, status, next_retry_at FROM drive_outbox WHERE account_id = ? AND op_type = 'pool_meta_sync'")
      .all(acc.accountId) as Array<{ id: string; status: string; next_retry_at: number }>;
    assert.equal(firstRow.length, 1);

    env.sqlite
      .prepare("UPDATE drive_outbox SET status = 'failed', next_retry_at = ?, last_error = 'transient' WHERE id = ?")
      .run(Date.now() + 60_000, firstRow[0].id);

    env.sqlite
      .prepare("UPDATE pools SET name = 'Latest Name', slug = 'latest-name', meta_updated_at = 1700000200000 WHERE id = 1")
      .run();
    enqueuePoolMetaSyncForAccount(acc.accountId, 1);

    const coalescedRows = env.sqlite
      .prepare("SELECT id, status, next_retry_at, drive_file_id FROM drive_outbox WHERE account_id = ? AND op_type = 'pool_meta_sync'")
      .all(acc.accountId) as Array<{ id: string; status: string; next_retry_at: number; drive_file_id: string | null }>;
    assert.equal(coalescedRows.length, 1);
    assert.equal(coalescedRows[0].id, firstRow[0].id);
    assert.equal(coalescedRows[0].status, 'pending');
    assert.equal(coalescedRows[0].next_retry_at, 0);
    assert.equal(coalescedRows[0].drive_file_id, null);

    assert.equal(getPendingOutboxDriveIds(acc.accountId).has(poolRoot.id), false);
    assert.equal(getPendingOutboxSuppressedFolderPaths(1, acc.accountId).size, 0);

    const drainRes = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drainRes.drained, true);
    assert.equal(drainRes.dead, 1);

    const rootProps = fakeDrive.getFile(poolRoot.id)?.appProperties;
    assert.equal(rootProps?.tsubasa_pool_name, 'Latest Name');
    assert.equal(rootProps?.tsubasa_pool_slug, 'latest-name');
    assert.equal(rootProps?.tsubasa_pool_meta_ts, '1700000200000');
    assert.equal(rootProps?.tsubasa_pool_uid, poolUid);
    assert.equal(fakeDrive.getFile(blockedFile.id)?.name, 'stuck.txt');
  });

});
