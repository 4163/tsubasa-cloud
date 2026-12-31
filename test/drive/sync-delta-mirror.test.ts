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
  let hydratePool1Startup: typeof import('../../src/server/drive/sync/pool.js').hydratePool1Startup;
  let syncAllAccounts: typeof import('../../src/server/drive/sync/pool.js').syncAllAccounts;
  let hydrateAccount: typeof import('../../src/server/drive/accounts/hydration.js').hydrateAccount;
  let switchAccountPool: typeof import('../../src/server/drive/accounts/hydration.js').switchAccountPool;
  let moveAccountWithFiles: typeof import('../../src/server/drive/sync/accountMove.js').moveAccountWithFiles;
  let AccountPoolLockedError: typeof import('../../src/server/drive/core/errors.js').AccountPoolLockedError;
  let SHARE_POOL_RESERVE_ID: number;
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
      poolSyncMod,
      hydrationMod,
      accountMoveMod,
      errorsMod,
      poolRegistryMod,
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
      import('../../src/server/drive/sync/pool.js'),
      import('../../src/server/drive/accounts/hydration.js'),
      import('../../src/server/drive/sync/accountMove.js'),
      import('../../src/server/drive/core/errors.js'),
      import('../../src/server/drive/core/poolRegistry.js'),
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
    hydratePool1Startup = poolSyncMod.hydratePool1Startup;
    syncAllAccounts = poolSyncMod.syncAllAccounts;
    hydrateAccount = hydrationMod.hydrateAccount;
    switchAccountPool = hydrationMod.switchAccountPool;
    moveAccountWithFiles = accountMoveMod.moveAccountWithFiles;
    AccountPoolLockedError = errorsMod.AccountPoolLockedError;
    SHARE_POOL_RESERVE_ID = poolRegistryMod.SHARE_POOL_RESERVE_ID;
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

  function writeOauthFiles(
    accountId: string,
    handle: FakeDriveAccountHandle
  ): void {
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
  }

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

    writeOauthFiles(accountId, handle);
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

  it('uses the account and Drive ID index while enforcing pool and account ownership', async () => {
    const { getSelectFileByDriveIdStmt } = await import('../../src/server/drive/core/localIndex.js');
    registerPoolAccount('lookup-owner', 'lookup-owner@example.com');
    env.sqlite.prepare(`
      INSERT INTO files (id, pool_id, virtual_path, name, account_id, drive_file_id)
      VALUES ('lookup-file', 1, '/lookup.txt', 'lookup.txt', 'lookup-owner', 'lookup-drive-id')
    `).run();

    const lookup = getSelectFileByDriveIdStmt();
    assert.deepEqual(lookup.get(1, 'lookup-owner', 'lookup-drive-id'), {
      id: 'lookup-file', virtual_path: '/lookup.txt', account_id: 'lookup-owner', is_trashed: 0,
    });
    assert.equal(lookup.get(2, 'lookup-owner', 'lookup-drive-id'), undefined);
    assert.equal(lookup.get(1, 'other-owner', 'lookup-drive-id'), undefined);
    assert.equal(lookup.get(1, 'lookup-owner', 'other-drive-id'), undefined);

    const plan = env.sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${lookup.source}`)
      .all(1, 'lookup-owner', 'lookup-drive-id').map((row) => row.detail).join('\n');
    assert.match(plan, /files_account_drive_file_idx \(account_id=\? AND drive_file_id=\?\)/);
    assert.doesNotMatch(plan, /files_account_pool_trashed_idx|files_pool_trashed_hash_idx|SCAN files/);
  });

  it('checks active folder contents through both indexed branches without crossing pools or path prefixes', async () => {
    const { getHasActiveFileInFolderSubtreeStmt } = await import('../../src/server/drive/core/localIndex.js');
    const { buildDirectoryPrefixBounds } = await import('../../src/server/db/index.js');
    registerPoolAccount('subtree-owner', 'subtree-owner@example.com');
    registerPoolAccount('retained-owner', 'retained-owner@example.com');
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Other', 'other', '_Tsubasa~ Pool 2')").run();
    env.sqlite.prepare("INSERT INTO folders (id, pool_id, virtual_path, name) VALUES ('1:/direct', 1, '/direct', 'direct')").run();
    const insert = env.sqlite.prepare(`
      INSERT INTO files (id, pool_id, virtual_path, name, account_id, drive_file_id, folder_id, is_trashed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('direct', 1, '/outside-direct/file.txt', 'file.txt', 'subtree-owner', 'drive-direct', '1:/direct', 0);
    insert.run('descendant', 1, '/descendant/deep/file.txt', 'file.txt', 'subtree-owner', 'drive-descendant', null, 0);
    insert.run('adjacent', 1, '/prefix-neighbor/file.txt', 'file.txt', 'subtree-owner', 'drive-adjacent', null, 0);
    insert.run('trashed', 1, '/trashed/file.txt', 'file.txt', 'subtree-owner', 'drive-trashed', null, 1);
    insert.run('other-pool', 2, '/other-pool/file.txt', 'file.txt', 'subtree-owner', 'drive-other-pool', '1:/direct', 0);
    insert.run('retained', 1, '/retained/file.txt', 'file.txt', 'retained-owner', 'drive-retained', null, 0);

    const lookup = getHasActiveFileInFolderSubtreeStmt();
    for (const [folderPath, expected] of [
      ['/direct', true], ['/descendant', true], ['/empty', false], ['/prefix', false],
      ['/trashed', false], ['/other-pool', false], ['/retained', true],
    ] as const) {
      assert.equal(Boolean(lookup.get({
        poolId: 1, folderId: `1:${folderPath}`, ...buildDirectoryPrefixBounds(folderPath),
      })), expected, folderPath);
    }
    assert.equal(lookup.get({
      poolId: 2, folderId: '1:/direct', ...buildDirectoryPrefixBounds('/empty'),
    })?.present, 1);
    assert.equal(lookup.get({
      poolId: 3, folderId: '1:/direct', ...buildDirectoryPrefixBounds('/direct'),
    }), undefined);

    const plan = env.sqlite.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${lookup.source}`)
      .all({ poolId: 1, folderId: '1:/direct', ...buildDirectoryPrefixBounds('/direct') })
      .map((row) => row.detail).join('\n');
    assert.match(plan, /files_folder_idx \(folder_id=\?\)/);
    assert.match(plan, /COVERING INDEX files_pool_trashed_path_idx/);
    assert.doesNotMatch(plan, /files_account_pool_trashed_idx|files_pool_trashed_hash_idx|SCAN files/);
  });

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
    fakeDrive.seedFile(handle.email, {
      name: 'unreviewed.txt',
      parents: [docsFolder.id],
      content: 'external-drop',
      mimeType: 'text/plain',
      recordChange: false,
    });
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

    const barrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      pathRegex: 'tsubasa_managed',
      once: true,
    });

    const coldPromise = runColdReconciliation('acc-cold');
    await fakeDrive.waitForBarrierHit(barrierId);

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

    const followUp = await runIncrementalSync('acc-410');
    assert.equal(followUp.changesProcessed, 0);
    assert.equal(getAccountSyncState('acc-410').sync_state, 'idle');
  });

  it('rewrites descendants and removes stale folders on external managed-folder rename/move (warm and cold cache)', async () => {
    const acc1 = registerPoolAccount('acc-f1', 'f1@example.com');
    const acc2 = registerPoolAccount('acc-f2', 'f2@example.com');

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

    fakeDrive.mutateFile(handle.email, targetFile.id, { trashed: true });
    fakeDrive.mutateFile(handle.email, siblingFile.id, { content: 'sibling-v2-longer' });

    const suppressedSync = await runIncrementalSync('acc-outbox-sync');
    assert.equal(
      suppressedSync.newToken,
      tokenBeforeChanges,
      'lastSyncToken must stay held back while a change on the page was suppressed by outbox'
    );
    assert.equal(getAccountSyncState('acc-outbox-sync').last_sync_token, tokenBeforeChanges);

    const midFiles = listLocalFiles('acc-outbox-sync');
    assert.equal(
      midFiles.find((f) => f.drive_file_id === siblingFile.id)?.size_bytes,
      Buffer.byteLength('sibling-v2-longer')
    );
    assert.equal(midFiles.find((f) => f.drive_file_id === targetFile.id)?.is_trashed, 0);

    startOutboxWorker();
    const drainResult = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drainResult.drained, true);
    stopOutboxWorker();

    const replaySync = await runIncrementalSync('acc-outbox-sync');
    assert.notEqual(replaySync.newToken, tokenBeforeChanges);
    assert.equal(getAccountSyncState('acc-outbox-sync').last_sync_token, replaySync.newToken);

    const finalFiles = listLocalFiles('acc-outbox-sync');
    const targetRow = finalFiles.find((f) => f.drive_file_id === targetFile.id);
    assert.equal(targetRow?.is_trashed, 1, 'external trash on suppressed file must not be dropped');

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

  it('checkpoints a suppressed first page and replays its external edit before the queued rename arrives on page two', async () => {
    const accountId = 'acc-paged';
    const { poolRootId } = registerPoolAccount(accountId, 'paged@example.com');
    const target = fakeDrive.seedFile(accountId, {
      name: 'target.txt', parents: [poolRootId], content: 'original',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'paged-target' },
    });
    const sibling = fakeDrive.seedFile(accountId, {
      name: 'sibling.txt', parents: [poolRootId], content: 'initial',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'paged-sibling' },
    });
    await runColdReconciliation(accountId);
    const initialToken = getAccountSyncState(accountId).last_sync_token;
    assert.ok(initialToken);
    const secondPageToken = String(Number(initialToken) + 1000);
    const edit = 'external content edit';
    const localFile = (id: string) => {
      const row = listLocalFiles(accountId).find((file) => file.drive_file_id === id);
      assert.ok(row);
      return row;
    };

    async function syncWithPageTwoHeld(checkPageOne: () => void) {
      const barrier = fakeDrive.addBarrier({
        account: accountId, method: 'GET', pathPrefix: '/drive/v3/changes',
        queryMatch: { pageToken: secondPageToken }, once: true,
      });
      const sync = runIncrementalSync(accountId);
      try {
        const reachedPageTwo = await Promise.race([
          fakeDrive.waitForBarrierHit(barrier).then(() => true),
          sync.then(() => false),
        ]);
        assert.ok(reachedPageTwo, 'Delta finished before requesting page two');
        checkPageOne();
      } finally {
        fakeDrive.releaseBarrier(barrier);
        await sync;
      }
      return sync;
    }

    const { renameItem } = await import('../../src/server/drive/operations/crud.js');
    stopOutboxWorker();
    try {
      await renameItem('file', 'paged-target', 'renamed.txt');
      fakeDrive.mutateFile(accountId, target.id, { content: edit });
      for (let i = 1; i <= 1000; i++) {
        fakeDrive.mutateFile(accountId, sibling.id, { sizeBytes: i });
      }
      env.sqlite.exec(`
        CREATE TEMP TABLE delta_checkpoints (account_id TEXT, token TEXT);
        CREATE TEMP TRIGGER record_delta_checkpoint AFTER UPDATE OF last_sync_token ON accounts
        BEGIN
          INSERT INTO delta_checkpoints VALUES (NEW.id, NEW.last_sync_token);
        END;
      `);
      const held = await syncWithPageTwoHeld(() => {
        assert.deepEqual(env.sqlite.prepare('SELECT * FROM delta_checkpoints').all(), [
          { account_id: accountId, token: initialToken },
        ]);
        assert.deepEqual(getAccountSyncState(accountId), { sync_state: 'syncing', last_sync_token: initialToken });
        assert.equal(localFile(target.id).size_bytes, Buffer.byteLength('original'));
        assert.equal(localFile(target.id).virtual_path, '/renamed.txt');
        assert.equal(localFile(sibling.id).size_bytes, 999);
      });
      assert.equal(held.changesProcessed, 1001);
      assert.equal(held.newToken, initialToken);
      assert.deepEqual(getAccountSyncState(accountId), { sync_state: 'idle', last_sync_token: initialToken });
      assert.equal(localFile(sibling.id).size_bytes, 1000);

      startOutboxWorker();
      const drain = await drainOutbox({ timeoutMs: 5_000 });
      stopOutboxWorker();
      assert.equal(drain.drained, true);
      assert.equal(drain.dead, 0);
      assert.equal(fakeDrive.getFile(target.id)?.name, 'renamed.txt');
      assert.equal(localFile(target.id).size_bytes, Buffer.byteLength('original'));

      const replay = await syncWithPageTwoHeld(() => {
        assert.equal(getAccountSyncState(accountId).last_sync_token, secondPageToken);
        assert.equal(localFile(target.id).size_bytes, Buffer.byteLength(edit));
      });
      assert.ok(Number(replay.newToken) > Number(secondPageToken));
      assert.deepEqual(getAccountSyncState(accountId), { sync_state: 'idle', last_sync_token: replay.newToken });
      assert.equal(localFile(target.id).virtual_path, '/renamed.txt');
      assert.equal(localFile(target.id).size_bytes, Buffer.byteLength(edit));
    } finally {
      stopOutboxWorker();
      env.sqlite.exec('DROP TRIGGER IF EXISTS temp.record_delta_checkpoint; DROP TABLE IF EXISTS temp.delta_checkpoints');
    }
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
    const trueOrphan = fakeDrive.seedFile(handle.email, {
      name: 'escaped.txt',
      parents: ['root'],
      content: 'escaped-bytes',
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: 'vid-orphan',
      },
    });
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

    const remoteUploaded = fakeDrive.getFile(uploaded.driveFileId);
    assert.ok(remoteUploaded);
    assert.equal(remoteUploaded.appProperties.tsubasa_managed, 'true');
    assert.equal(remoteUploaded.appProperties.tsubasa_virtual_id, uploaded.id);

    const localFiles = listLocalFiles('acc-barrier');
    assert.ok(
      localFiles.some((f) => f.drive_file_id === uploaded.driveFileId && f.virtual_path === '/fresh-dir/new.txt'),
      'concurrently uploaded file must not be pruned by cold sync'
    );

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

    clearRemoteFolderCache(poolRootId);
    const listBarrierId = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      pathRegex: 'projects',
      once: true,
    });

    const callerA = ensureRemoteFolderHierarchy(drive, poolRootId, '/projects/alpha');
    await fakeDrive.waitForBarrierHit(listBarrierId);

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

  it('preserves empty accounts user-set pools on cold start across startup hydration, syncAll, and import/OAuth without retargeting remote folders to Pool 1', async () => {
    const pool2Handle = fakeDrive.addAccount({
      accountId: 'empty-pool2@example.com',
      email: 'empty-pool2@example.com',
      quotaLimitBytes: QUOTA_15GB,
    });
    const pool2Root = fakeDrive.seedFolder(pool2Handle.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '2' },
      recordChange: false,
    });
    const pool2EmptySubfolder = fakeDrive.seedFolder(pool2Handle.email, {
      name: 'drafts',
      parents: [pool2Root.id],
      appProperties: { tsubasa_managed: 'true' },
      recordChange: false,
    });
    writeOauthFiles(pool2Handle.email, pool2Handle);

    const shareHandle = fakeDrive.addAccount({
      accountId: 'empty-share@example.com',
      email: 'empty-share@example.com',
      quotaLimitBytes: QUOTA_15GB,
    });
    const shareRoot = fakeDrive.seedFolder(shareHandle.email, {
      name: '_Tsubasa~ Pool share',
      parents: ['root'],
      appProperties: { tsubasa_root: 'true', tsubasa_pool_id: String(SHARE_POOL_RESERVE_ID) },
      recordChange: false,
    });
    writeOauthFiles(shareHandle.email, shareHandle);

    const freshHandle = fakeDrive.addAccount({
      accountId: 'brand-new@example.com',
      email: 'brand-new@example.com',
      quotaLimitBytes: QUOTA_15GB,
    });
    writeOauthFiles(freshHandle.email, freshHandle);

    const getPoolIds = () =>
      (
        env.sqlite.prepare('SELECT id FROM pools ORDER BY id ASC').all() as Array<{ id: number }>
      ).map((row) => row.id);

    try {
      await hydratePool1Startup();

      const pool2Row = env.sqlite
        .prepare('SELECT pool_id, root_folder_id FROM accounts WHERE id = ?')
        .get(pool2Handle.email) as { pool_id: number; root_folder_id: string } | undefined;
      assert.equal(pool2Row?.pool_id, 2, 'empty Pool 2 account must stay in Pool 2 on startup cold start');
      assert.equal(pool2Row?.root_folder_id, pool2Root.id);
      assert.equal(fakeDrive.getFile(pool2Root.id)?.name, '_Tsubasa~ Pool 2');
      assert.equal(fakeDrive.getFile(pool2Root.id)?.appProperties.tsubasa_pool_id, '2');
      assert.equal(
        fakeDrive.getFile(pool2EmptySubfolder.id)?.trashed,
        false,
        'empty subfolders inside Pool 2 root must not be trashed during cold start'
      );

      const shareRow = env.sqlite
        .prepare('SELECT pool_id, root_folder_id FROM accounts WHERE id = ?')
        .get(shareHandle.email) as { pool_id: number; root_folder_id: string } | undefined;
      assert.equal(
        shareRow?.pool_id,
        SHARE_POOL_RESERVE_ID,
        'empty Share Pool account must stay in Share Pool on startup cold start'
      );
      assert.equal(shareRow?.root_folder_id, shareRoot.id);
      assert.equal(fakeDrive.getFile(shareRoot.id)?.name, '_Tsubasa~ Pool share');

      const freshRow = env.sqlite
        .prepare('SELECT pool_id, root_folder_id FROM accounts WHERE id = ?')
        .get(freshHandle.email) as { pool_id: number; root_folder_id: string } | undefined;
      assert.equal(freshRow?.pool_id, 1, 'brand-new account without remote folder should default to Pool 1');
      assert.ok(freshRow?.root_folder_id);
      assert.equal(fakeDrive.getFile(freshRow.root_folder_id)?.name, '_Tsubasa~ Pool 1');
      assert.deepEqual(getPoolIds(), [1, 2, SHARE_POOL_RESERVE_ID]);

      const pool3Handle = fakeDrive.addAccount({
        accountId: 'empty-pool3@example.com',
        email: 'empty-pool3@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      const pool3Root = fakeDrive.seedFolder(pool3Handle.email, {
        name: '_Tsubasa~ Pool 3',
        parents: ['root'],
        appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '3' },
        recordChange: false,
      });
      writeOauthFiles(pool3Handle.email, pool3Handle);
      authPool.scan();

      await syncAllAccounts(1);

      const pool3Row = env.sqlite
        .prepare('SELECT pool_id, root_folder_id FROM accounts WHERE id = ?')
        .get(pool3Handle.email) as { pool_id: number; root_folder_id: string } | undefined;
      assert.equal(pool3Row?.pool_id, 3, 'syncAllAccounts(1) must not pull empty Pool 3 account into Pool 1');
      assert.equal(pool3Row?.root_folder_id, pool3Root.id);
      assert.equal(fakeDrive.getFile(pool3Root.id)?.name, '_Tsubasa~ Pool 3');

      const importedHandle = fakeDrive.addAccount({
        accountId: 'imported-pool4@example.com',
        email: 'imported-pool4@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      const pool4Root = fakeDrive.seedFolder(importedHandle.email, {
        name: '_Tsubasa~ Pool 4',
        parents: ['root'],
        appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '4' },
        recordChange: false,
      });
      const app = env.createApp({ enableHttpLogger: false });
      const importRes = await app.request('/api/accounts/oauth/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: `${importedHandle.email}.json`,
          content: JSON.stringify({
            installed: {
              client_id: importedHandle.clientId,
              client_secret: importedHandle.clientSecret,
              redirect_uris: ['http://localhost:3001/api/auth/callback'],
              access_token: importedHandle.accessToken,
              refresh_token: importedHandle.refreshToken,
              expiry_date: Date.now() + 3_600_000,
            },
          }),
          poolId: 1,
        }),
      });
      assert.equal(importRes.status, 201);
      const importBody = (await importRes.json()) as {
        authorized: boolean;
        poolId: number;
        accountId: string;
      };
      assert.equal(importBody.authorized, true);
      assert.equal(importBody.accountId, importedHandle.email);
      assert.equal(importBody.poolId, 4, 'importing empty Pool 4 account while viewing Pool 1 must preserve Pool 4');
      assert.equal(fakeDrive.getFile(pool4Root.id)?.name, '_Tsubasa~ Pool 4');
      await runColdReconciliation(importedHandle.email);

      const oauthCallbackHandle = fakeDrive.addAccount({
        accountId: 'callback-share@example.com',
        email: 'callback-share@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      const callbackShareRoot = fakeDrive.seedFolder(oauthCallbackHandle.email, {
        name: '_Tsubasa~ Pool share',
        parents: ['root'],
        appProperties: { tsubasa_root: 'true', tsubasa_pool_id: String(SHARE_POOL_RESERVE_ID) },
        recordChange: false,
      });
      writeOauthFiles(oauthCallbackHandle.email, oauthCallbackHandle);
      authPool.scan();
      authPool.setPreferredPool(oauthCallbackHandle.email, 1);

      const callbackHydrated = await hydrateAccount(oauthCallbackHandle.email);
      assert.equal(
        callbackHydrated.poolId,
        SHARE_POOL_RESERVE_ID,
        'OAuth callback hydration must preserve existing remote Share Pool folder over import-time Pool 1 default'
      );
      assert.equal(fakeDrive.getFile(callbackShareRoot.id)?.name, '_Tsubasa~ Pool share');
      assert.deepEqual(getPoolIds(), [1, 2, 3, 4, SHARE_POOL_RESERVE_ID]);

      const newPool2Handle = fakeDrive.addAccount({
        accountId: 'new-in-pool2@example.com',
        email: 'new-in-pool2@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      writeOauthFiles(newPool2Handle.email, newPool2Handle);
      authPool.scan();

      const newPool2Hydrated = await hydrateAccount(newPool2Handle.email, 2);
      assert.equal(newPool2Hydrated.poolId, 2, 'brand-new account without remote folder should honor requested pool');
      assert.equal(fakeDrive.getFile(newPool2Hydrated.rootFolderId)?.name, '_Tsubasa~ Pool 2');

      const switched = await switchAccountPool(freshHandle.email, SHARE_POOL_RESERVE_ID);
      assert.equal(switched.poolId, SHARE_POOL_RESERVE_ID);
      assert.ok(switched.rootFolderId);
      assert.equal(fakeDrive.getFile(switched.rootFolderId)?.name, '_Tsubasa~ Pool share');

      fs.unlinkSync(path.join(env.homeDir, '.oauths', `${newPool2Handle.email}.tokens.json`));
      authPool.scan();
      const offlineSwitch = await switchAccountPool(newPool2Handle.email, 3);
      assert.equal(offlineSwitch.poolId, 3);
      assert.equal(fakeDrive.getFile(newPool2Hydrated.rootFolderId)?.name, '_Tsubasa~ Pool 2');

      writeOauthFiles(newPool2Handle.email, newPool2Handle);
      authPool.scan();
      const rehydrated = await hydrateAccount(newPool2Handle.email);
      assert.equal(
        rehydrated.poolId,
        3,
        're-hydrating an existing DB account switched while unauthorized should align Drive to its DB pool'
      );
      assert.equal(fakeDrive.getFile(rehydrated.rootFolderId)?.name, '_Tsubasa~ Pool 3');
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('recovers custom Pool 1 and Pool N names/slugs from root appProperties on cold start, deduplicates colliding slugs, and leaves legacy pools quiet', async () => {
    const pool1Uid = '11111111-1111-4111-8111-111111111111';
    const pool2Uid = '22222222-2222-4222-8222-222222222222';
    const pool3Uid = '33333333-3333-4333-8333-333333333333';

    const p1 = fakeDrive.addAccount({ accountId: 'cold-p1@example.com', email: 'cold-p1@example.com', quotaLimitBytes: QUOTA_15GB });
    const p1Root = fakeDrive.seedFolder(p1.email, {
      name: '_Tsubasa~ Pool 1',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '1',
        tsubasa_pool_name: 'Primary Vault',
        tsubasa_pool_slug: 'vault',
        tsubasa_pool_meta_ts: '1700000001000',
        tsubasa_pool_uid: pool1Uid,
      },
      recordChange: false,
    });
    writeOauthFiles(p1.email, p1);

    const p2 = fakeDrive.addAccount({ accountId: 'cold-p2@example.com', email: 'cold-p2@example.com', quotaLimitBytes: QUOTA_15GB });
    fakeDrive.seedFolder(p2.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '2',
        tsubasa_pool_name: 'Media Archive',
        tsubasa_pool_slug: 'media-archive',
        tsubasa_pool_meta_ts: '1700000002000',
        tsubasa_pool_uid: pool2Uid,
      },
      recordChange: false,
    });
    writeOauthFiles(p2.email, p2);

    const p3 = fakeDrive.addAccount({ accountId: 'cold-p3@example.com', email: 'cold-p3@example.com', quotaLimitBytes: QUOTA_15GB });
    fakeDrive.seedFolder(p3.email, {
      name: '_Tsubasa~ Pool 3',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '3',
        tsubasa_pool_name: 'Second Vault',
        tsubasa_pool_slug: 'vault',
        tsubasa_pool_meta_ts: '1700000003000',
        tsubasa_pool_uid: pool3Uid,
      },
      recordChange: false,
    });
    writeOauthFiles(p3.email, p3);

    const p4 = fakeDrive.addAccount({ accountId: 'cold-p4@example.com', email: 'cold-p4@example.com', quotaLimitBytes: QUOTA_15GB });
    const p4Root = fakeDrive.seedFolder(p4.email, {
      name: '_Tsubasa~ Pool 4',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '4',
      },
      recordChange: false,
    });
    writeOauthFiles(p4.email, p4);

    try {
      authPool.scan();
      await hydrateAccount(p1.email);
      await hydrateAccount(p2.email);
      await hydrateAccount(p3.email);
      await hydrateAccount(p4.email);

      const pools = env.sqlite
        .prepare('SELECT id, name, slug, drive_folder_name as driveFolderName, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools ORDER BY id ASC')
        .all() as Array<{
        id: number;
        name: string;
        slug: string;
        driveFolderName: string;
        poolUid: string | null;
        metaUpdatedAt: number;
      }>;

      assert.deepEqual(pools, [
        { id: 1, name: 'Primary Vault', slug: 'vault', driveFolderName: '_Tsubasa~ Pool 1', poolUid: pool1Uid, metaUpdatedAt: 1700000001000 },
        { id: 2, name: 'Media Archive', slug: 'media-archive', driveFolderName: '_Tsubasa~ Pool 2', poolUid: pool2Uid, metaUpdatedAt: 1700000002000 },
        { id: 3, name: 'Second Vault', slug: 'vault-2', driveFolderName: '_Tsubasa~ Pool 3', poolUid: pool3Uid, metaUpdatedAt: 1700000003000 },
        { id: 4, name: 'Pool 4', slug: 'pool-4', driveFolderName: '_Tsubasa~ Pool 4', poolUid: null, metaUpdatedAt: 0 },
      ]);
      assert.equal(fakeDrive.getFile(p1Root.id)?.name, '_Tsubasa~ Pool 1');
      assert.equal(fakeDrive.getFile(p4Root.id)?.name, '_Tsubasa~ Pool 4');
      assert.equal(fakeDrive.getRequests({ method: 'PATCH' }).length, 0);
      const pendingOutbox = env.sqlite.prepare("SELECT COUNT(*) as cnt FROM drive_outbox WHERE op_type = 'pool_meta_sync'").get() as { cnt: number };
      assert.equal(pendingOutbox.cnt, 0);
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('converges staggered same-UID accounts via LWW with backfill, and preserves local pool metadata on Case B UID mismatch', async () => {
    const sharedUid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const foreignUid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const older = fakeDrive.addAccount({ accountId: 'stagger-old@example.com', email: 'stagger-old@example.com', quotaLimitBytes: QUOTA_15GB });
    const olderRoot = fakeDrive.seedFolder(older.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '2',
        tsubasa_pool_name: 'Old Archive',
        tsubasa_pool_slug: 'old-archive',
        tsubasa_pool_meta_ts: '1700000010000',
        tsubasa_pool_uid: sharedUid,
      },
      recordChange: false,
    });
    writeOauthFiles(older.email, older);

    const newer = fakeDrive.addAccount({ accountId: 'stagger-new@example.com', email: 'stagger-new@example.com', quotaLimitBytes: QUOTA_15GB });
    const newerRoot = fakeDrive.seedFolder(newer.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '2',
        tsubasa_pool_name: 'Videos',
        tsubasa_pool_slug: 'videos',
        tsubasa_pool_meta_ts: '1700000020000',
        tsubasa_pool_uid: sharedUid,
      },
      recordChange: false,
    });
    writeOauthFiles(newer.email, newer);

    const foreign = fakeDrive.addAccount({ accountId: 'foreign-p2@example.com', email: 'foreign-p2@example.com', quotaLimitBytes: QUOTA_15GB });
    const foreignRoot = fakeDrive.seedFolder(foreign.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '2',
        tsubasa_pool_name: 'Vacation',
        tsubasa_pool_slug: 'vacation',
        tsubasa_pool_meta_ts: '1700000099000',
        tsubasa_pool_uid: foreignUid,
      },
      recordChange: false,
    });
    writeOauthFiles(foreign.email, foreign);

    const missingUid = fakeDrive.addAccount({ accountId: 'missing-uid-p2@example.com', email: 'missing-uid-p2@example.com', quotaLimitBytes: QUOTA_15GB });
    const missingUidRoot = fakeDrive.seedFolder(missingUid.email, {
      name: '_Tsubasa~ Pool 2',
      parents: ['root'],
      appProperties: {
        tsubasa_root: 'true',
        tsubasa_pool_id: '2',
        tsubasa_pool_name: 'Unstamped Remote',
        tsubasa_pool_slug: 'unstamped',
        tsubasa_pool_meta_ts: '1700000099500',
      },
      recordChange: false,
    });
    writeOauthFiles(missingUid.email, missingUid);

    try {
      authPool.scan();
      await hydrateAccount(older.email);
      let pool2 = env.sqlite
        .prepare('SELECT name, slug, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = 2')
        .get() as { name: string; slug: string; poolUid: string | null; metaUpdatedAt: number };
      assert.deepEqual(pool2, { name: 'Old Archive', slug: 'old-archive', poolUid: sharedUid, metaUpdatedAt: 1700000010000 });

      const revBefore = getPoolRevision(2);
      await hydrateAccount(newer.email);
      assert.ok(getPoolRevision(2) > revBefore, 'adopting newer same-UID metadata must bump pool revision');

      pool2 = env.sqlite
        .prepare('SELECT name, slug, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = 2')
        .get() as { name: string; slug: string; poolUid: string | null; metaUpdatedAt: number };
      assert.deepEqual(pool2, { name: 'Videos', slug: 'videos', poolUid: sharedUid, metaUpdatedAt: 1700000020000 });

      const drain1 = await drainOutbox({ timeoutMs: 5_000 });
      assert.equal(drain1.drained, true);
      assert.equal(fakeDrive.getFile(olderRoot.id)?.appProperties.tsubasa_pool_name, 'Videos');
      assert.equal(fakeDrive.getFile(olderRoot.id)?.appProperties.tsubasa_pool_slug, 'videos');
      assert.equal(fakeDrive.getFile(olderRoot.id)?.appProperties.tsubasa_pool_meta_ts, '1700000020000');
      assert.equal(fakeDrive.getFile(olderRoot.id)?.appProperties.tsubasa_pool_uid, sharedUid);
      assert.equal(
        fakeDrive.getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${newerRoot.id}` }).length,
        0,
        'adopting metadata from newer account must not write back onto newer account itself'
      );

      await hydrateAccount(foreign.email);
      await hydrateAccount(missingUid.email);

      pool2 = env.sqlite
        .prepare('SELECT name, slug, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = 2')
        .get() as { name: string; slug: string; poolUid: string | null; metaUpdatedAt: number };
      assert.deepEqual(pool2, { name: 'Videos', slug: 'videos', poolUid: sharedUid, metaUpdatedAt: 1700000020000 });

      const drain2 = await drainOutbox({ timeoutMs: 5_000 });
      assert.equal(drain2.drained, true);
      for (const rootId of [foreignRoot.id, missingUidRoot.id]) {
        const props = fakeDrive.getFile(rootId)?.appProperties;
        assert.equal(props?.tsubasa_pool_name, 'Videos');
        assert.equal(props?.tsubasa_pool_slug, 'videos');
        assert.equal(props?.tsubasa_pool_meta_ts, '1700000020000');
        assert.equal(props?.tsubasa_pool_uid, sharedUid);
      }
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('stamps metadata on switchAccountPool, clears metadata on Share Pool switch, and reconciles delta root changes without evicting folder cache', async () => {
    const app = env.createApp({ enableHttpLogger: false });

    const createRes = await app.request('/api/pools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Design Assets', slug: 'design-assets' }),
    });
    assert.equal(createRes.status, 201);
    const createdPool = (await createRes.json()) as { id: number };

    const accA = fakeDrive.addAccount({ accountId: 'switch-a@example.com', email: 'switch-a@example.com', quotaLimitBytes: QUOTA_15GB });
    writeOauthFiles(accA.email, accA);
    const accB = fakeDrive.addAccount({ accountId: 'switch-b@example.com', email: 'switch-b@example.com', quotaLimitBytes: QUOTA_15GB });
    writeOauthFiles(accB.email, accB);

    try {
      authPool.scan();
      const hydA = await hydrateAccount(accA.email, 1);
      const hydB = await hydrateAccount(accB.email, createdPool.id);

      const createdMeta = env.sqlite
        .prepare('SELECT pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(createdPool.id) as { poolUid: string; metaUpdatedAt: number };
      assert.ok(createdMeta.poolUid);
      assert.ok(createdMeta.metaUpdatedAt > 0);

      assert.equal(fakeDrive.getFile(hydB.rootFolderId)?.appProperties.tsubasa_pool_name, 'Design Assets');
      assert.equal(fakeDrive.getFile(hydB.rootFolderId)?.appProperties.tsubasa_pool_slug, 'design-assets');
      assert.equal(fakeDrive.getFile(hydB.rootFolderId)?.appProperties.tsubasa_pool_uid, createdMeta.poolUid);

      const switched = await switchAccountPool(accA.email, createdPool.id);
      assert.equal(switched.poolId, createdPool.id);
      assert.equal(fakeDrive.getFile(hydA.rootFolderId)?.name, `_Tsubasa~ Pool ${createdPool.id}`);
      assert.equal(fakeDrive.getFile(hydA.rootFolderId)?.appProperties.tsubasa_pool_name, 'Design Assets');
      assert.equal(fakeDrive.getFile(hydA.rootFolderId)?.appProperties.tsubasa_pool_slug, 'design-assets');
      assert.equal(fakeDrive.getFile(hydA.rootFolderId)?.appProperties.tsubasa_pool_uid, createdMeta.poolUid);

      await runColdReconciliation(accA.email);
      const remoteSubfolder = fakeDrive.seedFolder(accA.email, {
        name: 'icons',
        parents: [hydA.rootFolderId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      setCachedRemoteFolder(hydA.rootFolderId, '/icons', remoteSubfolder.id);
      assert.equal(getCachedVirtualPathByDriveId(hydA.rootFolderId, remoteSubfolder.id), '/icons');

      const nextTs = createdMeta.metaUpdatedAt + 5_000;
      fakeDrive.mutateFile(accA.email, hydA.rootFolderId, {
        appProperties: {
          tsubasa_pool_name: 'Brand Assets',
          tsubasa_pool_slug: 'brand-assets',
          tsubasa_pool_meta_ts: String(nextTs),
          tsubasa_pool_uid: createdMeta.poolUid,
        },
      });
      fakeDrive.clearRequests();

      await runIncrementalSync(accA.email);

      assert.equal(
        getCachedVirtualPathByDriveId(hydA.rootFolderId, remoteSubfolder.id),
        '/icons',
        'delta root folder metadata change must not evict cached pool folders'
      );
      const updatedPool = env.sqlite
        .prepare('SELECT name, slug, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(createdPool.id) as { name: string; slug: string; metaUpdatedAt: number };
      assert.deepEqual(updatedPool, { name: 'Brand Assets', slug: 'brand-assets', metaUpdatedAt: nextTs });

      const drainRes = await drainOutbox({ timeoutMs: 5_000 });
      assert.equal(drainRes.drained, true);
      assert.equal(
        fakeDrive.getRequests({ method: 'PATCH', pathPrefix: `/drive/v3/files/${hydA.rootFolderId}` }).length,
        0,
        'delta adoption must not write back onto the source account'
      );
      assert.equal(fakeDrive.getFile(hydB.rootFolderId)?.appProperties.tsubasa_pool_name, 'Brand Assets');
      assert.equal(fakeDrive.getFile(hydB.rootFolderId)?.appProperties.tsubasa_pool_slug, 'brand-assets');

      await switchAccountPool(accA.email, SHARE_POOL_RESERVE_ID);
      const shareProps = fakeDrive.getFile(hydA.rootFolderId)?.appProperties;
      assert.equal(shareProps?.tsubasa_root, 'true');
      assert.equal(shareProps?.tsubasa_pool_id, String(SHARE_POOL_RESERVE_ID));
      assert.equal(shareProps?.tsubasa_pool_name, undefined);
      assert.equal(shareProps?.tsubasa_pool_slug, undefined);
      assert.equal(shareProps?.tsubasa_pool_meta_ts, undefined);
      assert.equal(shareProps?.tsubasa_pool_uid, undefined);
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('moveAccountWithFiles prunes top-level and nested source-pool folders while preserving shared ancestors, trashed-file parents, and local-only empty folders', async () => {
    env.sqlite
      .prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')")
      .run();

    const acc1 = registerPoolAccount('move-prune-1@example.com', 'move-prune-1@example.com', 1);
    const acc2 = registerPoolAccount('move-prune-2@example.com', 'move-prune-2@example.com', 1);

    const seedManagedPath = (
      email: string,
      rootId: string,
      folderSegments: string[]
    ): string => {
      let parentId = rootId;
      for (const segment of folderSegments) {
        parentId = fakeDrive.seedFolder(email, {
          name: segment,
          parents: [parentId],
          appProperties: { tsubasa_managed: 'true' },
          recordChange: false,
        }).id;
      }
      return parentId;
    };

    const seedRemoteManagedFile = (
      email: string,
      rootId: string,
      folderSegments: string[],
      name: string,
      virtualId: string,
      trashed = false
    ) => {
      const parentId = seedManagedPath(email, rootId, folderSegments);
      return fakeDrive.seedFile(email, {
        name,
        content: `content-${virtualId}`,
        parents: [parentId],
        trashed,
        appProperties: {
          tsubasa_managed: 'true',
          tsubasa_virtual_id: virtualId,
        },
        recordChange: false,
      });
    };

    try {
      seedRemoteManagedFile(acc1.handle.email, acc1.poolRootId, ['amq', 'deep', 'sub'], 'clip.bin', 'f-amq');
      seedRemoteManagedFile(acc1.handle.email, acc1.poolRootId, ['solo'], 'only.bin', 'f-solo');
      seedRemoteManagedFile(acc1.handle.email, acc1.poolRootId, ['trash-only'], 'old.bin', 'f-trash-only', true);
      seedRemoteManagedFile(acc1.handle.email, acc1.poolRootId, ['shared', 'nested'], 'a.bin', 'f-shared-a');
      seedRemoteManagedFile(acc1.handle.email, acc1.poolRootId, ['trashed-shared'], 'active.bin', 'f-tr-active');
      seedManagedPath(acc1.handle.email, acc1.poolRootId, ['managed', 'sub']);

      seedRemoteManagedFile(acc2.handle.email, acc2.poolRootId, ['shared'], 'keep.bin', 'f-shared-keep');
      const siblingTrashedParentId = seedManagedPath(acc2.handle.email, acc2.poolRootId, ['trashed-shared']);
      fakeDrive.seedFile(acc2.handle.email, {
        name: 'sibling-trash.bin',
        content: 'sibling-trashed-content',
        parents: [siblingTrashedParentId],
        trashed: true,
        appProperties: {
          tsubasa_managed: 'true',
          tsubasa_virtual_id: 'f-tr-sibling',
        },
        recordChange: false,
      });

      await runColdReconciliation(acc1.handle.email);
      await runColdReconciliation(acc2.handle.email);

      env.sqlite
        .prepare("INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id) VALUES ('1:/local-empty', 1, '/local-empty', 'local-empty', NULL)")
        .run();

      await moveAccountWithFiles(acc1.handle.email, 2);

      assert.deepEqual(listLocalFolderPaths(1), ['/local-empty', '/shared', '/trashed-shared']);
      assert.deepEqual(listLocalFolderPaths(2), [
        '/amq',
        '/amq/deep',
        '/amq/deep/sub',
        '/managed',
        '/managed/sub',
        '/shared',
        '/shared/nested',
        '/solo',
        '/trash-only',
        '/trashed-shared',
      ]);
      assert.equal(fakeDrive.getFile(siblingTrashedParentId)?.trashed, false);

      await runColdReconciliation(acc2.handle.email);
      const siblingTrashedRow = env.sqlite
        .prepare('SELECT pool_id, is_trashed FROM files WHERE id = ?')
        .get('f-tr-sibling') as { pool_id: number; is_trashed: number } | undefined;
      assert.deepEqual(siblingTrashedRow, { pool_id: 1, is_trashed: 1 });

      await moveAccountWithFiles(acc2.handle.email, 2);

      assert.deepEqual(listLocalFolderPaths(1), ['/local-empty']);
      assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM files WHERE pool_id = 1').get() as { cnt: number }).cnt, 0);

      await runColdReconciliation(acc1.handle.email);
      await runIncrementalSync(acc1.handle.email);
      await runColdReconciliation(acc2.handle.email);
      await runIncrementalSync(acc2.handle.email);

      assert.deepEqual(listLocalFolderPaths(1), ['/local-empty']);
      assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS cnt FROM files WHERE pool_id = 2').get() as { cnt: number }).cnt, 7);
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('moveAccountWithFiles targets folder_prune_account only to remaining accounts with mirrored folders and drains pending prunes on sequential moves', async () => {
    env.sqlite
      .prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')")
      .run();

    const acc1 = registerPoolAccount('prune-seq-1@example.com', 'prune-seq-1@example.com', 1);
    const acc2 = registerPoolAccount('prune-seq-2@example.com', 'prune-seq-2@example.com', 1);
    const acc3 = registerPoolAccount('prune-seq-3@example.com', 'prune-seq-3@example.com', 1);

    try {
      const acc1A = fakeDrive.seedFolder(acc1.handle.email, {
        name: 'alpha',
        parents: [acc1.poolRootId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      const acc1B = fakeDrive.seedFolder(acc1.handle.email, {
        name: 'beta',
        parents: [acc1A.id],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      fakeDrive.seedFile(acc1.handle.email, {
        name: 'clip.bin',
        content: 'acc1-clip',
        parents: [acc1B.id],
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-seq-1' },
        recordChange: false,
      });

      const acc2A = fakeDrive.seedFolder(acc2.handle.email, {
        name: 'alpha',
        parents: [acc2.poolRootId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      const acc2B = fakeDrive.seedFolder(acc2.handle.email, {
        name: 'beta',
        parents: [acc2A.id],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      const acc2Keep = fakeDrive.seedFolder(acc2.handle.email, {
        name: 'keep2',
        parents: [acc2.poolRootId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      fakeDrive.seedFile(acc2.handle.email, {
        name: 'stay.bin',
        content: 'acc2-stay',
        parents: [acc2Keep.id],
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-seq-2' },
        recordChange: false,
      });

      const acc3Keep = fakeDrive.seedFolder(acc3.handle.email, {
        name: 'keep3',
        parents: [acc3.poolRootId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });
      fakeDrive.seedFile(acc3.handle.email, {
        name: 'other.bin',
        content: 'acc3-other',
        parents: [acc3Keep.id],
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'f-seq-3' },
        recordChange: false,
      });

      await runColdReconciliation(acc1.handle.email);
      await runColdReconciliation(acc2.handle.email);
      await runColdReconciliation(acc3.handle.email);

      stopOutboxWorker();
      await moveAccountWithFiles(acc1.handle.email, 2);

      const queuedAccounts = (
        env.sqlite
          .prepare("SELECT account_id, op_type FROM drive_outbox WHERE status = 'pending' ORDER BY account_id ASC")
          .all() as Array<{ account_id: string; op_type: string }>
      );
      assert.deepEqual(queuedAccounts, [{ account_id: acc2.handle.email, op_type: 'folder_prune_account' }]);

      startOutboxWorker();
      await moveAccountWithFiles(acc2.handle.email, 2);
      assert.equal(fakeDrive.getFile(acc2B.id)?.trashed, true);
      assert.equal(fakeDrive.getFile(acc2A.id)?.trashed, true);
      assert.equal(
        (env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(acc2.handle.email) as { pool_id: number }).pool_id,
        2
      );

      insertOutboxEntries([
        {
          accountId: acc3.handle.email,
          poolId: 1,
          opType: 'file_rename',
          driveFileId: 'fake-drive-id',
          payload: { fileId: 'f-seq-3', driveFileId: 'fake-drive-id', newName: 'x.bin', newVirtualPath: '/keep3/x.bin' },
        },
      ]);
      await assert.rejects(
        () => moveAccountWithFiles(acc3.handle.email, 2),
        (err: unknown) => err instanceof AccountPoolLockedError
      );
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });

  it('switchAccountPool clears drive_folder_paths via retarget trigger so destination sync does not prune destination folders', async () => {
    env.sqlite
      .prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')")
      .run();

    const acc = registerPoolAccount('empty-switch@example.com', 'empty-switch@example.com', 1);

    try {
      const oldSub = fakeDrive.seedFolder(acc.handle.email, {
        name: 'shared',
        parents: [acc.poolRootId],
        appProperties: { tsubasa_managed: 'true' },
        recordChange: false,
      });

      await runColdReconciliation(acc.handle.email);

      env.sqlite
        .prepare("INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id) VALUES ('2:/shared', 2, '/shared', 'shared', NULL)")
        .run();

      await switchAccountPool(acc.handle.email, 2);

      const remainingPaths = env.sqlite
        .prepare('SELECT drive_folder_id, virtual_path FROM drive_folder_paths WHERE account_id = ?')
        .all(acc.handle.email) as Array<{ drive_folder_id: string; virtual_path: string }>;
      assert.deepEqual(remainingPaths, []);
      assert.equal(fakeDrive.getFile(oldSub.id)?.trashed, true);

      await runIncrementalSync(acc.handle.email);

      assert.ok(
        env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 2 AND virtual_path = '/shared'").get(),
        'destination pool folder must survive delta sync after empty account switch'
      );
    } finally {
      authPool.stopWatching();
      stopOutboxWorker();
    }
  });
});
