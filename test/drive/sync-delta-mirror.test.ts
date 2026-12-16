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

describe('S2-3: Drive sync, delta, cold recovery, and mirror concurrency', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let getPoolRevision: typeof import('../../src/server/db/index.js').getPoolRevision;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let getDriveClient: typeof import('../../src/server/drive/core/client.js').getDriveClient;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let runColdReconciliation: typeof import('../../src/server/drive/sync/cold.js').runColdReconciliation;
  let pendingAppPropertyDriveIds: typeof import('../../src/server/drive/core/localIndex.js').pendingAppPropertyDriveIds;
  let runIncrementalSync: typeof import('../../src/server/drive/sync/delta.js').runIncrementalSync;
  let ensureRemoteFolderHierarchy: typeof import('../../src/server/drive/core/mirror.js').ensureRemoteFolderHierarchy;
  let setCachedRemoteFolder: typeof import('../../src/server/drive/core/mirror.js').setCachedRemoteFolder;
  let getCachedVirtualPathByDriveId: typeof import('../../src/server/drive/core/mirror.js').getCachedVirtualPathByDriveId;
  let evictRemoteFolderByDriveId: typeof import('../../src/server/drive/core/mirror.js').evictRemoteFolderByDriveId;
  let clearRemoteFolderCache: typeof import('../../src/server/drive/core/mirror.js').clearRemoteFolderCache;
  let getRemoteFolderCacheDebugSnapshot: typeof import('../../src/server/drive/core/mirror.js').getRemoteFolderCacheDebugSnapshot;
  let executeStreamingUpload: typeof import('../../src/server/drive/transfers/streaming.js').executeStreamingUpload;
  let drainOutbox: typeof import('../../src/server/drive/outbox/worker.js').drainOutbox;
  let startOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').startOutboxWorker;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;
  let insertOutboxEntries: typeof import('../../src/server/drive/outbox/queue.js').insertOutboxEntries;
  let discrepancyCache: typeof import('../../src/server/drive/discrepancies/cache.js').discrepancyCache;
  let getCachedDiscrepancyReport: typeof import('../../src/server/drive/discrepancies/cache.js').getCachedDiscrepancyReport;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [
      dbMod,
      authMod,
      clientMod,
      debugMod,
      localIndexMod,
      syncMod,
      deltaMod,
      mirrorMod,
      transferMod,
      outboxMod,
      outboxQueueMod,
      cacheMod,
    ] = await Promise.all([
      import('../../src/server/db/index.js'),
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/core/client.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/core/localIndex.js'),
      import('../../src/server/drive/sync/cold.js'),
      import('../../src/server/drive/sync/delta.js'),
      import('../../src/server/drive/core/mirror.js'),
      import('../../src/server/drive/transfers/streaming.js'),
      import('../../src/server/drive/outbox/worker.js'),
      import('../../src/server/drive/outbox/queue.js'),
      import('../../src/server/drive/discrepancies/cache.js'),
    ]);

    getPoolRevision = dbMod.getPoolRevision;
    authPool = authMod.authPool;
    getDriveClient = clientMod.getDriveClient;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    runColdReconciliation = syncMod.runColdReconciliation;
    pendingAppPropertyDriveIds = localIndexMod.pendingAppPropertyDriveIds;
    runIncrementalSync = deltaMod.runIncrementalSync;
    ensureRemoteFolderHierarchy = mirrorMod.ensureRemoteFolderHierarchy;
    setCachedRemoteFolder = mirrorMod.setCachedRemoteFolder;
    getCachedVirtualPathByDriveId = mirrorMod.getCachedVirtualPathByDriveId;
    evictRemoteFolderByDriveId = mirrorMod.evictRemoteFolderByDriveId;
    clearRemoteFolderCache = mirrorMod.clearRemoteFolderCache;
    getRemoteFolderCacheDebugSnapshot = mirrorMod.getRemoteFolderCacheDebugSnapshot;
    executeStreamingUpload = transferMod.executeStreamingUpload;
    drainOutbox = outboxMod.drainOutbox;
    startOutboxWorker = outboxMod.startOutboxWorker;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    insertOutboxEntries = outboxQueueMod.insertOutboxEntries;
    discrepancyCache = cacheMod.discrepancyCache;
    getCachedDiscrepancyReport = cacheMod.getCachedDiscrepancyReport;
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

  function registerPoolAccount(
    accountId: string,
    email: string,
    poolId = 1
  ): { handle: FakeDriveAccountHandle; poolRootId: string } {
    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
    });

    const poolRoot = fakeDrive.seedFolder(handle.email, {
      name: `_Tsubasa~ Pool ${poolId}`,
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: String(poolId),
      },
      recordChange: false,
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
      .run(accountId, handle.email, handle.displayName, poolId, handle.quotaLimitBytes, poolRoot.id);

    return { handle, poolRootId: poolRoot.id };
  }

  function listLocalFiles(accountId?: string): Array<{
    id: string;
    virtual_path: string;
    name: string;
    size_bytes: number;
    drive_file_id: string;
    folder_id: string | null;
    is_trashed: number;
    account_id: string;
  }> {
    if (accountId) {
      return env.sqlite
        .prepare(
          `SELECT id, virtual_path, name, size_bytes, drive_file_id, folder_id, is_trashed, account_id
           FROM files WHERE account_id = ? ORDER BY virtual_path ASC`
        )
        .all(accountId) as Array<{
        id: string;
        virtual_path: string;
        name: string;
        size_bytes: number;
        drive_file_id: string;
        folder_id: string | null;
        is_trashed: number;
        account_id: string;
      }>;
    }
    return env.sqlite
      .prepare(
        `SELECT id, virtual_path, name, size_bytes, drive_file_id, folder_id, is_trashed, account_id
         FROM files ORDER BY virtual_path ASC`
      )
      .all() as Array<{
      id: string;
      virtual_path: string;
      name: string;
      size_bytes: number;
      drive_file_id: string;
      folder_id: string | null;
      is_trashed: number;
      account_id: string;
    }>;
  }

  function listLocalFolderPaths(poolId = 1): string[] {
    const rows = env.sqlite
      .prepare('SELECT virtual_path FROM folders WHERE pool_id = ? ORDER BY virtual_path ASC')
      .all(poolId) as Array<{ virtual_path: string }>;
    return rows.map((r) => r.virtual_path);
  }

  function getAccountSyncState(accountId: string): { sync_state: string; last_sync_token: string | null } {
    return env.sqlite
      .prepare('SELECT sync_state, last_sync_token FROM accounts WHERE id = ?')
      .get(accountId) as { sync_state: string; last_sync_token: string | null };
  }

  function seedCachedDiscrepancyReport(accountId: string): void {
    discrepancyCache.set(accountId, {
      report: {
        accountId,
        poolFolderName: '_Tsubasa~ Pool 1',
        scannedFiles: 0,
        conflicts: [],
        unindexed: [],
        modified: [],
        overCeiling: [],
        missingRemote: [],
      },
      expiresAt: Date.now() + 60_000,
    });
  }

  it('captures startPageToken before cold crawl, replays mid-crawl edits on delta, skips unstamped external files, and commits atomically', async () => {
    const { handle, poolRootId } = registerPoolAccount('acc-cold', 'cold@example.com');

    const docsFolder = fakeDrive.seedFolder(handle.email, {
      name: 'docs',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
      recordChange: false,
    });
    const stampedFile = fakeDrive.seedFile(handle.email, {
      name: 'report.txt',
      parents: [docsFolder.id],
      content: 'v1-content',
      mimeType: 'text/plain',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-report',
      },
      recordChange: false,
    });
    // Unstamped external file must NOT be auto-indexed by cold sync (matches delta sync).
    fakeDrive.seedFile(handle.email, {
      name: 'unreviewed.txt',
      parents: [docsFolder.id],
      content: 'external-drop',
      mimeType: 'text/plain',
      recordChange: false,
    });
    // Accepted-but-not-yet-stamped file tracked in pending_drive_sync must survive cold pruning.
    const acceptedUnstamped = fakeDrive.seedFile(handle.email, {
      name: 'accepted.txt',
      parents: [docsFolder.id],
      content: 'accepted-bytes',
      mimeType: 'text/plain',
      recordChange: false,
    });
    env.sqlite
      .prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES ('1:/docs', 1, '/docs', 'docs', NULL)`
      )
      .run();
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, folder_id, is_trashed)
         VALUES ('vid-accepted', 1, '/docs/accepted.txt', 'accepted.txt', 14, 'text/plain', ?, ?, '1:/docs', 0)`
      )
      .run('acc-cold', acceptedUnstamped.id);
    env.sqlite
      .prepare(
        `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, next_retry_at)
         VALUES (?, ?, '/docs/accepted.txt', 'vid-accepted', 0, ?)`
      )
      .run('acc-cold', acceptedUnstamped.id, Date.now() + 60_000);

    const preCrawlToken = fakeDrive.getState().accounts[0].startPageToken;

    // Pause cold sync on scanOrphanStampedFiles (after getStartPageToken and resolveRemoteFolderTree).
    const barrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      pathRegex: 'tsubasa_managed',
      once: true,
    });

    const coldPromise = runColdReconciliation('acc-cold');
    await fakeDrive.waitForBarrierHit(barrierId);

    // Mutate Drive mid-crawl: add a new stamped file and edit report.txt after startPageToken was captured.
    const midCrawlFile = fakeDrive.seedFile(handle.email, {
      name: 'mid-crawl.txt',
      parents: [docsFolder.id],
      content: 'created-during-crawl',
      mimeType: 'text/plain',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-mid-crawl',
      },
      recordChange: true,
    });
    fakeDrive.mutateFile(handle.email, stampedFile.id, {
      content: 'v2-updated-during-crawl',
      recordChange: true,
    });

    fakeDrive.releaseBarrier(barrierId);
    const coldReport = await coldPromise;

    assert.equal(coldReport.filesIndexed, 1);
    const afterColdState = getAccountSyncState('acc-cold');
    assert.equal(afterColdState.sync_state, 'idle');
    assert.equal(afterColdState.last_sync_token, preCrawlToken);

    const filesAfterCold = listLocalFiles('acc-cold');
    assert.deepEqual(
      filesAfterCold.map((f) => f.virtual_path),
      ['/docs/accepted.txt', '/docs/report.txt']
    );
    assert.ok(!filesAfterCold.some((f) => f.virtual_path === '/docs/unreviewed.txt'));

    // Next delta sync must replay mid-crawl mutations starting from preCrawlToken.
    const deltaReport = await runIncrementalSync('acc-cold');
    assert.ok(deltaReport.filesUpdated >= 2);
    const filesAfterDelta = listLocalFiles('acc-cold');
    assert.deepEqual(
      filesAfterDelta.map((f) => f.virtual_path),
      ['/docs/accepted.txt', '/docs/mid-crawl.txt', '/docs/report.txt']
    );
    const updatedReportRow = filesAfterDelta.find((f) => f.drive_file_id === stampedFile.id);
    assert.equal(updatedReportRow?.size_bytes, Buffer.byteLength('v2-updated-during-crawl'));
    assert.ok(filesAfterDelta.some((f) => f.drive_file_id === midCrawlFile.id));

    // Verify atomic applySync() + accounts.sync_state/last_sync_token commit on failure.
    const tokenBeforeCrash = getAccountSyncState('acc-cold').last_sync_token;
    const rollbackFolder = fakeDrive.seedFolder(handle.email, {
      name: 'rollback', parents: [docsFolder.id], appProperties: { tsubasa_managed: 'true' },
    });
    const rollbackMapping = env.sqlite.prepare(
      'SELECT virtual_path FROM drive_folder_paths WHERE account_id = ? AND drive_folder_id = ?'
    );
    fakeDrive.seedFile(handle.email, {
      name: 'should-rollback.txt',
      parents: [docsFolder.id],
      content: 'rollback-me',
      mimeType: 'text/plain',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-rollback',
      },
    });

    env.sqlite.exec(`
      CREATE TRIGGER fail_account_idle_commit
      BEFORE UPDATE ON accounts
      WHEN NEW.sync_state = 'idle'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_commit_crash');
      END;
    `);
    try {
      await assert.rejects(() => runColdReconciliation('acc-cold'), /simulated_commit_crash/);
    } finally {
      env.sqlite.exec('DROP TRIGGER IF EXISTS fail_account_idle_commit;');
    }

    const stateAfterRollback = getAccountSyncState('acc-cold');
    assert.equal(stateAfterRollback.sync_state, 'error');
    assert.equal(stateAfterRollback.last_sync_token, tokenBeforeCrash);
    assert.equal(rollbackMapping.get('acc-cold', rollbackFolder.id), undefined);
    assert.ok(
      !listLocalFiles('acc-cold').some((f) => f.virtual_path === '/docs/should-rollback.txt'),
      'failed account commit must roll back all file inserts in the same transaction'
    );

    // Also verify delta sync rolls back file mutations atomically if the account update fails.
    env.sqlite
      .prepare("UPDATE accounts SET sync_state = 'idle' WHERE id = 'acc-cold'")
      .run();
    env.sqlite.exec(`
      CREATE TRIGGER fail_delta_idle_commit
      BEFORE UPDATE ON accounts
      WHEN NEW.sync_state = 'idle'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_delta_crash');
      END;
    `);
    try {
      await assert.rejects(() => runIncrementalSync('acc-cold'), /simulated_delta_crash/);
    } finally {
      env.sqlite.exec('DROP TRIGGER IF EXISTS fail_delta_idle_commit;');
    }

    const deltaRollbackState = getAccountSyncState('acc-cold');
    assert.equal(deltaRollbackState.sync_state, 'error');
    assert.equal(deltaRollbackState.last_sync_token, tokenBeforeCrash);
    assert.equal(rollbackMapping.get('acc-cold', rollbackFolder.id), undefined);
    assert.ok(
      !listLocalFiles('acc-cold').some((f) => f.virtual_path === '/docs/should-rollback.txt'),
      'failed delta commit must roll back batch file updates atomically'
    );
  });

  it('falls back to cold sync automatically when changes.list returns HTTP 410', async () => {
    const { handle, poolRootId } = registerPoolAccount('acc-410', 'expired@example.com');

    const baseFolder = fakeDrive.seedFolder(handle.email, {
      name: 'base',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(handle.email, {
      name: 'initial.txt',
      parents: [baseFolder.id],
      content: 'initial',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-init' },
    });

    await runColdReconciliation('acc-410');
    const oldToken = getAccountSyncState('acc-410').last_sync_token;
    assert.ok(oldToken);

    const recoveredFolder = fakeDrive.seedFolder(handle.email, {
      name: 'recovered',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(handle.email, {
      name: 'after-410.txt',
      parents: [recoveredFolder.id],
      content: 'recovered-data',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-after-410' },
    });
    fakeDrive.expireChangeToken(handle.email, Number(oldToken));

    const report = await runIncrementalSync('acc-410');
    assert.equal(report.filesUpdated, 2);
    assert.ok(report.newToken && report.newToken !== oldToken);

    const stateAfter = getAccountSyncState('acc-410');
    assert.equal(stateAfter.sync_state, 'idle');
    assert.equal(stateAfter.last_sync_token, report.newToken);
    assert.deepEqual(
      listLocalFiles('acc-410').map((f) => f.virtual_path),
      ['/base/initial.txt', '/recovered/after-410.txt']
    );

    // Follow-up incremental sync using the refreshed token succeeds without 410.
    const followUp = await runIncrementalSync('acc-410');
    assert.equal(followUp.changesProcessed, 0);
    assert.equal(getAccountSyncState('acc-410').sync_state, 'idle');
  });

  it('rewrites descendants and removes stale folders on external managed-folder rename/move (warm and cold cache)', async () => {
    const acc1 = registerPoolAccount('acc-f1', 'f1@example.com');
    const acc2 = registerPoolAccount('acc-f2', 'f2@example.com');

    // Account 1 folders and files
    const projectsFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'projects',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const nestedFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'nested',
      parents: [projectsFolder.id],
      appProperties: { tsubasa_managed: 'true' },
    });
    const specFile = fakeDrive.seedFile(acc1.handle.email, {
      name: 'spec.txt',
      parents: [nestedFolder.id],
      content: 'spec-body',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-spec' },
    });
    const sharedAcc1 = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'shared',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(acc1.handle.email, {
      name: 'a.txt',
      parents: [sharedAcc1.id],
      content: 'from-acc1',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-a' },
    });
    const emptyFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'empty-old',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });

    // Account 2 also shares /shared so /shared must NOT be deleted when acc1 renames its copy
    const sharedAcc2 = fakeDrive.seedFolder(acc2.handle.email, {
      name: 'shared',
      parents: [acc2.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(acc2.handle.email, {
      name: 'b.txt',
      parents: [sharedAcc2.id],
      content: 'from-acc2',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-b' },
    });

    await runColdReconciliation('acc-f1');
    await runColdReconciliation('acc-f2');

    // Part A: Warm mirror cache rename (Drive emits only folder changes, no child file events).
    fakeDrive.mutateFile(acc1.handle.email, projectsFolder.id, { name: 'archive' });
    fakeDrive.mutateFile(acc1.handle.email, sharedAcc1.id, { name: 'acc1-only' });
    fakeDrive.mutateFile(acc1.handle.email, emptyFolder.id, { name: 'empty-new' });

    seedCachedDiscrepancyReport('acc-f1');
    const revBeforeWarm = getPoolRevision(1);

    await runIncrementalSync('acc-f1');

    assert.equal(getCachedDiscrepancyReport('acc-f1'), null);
    assert.ok(getPoolRevision(1) > revBeforeWarm);

    const acc1FilesWarm = listLocalFiles('acc-f1');
    assert.deepEqual(
      acc1FilesWarm.map((f) => [f.virtual_path, f.folder_id]),
      [
        ['/acc1-only/a.txt', '1:/acc1-only'],
        ['/archive/nested/spec.txt', '1:/archive/nested'],
      ]
    );
    const foldersWarm = listLocalFolderPaths(1);
    assert.ok(foldersWarm.includes('/archive'));
    assert.ok(foldersWarm.includes('/archive/nested'));
    assert.ok(foldersWarm.includes('/acc1-only'));
    assert.ok(foldersWarm.includes('/empty-new'));
    assert.ok(foldersWarm.includes('/shared'), 'multi-account /shared folder must remain while acc2 owns /shared/b.txt');
    assert.ok(!foldersWarm.includes('/projects'));
    assert.ok(!foldersWarm.includes('/projects/nested'));
    assert.ok(!foldersWarm.includes('/empty-old'));

    // Part B: Empty managed-folder rename with zero file updates still removes old folder and
    // invalidates discrepancyCache and poolRevision.
    seedCachedDiscrepancyReport('acc-f1');
    const revBeforeEmptyRename = getPoolRevision(1);
    fakeDrive.mutateFile(acc1.handle.email, emptyFolder.id, { name: 'empty-final' });

    const emptyRenameReport = await runIncrementalSync('acc-f1');
    assert.equal(emptyRenameReport.filesUpdated, 0);
    assert.equal(emptyRenameReport.filesRemoved, 0);
    assert.equal(getCachedDiscrepancyReport('acc-f1'), null);
    assert.ok(getPoolRevision(1) > revBeforeEmptyRename);
    assert.ok(listLocalFolderPaths(1).includes('/empty-final'));
    assert.ok(!listLocalFolderPaths(1).includes('/empty-new'));

    // Part C: Cold mirror cache external move (simulating server restart via clearRemoteFolderCache).
    clearRemoteFolderCache(acc1.poolRootId);
    const vaultFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'vault',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.mutateFile(acc1.handle.email, projectsFolder.id, {
      addParents: [vaultFolder.id],
      removeParents: [acc1.poolRootId],
    });

    await runIncrementalSync('acc-f1');

    const specRowAfterMove = listLocalFiles('acc-f1').find((f) => f.drive_file_id === specFile.id);
    assert.equal(specRowAfterMove?.virtual_path, '/vault/archive/nested/spec.txt');
    assert.equal(specRowAfterMove?.folder_id, '1:/vault/archive/nested');
    const foldersCold = listLocalFolderPaths(1);
    assert.ok(foldersCold.includes('/vault/archive/nested'));
    assert.ok(!foldersCold.includes('/archive'));
    assert.ok(!foldersCold.includes('/archive/nested'));

    // Cold-cache move of a nested child folder must prune only the moved child and preserve
    // its surviving empty managed parent folder (even when moving into a newly created folder).
    const survivingParent = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'surviving-parent',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const movableChild = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'child',
      parents: [survivingParent.id],
      appProperties: { tsubasa_managed: 'true' },
    });
    const childFile = fakeDrive.seedFile(acc1.handle.email, {
      name: 'leaf.txt',
      parents: [movableChild.id],
      content: 'leaf-body',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-leaf' },
    });
    await runIncrementalSync('acc-f1');

    clearRemoteFolderCache(acc1.poolRootId);
    const destRoot = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'dest-root',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.mutateFile(acc1.handle.email, movableChild.id, {
      addParents: [destRoot.id],
      removeParents: [survivingParent.id],
    });
    await runIncrementalSync('acc-f1');

    const movedLeafRow = listLocalFiles('acc-f1').find((f) => f.drive_file_id === childFile.id);
    assert.equal(movedLeafRow?.virtual_path, '/dest-root/child/leaf.txt');
    assert.equal(movedLeafRow?.folder_id, '1:/dest-root/child');
    const foldersAfterNestedMove = listLocalFolderPaths(1);
    assert.ok(
      foldersAfterNestedMove.includes('/surviving-parent'),
      'surviving parent managed folder must not be over-pruned during cold-cache child move'
    );
    assert.ok(!foldersAfterNestedMove.includes('/surviving-parent/child'));
    assert.ok(foldersAfterNestedMove.includes('/dest-root/child'));

    // Part D: External managed-folder trash and move-outside-pool clean up descendants and old folder rows.
    const trashableFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'to-trash',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const trashedChild = fakeDrive.seedFile(acc1.handle.email, {
      name: 'bye.txt',
      parents: [trashableFolder.id],
      content: 'bye',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-bye' },
    });
    const ejectableFolder = fakeDrive.seedFolder(acc1.handle.email, {
      name: 'to-eject',
      parents: [acc1.poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const ejectedChild = fakeDrive.seedFile(acc1.handle.email, {
      name: 'moved-out.txt',
      parents: [ejectableFolder.id],
      content: 'out',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-out' },
    });
    await runIncrementalSync('acc-f1');

    fakeDrive.mutateFile(acc1.handle.email, trashableFolder.id, { trashed: true });
    fakeDrive.mutateFile(acc1.handle.email, ejectableFolder.id, {
      addParents: ['root'],
      removeParents: [acc1.poolRootId],
    });
    await runIncrementalSync('acc-f1');

    const filesAfterCleanup = listLocalFiles('acc-f1');
    assert.equal(
      filesAfterCleanup.find((f) => f.drive_file_id === trashedChild.id)?.is_trashed,
      1,
      'external managed-folder trash must trash descendant files locally'
    );
    assert.equal(
      filesAfterCleanup.find((f) => f.drive_file_id === ejectedChild.id),
      undefined,
      'moving a managed folder outside the pool must remove descendant files locally'
    );
    const foldersFinal = listLocalFolderPaths(1);
    assert.ok(!foldersFinal.includes('/to-trash'));
    assert.ok(!foldersFinal.includes('/to-eject'));
  });

  it('keeps case-distinct subtrees separate through rename, cache eviction, trash and restore', async () => {
    const accountId = 'acc-case';
    const { handle, poolRootId } = registerPoolAccount(accountId, 'case@example.com');
    const appProperties = { tsubasa_managed: 'true' };
    const seed = (name: string) => {
      const folder = fakeDrive.seedFolder(handle.email, { name, parents: [poolRootId], appProperties });
      const child = fakeDrive.seedFolder(handle.email, { name: 'sub', parents: [folder.id], appProperties });
      fakeDrive.seedFile(handle.email, {
        name: 'a.txt', parents: [child.id], content: name, appProperties,
      });
      return folder;
    };
    const docs = seed('Docs');
    seed('docs');
    await runColdReconciliation(accountId);
    fakeDrive.mutateFile(handle.email, docs.id, { name: 'DOCS' });
    await runIncrementalSync(accountId);
    assert.deepEqual(listLocalFolderPaths(), ['/DOCS', '/DOCS/sub', '/docs', '/docs/sub']);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/DOCS/sub/a.txt', '/docs/sub/a.txt']);

    clearRemoteFolderCache(poolRootId);
    fakeDrive.mutateFile(handle.email, docs.id, { trashed: true });
    await runIncrementalSync(accountId);
    assert.deepEqual(listLocalFiles().map((f) => f.is_trashed), [1, 0]);
    assert.deepEqual(listLocalFolderPaths(), ['/docs', '/docs/sub']);

    fakeDrive.mutateFile(handle.email, docs.id, { trashed: false });
    await runIncrementalSync(accountId);
    assert.deepEqual(listLocalFiles().map((f) => f.is_trashed), [0, 0]);
    assert.deepEqual(listLocalFolderPaths(), ['/DOCS', '/DOCS/sub', '/docs', '/docs/sub']);
  });

  it('replays a removed folder after a pending child rename drains and the mirror is cleared', async () => {
    const accountId = 'acc-removed';
    const { handle, poolRootId } = registerPoolAccount(accountId, 'removed@example.com');
    const appProperties = { tsubasa_managed: 'true' };
    const folder = fakeDrive.seedFolder(handle.email, {
      name: 'gone', parents: [poolRootId], appProperties,
    });
    const child = fakeDrive.seedFile(handle.email, {
      name: 'a.txt', parents: [folder.id], content: 'a', appProperties,
    });
    await runColdReconciliation(accountId);
    const token = getAccountSyncState(accountId).last_sync_token;
    const { renameItem } = await import('../../src/server/drive/operations/crud.js');
    stopOutboxWorker();
    await renameItem('file', child.id, 'b.txt');
    fakeDrive.deleteFile(handle.email, folder.id);
    assert.equal((await runIncrementalSync(accountId)).newToken, token);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/gone/b.txt']);
    startOutboxWorker();
    try {
      assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
    } finally {
      stopOutboxWorker();
    }
    clearRemoteFolderCache(poolRootId);
    assert.notEqual((await runIncrementalSync(accountId)).newToken, token);
    assert.deepEqual(listLocalFiles(), []);
    assert.deepEqual(listLocalFolderPaths(), []);
  });

  it('recovers a legacy token once, then removes only old descendants when a path is reused', async () => {
    const accountId = 'acc-legacy';
    const { handle, poolRootId } = registerPoolAccount(accountId, 'legacy@example.com');
    const appProperties = { tsubasa_managed: 'true' };
    const seed = (name: string, recordChange: boolean) => {
      const folder = fakeDrive.seedFolder(handle.email, {
        name: 'docs', parents: [poolRootId], appProperties, recordChange,
      });
      fakeDrive.seedFile(handle.email, {
        name, parents: [folder.id], content: name, appProperties, recordChange,
      });
      return folder;
    };
    const old = seed('old', false);
    await runColdReconciliation(accountId);
    env.sqlite.prepare('DELETE FROM drive_folder_paths WHERE account_id = ?').run(accountId);
    clearRemoteFolderCache(poolRootId);
    fakeDrive.deleteFile(handle.email, old.id);
    const current = seed('current', false);
    await runIncrementalSync(accountId);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/docs/current']);
    clearRemoteFolderCache(poolRootId);
    seed('replacement', true);
    fakeDrive.deleteFile(handle.email, current.id);
    const report = await runIncrementalSync(accountId);
    assert.equal(report.filesRemoved, 1);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/docs/replacement']);
    assert.deepEqual(listLocalFolderPaths(), ['/docs']);
  });

  it('seeds missing folder mappings once while a dead rename holds the previous token', async () => {
    const accountId = 'acc-coverage';
    const { handle, poolRootId } = registerPoolAccount(accountId, 'coverage@example.com');
    const appProperties = { tsubasa_managed: 'true' };
    const folder = fakeDrive.seedFolder(handle.email, {
      name: 'pending', parents: [poolRootId], appProperties,
    });
    const file = fakeDrive.seedFile(handle.email, {
      name: 'a.txt', parents: [folder.id], content: 'a', appProperties,
    });
    await runColdReconciliation(accountId);
    const token = getAccountSyncState(accountId).last_sync_token;
    assert.ok(token);
    env.sqlite.prepare('DELETE FROM drive_folder_paths WHERE drive_folder_id = ?').run(poolRootId);
    const { renameItem } = await import('../../src/server/drive/operations/crud.js');
    stopOutboxWorker();
    await renameItem('file', file.id, 'local.txt');
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'dead' WHERE account_id = ?").run(accountId);
    fakeDrive.mutateFile(handle.email, folder.id, { name: 'remote' });
    const other = fakeDrive.seedFolder(handle.email, {
      name: 'other', parents: [poolRootId], appProperties, recordChange: false,
    });
    fakeDrive.seedFile(handle.email, {
      name: 'b.txt', parents: [other.id], content: 'b', appProperties, recordChange: false,
    });
    assert.equal((await runIncrementalSync(accountId)).newToken, token);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/other/b.txt', '/pending/local.txt']);
    clearRemoteFolderCache(poolRootId);
    fakeDrive.deleteFile(handle.email, other.id);
    const delta = await runIncrementalSync(accountId);
    assert.equal(delta.filesRemoved, 1);
    assert.equal(delta.newToken, token);
    env.sqlite.prepare("UPDATE drive_outbox SET status = 'pending' WHERE account_id = ?").run(accountId);
    startOutboxWorker();
    try {
      assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
    } finally {
      stopOutboxWorker();
    }
    assert.notEqual((await runIncrementalSync(accountId)).newToken, token);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/remote/local.txt']);
    assert.deepEqual(listLocalFolderPaths(), ['/remote']);
  });

  it('keeps files in a same-name sibling when the other Drive folder leaves the pool', async () => {
    const accountId = 'acc-sibling';
    const { handle, poolRootId } = registerPoolAccount(accountId, 'sibling@example.com');
    const appProperties = { tsubasa_managed: 'true' };
    const seed = (name: string) => {
      const folder = fakeDrive.seedFolder(handle.email, {
        name: 'docs', parents: [poolRootId], appProperties,
      });
      fakeDrive.seedFile(handle.email, { name, parents: [folder.id], content: name, appProperties });
      return folder;
    };
    const ejected = seed('old');
    seed('current');
    await runColdReconciliation(accountId);
    clearRemoteFolderCache(poolRootId);
    fakeDrive.mutateFile(handle.email, ejected.id, { addParents: ['root'], removeParents: [poolRootId] });
    await runIncrementalSync(accountId);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/docs/current']);
    assert.deepEqual(listLocalFolderPaths(), ['/docs']);
  });

  for (const scenario of ['cold', 'delta', 'removed', 'drained'] as const) {
    it(`preserves a local rename during orphan PATCH in ${scenario} sync`, async () => {
      const accountId = 'acc-patch';
      const { handle, poolRootId } = registerPoolAccount(accountId, 'patch@example.com');
      const appProperties = { tsubasa_managed: 'true' };
      const target = fakeDrive.seedFile(handle.email, {
        name: 'a.txt', parents: [poolRootId], content: 'a', appProperties,
      });
      await runColdReconciliation(accountId);
      const token = getAccountSyncState(accountId).last_sync_token;
      if (scenario === 'removed') {
        fakeDrive.deleteFile(handle.email, target.id);
      } else {
        fakeDrive.mutateFile(handle.email, target.id, { content: 'external' });
      }
      const orphan = fakeDrive.seedFile(handle.email, {
        name: 'escaped', parents: ['root'], content: 'orphan', appProperties,
      });
      const barrier = fakeDrive.addBarrier({
        method: 'PATCH', pathPrefix: `/drive/v3/files/${orphan.id}`, once: true,
      });
      const { renameItem } = await import('../../src/server/drive/operations/crud.js');
      stopOutboxWorker();
      const sync = scenario === 'cold' ? runColdReconciliation(accountId) : runIncrementalSync(accountId);
      try {
        await fakeDrive.waitForBarrierHit(barrier);
        await renameItem('file', target.id, 'local.txt');
        if (scenario === 'drained') {
          startOutboxWorker();
          assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
        }
      } finally {
        stopOutboxWorker();
        fakeDrive.releaseBarrier(barrier);
        await sync;
      }
      assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/local.txt']);
      assert.equal(getAccountSyncState(accountId).last_sync_token, token);
    });
  }

  it('holds back lastSyncToken when outbox suppresses a driveFileId so concurrent external edits replay after drain', async () => {
    const { handle, poolRootId } = registerPoolAccount('acc-outbox-sync', 'outboxsync@example.com');

    const notesFolder = fakeDrive.seedFolder(handle.email, {
      name: 'notes',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const targetFile = fakeDrive.seedFile(handle.email, {
      name: 'target.txt',
      parents: [notesFolder.id],
      content: 'original',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-target' },
    });
    const siblingFile = fakeDrive.seedFile(handle.email, {
      name: 'sibling.txt',
      parents: [notesFolder.id],
      content: 'sibling-v1',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-sibling' },
    });

    await runColdReconciliation('acc-outbox-sync');
    const tokenBeforeChanges = getAccountSyncState('acc-outbox-sync').last_sync_token;
    assert.ok(tokenBeforeChanges);

    // Enqueue a pending local file_rename outbox op while keeping the worker paused.
    stopOutboxWorker();
    env.sqlite
      .prepare("UPDATE files SET name = 'renamed.txt', virtual_path = '/notes/renamed.txt' WHERE id = 'vid-target'")
      .run();
    insertOutboxEntries([
      {
        accountId: 'acc-outbox-sync',
        poolId: 1,
        opType: 'file_rename',
        driveFileId: targetFile.id,
        payload: {
          fileId: 'vid-target',
          driveFileId: targetFile.id,
          newName: 'renamed.txt',
          newVirtualPath: '/notes/renamed.txt',
        },
      },
    ]);

    // Meanwhile, external Drive user trashes target.txt and edits sibling.txt.
    fakeDrive.mutateFile(handle.email, targetFile.id, { trashed: true });
    fakeDrive.mutateFile(handle.email, siblingFile.id, { content: 'sibling-v2-longer' });

    // Delta sync #1 runs while targetFile is suppressed by pending outbox.
    const suppressedSync = await runIncrementalSync('acc-outbox-sync');
    assert.equal(
      suppressedSync.newToken,
      tokenBeforeChanges,
      'lastSyncToken must stay held back while a change on the page was suppressed by outbox'
    );
    assert.equal(getAccountSyncState('acc-outbox-sync').last_sync_token, tokenBeforeChanges);

    // Unrelated sibling.txt must still sync immediately; targetFile stays unsynced while suppressed.
    const midFiles = listLocalFiles('acc-outbox-sync');
    assert.equal(
      midFiles.find((f) => f.drive_file_id === siblingFile.id)?.size_bytes,
      Buffer.byteLength('sibling-v2-longer')
    );
    assert.equal(midFiles.find((f) => f.drive_file_id === targetFile.id)?.is_trashed, 0);

    // Drain outbox so file_rename executes on Drive and leaves the outbox queue.
    startOutboxWorker();
    const drainResult = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drainResult.drained, true);
    stopOutboxWorker();

    // Delta sync #2 replays from the held-back token, observes the external trash, and advances token.
    const replaySync = await runIncrementalSync('acc-outbox-sync');
    assert.notEqual(replaySync.newToken, tokenBeforeChanges);
    assert.equal(getAccountSyncState('acc-outbox-sync').last_sync_token, replaySync.newToken);

    const finalFiles = listLocalFiles('acc-outbox-sync');
    const targetRow = finalFiles.find((f) => f.drive_file_id === targetFile.id);
    assert.equal(targetRow?.is_trashed, 1, 'external trash on suppressed file must not be dropped');

    // Also verify a concurrent external content edit on a suppressed file replays cleanly.
    const tokenBeforeContentEdit = getAccountSyncState('acc-outbox-sync').last_sync_token;
    stopOutboxWorker();
    env.sqlite
      .prepare("UPDATE files SET name = 'sibling-renamed.txt', virtual_path = '/notes/sibling-renamed.txt' WHERE id = 'vid-sibling'")
      .run();
    insertOutboxEntries([
      {
        accountId: 'acc-outbox-sync',
        poolId: 1,
        opType: 'file_rename',
        driveFileId: siblingFile.id,
        payload: {
          fileId: 'vid-sibling',
          driveFileId: siblingFile.id,
          newName: 'sibling-renamed.txt',
          newVirtualPath: '/notes/sibling-renamed.txt',
        },
      },
    ]);
    const updatedExternalContent = 'sibling-v3-external-content-update';
    fakeDrive.mutateFile(handle.email, siblingFile.id, { content: updatedExternalContent });

    const suppressedEditSync = await runIncrementalSync('acc-outbox-sync');
    assert.equal(suppressedEditSync.newToken, tokenBeforeContentEdit);

    startOutboxWorker();
    assert.equal((await drainOutbox({ timeoutMs: 5_000 })).drained, true);
    stopOutboxWorker();

    const replayedEditSync = await runIncrementalSync('acc-outbox-sync');
    assert.notEqual(replayedEditSync.newToken, tokenBeforeContentEdit);
    const updatedSiblingRow = listLocalFiles('acc-outbox-sync').find(
      (f) => f.drive_file_id === siblingFile.id
    );
    assert.equal(updatedSiblingRow?.virtual_path, '/notes/sibling-renamed.txt');
    assert.equal(updatedSiblingRow?.size_bytes, Buffer.byteLength(updatedExternalContent));
  });

  it('does not wipe appProperties or SQLite row for a concurrent upload into a newly mirrored folder during cold sync', async () => {
    const { handle, poolRootId } = registerPoolAccount('acc-barrier', 'barrier@example.com');

    const existingFolder = fakeDrive.seedFolder(handle.email, {
      name: 'existing',
      parents: [poolRootId],
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.seedFile(handle.email, {
      name: 'old.txt',
      parents: [existingFolder.id],
      content: 'old-bytes',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'vid-old' },
    });
    // True outside-pool orphan stamped file in My Drive root must still have appProperties cleared.
    const trueOrphan = fakeDrive.seedFile(handle.email, {
      name: 'escaped.txt',
      parents: ['root'],
      content: 'escaped-bytes',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-orphan',
      },
    });
    // Also register a pendingAppPropertyDriveIds entry outside validFolderIds to verify guard.
    const pendingStampFile = fakeDrive.seedFile(handle.email, {
      name: 'pending-stamp.txt',
      parents: ['root'],
      content: 'pending-bytes',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-pending-stamp',
      },
    });
    pendingAppPropertyDriveIds.add(pendingStampFile.id);

    const barrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      pathRegex: 'tsubasa_managed',
      once: true,
    });

    const coldPromise = runColdReconciliation('acc-barrier');
    await fakeDrive.waitForBarrierHit(barrierId);

    // While paused right before scanOrphanStampedFiles (after resolveRemoteFolderTree already
    // captured validFolderIds without /fresh-dir), perform a real upload into /fresh-dir/new.txt.
    const uploadBytes = Buffer.from('uploaded-concurrently-during-cold-sync', 'utf8');
    const uploadStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(uploadBytes));
        controller.close();
      },
    });
    const uploaded = await executeStreamingUpload(
      {
        virtualPath: '/fresh-dir/new.txt',
        sizeBytes: uploadBytes.byteLength,
        mimeType: 'text/plain',
        targetAccountId: 'acc-barrier',
        poolId: 1,
      },
      uploadStream
    );

    fakeDrive.releaseBarrier(barrierId);
    await coldPromise;
    pendingAppPropertyDriveIds.delete(pendingStampFile.id);

    // Concurrent upload's Drive appProperties and SQLite row must remain completely intact.
    const remoteUploaded = fakeDrive.getFile(uploaded.driveFileId);
    assert.ok(remoteUploaded);
    assert.equal(remoteUploaded.appProperties.tsubasa_managed, 'true');
    assert.equal(remoteUploaded.appProperties.tsubasa_virtual_id, uploaded.id);

    const localFiles = listLocalFiles('acc-barrier');
    assert.ok(
      localFiles.some((f) => f.drive_file_id === uploaded.driveFileId && f.virtual_path === '/fresh-dir/new.txt'),
      'concurrently uploaded file must not be pruned by cold sync'
    );

    // Pending-stamp file was excluded from orphan clearing; true outside-pool orphan was stripped.
    assert.equal(fakeDrive.getFile(pendingStampFile.id)?.appProperties.tsubasa_managed, 'true');
    assert.equal(fakeDrive.getFile(trueOrphan.id)?.appProperties.tsubasa_managed, undefined);

    clearRemoteFolderCache(poolRootId);
    fakeDrive.deleteFile(handle.email, remoteUploaded.parents[0]);
    await runIncrementalSync('acc-barrier');
    assert.deepEqual(listLocalFolderPaths(), ['/existing']);
    assert.deepEqual(listLocalFiles().map((f) => f.virtual_path), ['/existing/old.txt']);
  });

  it('prevents stale-ID reverse eviction and generation-bump duplicate remote folder creation in mirror.ts', async () => {
    const { handle, poolRootId } = registerPoolAccount('acc-mirror', 'mirror@example.com');
    const drive = getDriveClient('acc-mirror');

    // Part A: Overwriting a cached path removes the old reverse-index entry so evicting oldId is a no-op.
    setCachedRemoteFolder(poolRootId, '/projects', 'old_folder_id');
    setCachedRemoteFolder(poolRootId, '/projects/sub', 'sub_folder_id');
    setCachedRemoteFolder(poolRootId, '/projects', 'new_folder_id');

    assert.equal(getCachedVirtualPathByDriveId(poolRootId, 'old_folder_id'), null);
    assert.equal(getCachedVirtualPathByDriveId(poolRootId, 'new_folder_id'), '/projects');
    const snapBeforeEvict = getRemoteFolderCacheDebugSnapshot();
    assert.equal(snapBeforeEvict.size, snapBeforeEvict.reverseIndexSize);

    evictRemoteFolderByDriveId(poolRootId, 'old_folder_id');
    assert.equal(getCachedVirtualPathByDriveId(poolRootId, 'new_folder_id'), '/projects');
    assert.equal(getCachedVirtualPathByDriveId(poolRootId, 'sub_folder_id'), '/projects/sub');

    // Part B: Generation bump while ensureRemoteFolderHierarchy is in flight must serialize
    // subsequent callers instead of creating duplicate remote folders.
    clearRemoteFolderCache(poolRootId);
    const listBarrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      pathRegex: 'projects',
      once: true,
    });

    const callerA = ensureRemoteFolderHierarchy(drive, poolRootId, '/projects/alpha');
    await fakeDrive.waitForBarrierHit(listBarrierId);

    // Bump cache generation mid-flight, then launch concurrent callers for the same hierarchy.
    clearRemoteFolderCache(poolRootId);
    const callerB = ensureRemoteFolderHierarchy(drive, poolRootId, '/projects/alpha');
    const callerC = ensureRemoteFolderHierarchy(drive, poolRootId, '/projects/alpha');

    fakeDrive.releaseBarrier(listBarrierId);
    const [leafA, leafB, leafC] = await Promise.all([callerA, callerB, callerC]);

    assert.equal(leafA, leafB);
    assert.equal(leafB, leafC);

    const driveFiles = fakeDrive.getState().files.filter((f) => f.ownerEmail === handle.email);
    const projectFolders = driveFiles.filter(
      (f) => f.name === 'projects' && f.parents.includes(poolRootId) && !f.trashed
    );
    assert.equal(projectFolders.length, 1, 'must create exactly one /projects folder on Drive');

    const alphaFolders = driveFiles.filter(
      (f) => f.name === 'alpha' && f.parents.includes(projectFolders[0].id) && !f.trashed
    );
    assert.equal(alphaFolders.length, 1, 'must create exactly one /projects/alpha folder on Drive');
  });
});
