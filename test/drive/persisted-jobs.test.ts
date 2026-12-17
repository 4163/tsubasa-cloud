import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const QUOTA_15GB = 15 * GIB;
const DAILY_CAP_750GB = 750 * GIB;

function md5Hex(content: Buffer | string): string {
  return crypto.createHash('md5').update(content).digest('hex');
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 10
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('S2-7: Multi-step persisted jobs, crash recovery, and file ops', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let drainOutbox: typeof import('../../src/server/drive/outbox/worker.js').drainOutbox;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;
  let startOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').startOutboxWorker;
  let startAccountEvacuation: typeof import('../../src/server/drive/jobs/accountEvacuate.js').startAccountEvacuation;
  let resumeAccountEvacuationJob: typeof import('../../src/server/drive/jobs/accountEvacuate.js').resumeAccountEvacuationJob;
  let cancelAccountEvacuationJob: typeof import('../../src/server/drive/jobs/accountEvacuate.js').cancelAccountEvacuationJob;
  let planCrossPoolMove: typeof import('../../src/server/drive/jobs/crossPoolMovePlan.js').planCrossPoolMove;
  let startCrossPoolMove: typeof import('../../src/server/drive/jobs/crossPoolMove.js').startCrossPoolMove;
  let resumeCrossPoolMoveJob: typeof import('../../src/server/drive/jobs/crossPoolMove.js').resumeCrossPoolMoveJob;
  let cancelCrossPoolMoveJob: typeof import('../../src/server/drive/jobs/crossPoolMove.js').cancelCrossPoolMoveJob;
  let startImportDrive: typeof import('../../src/server/drive/jobs/importDrive.js').startImportDrive;
  let resumeImportDriveJob: typeof import('../../src/server/drive/jobs/importDrive.js').resumeImportDriveJob;
  let cancelImportDriveJob: typeof import('../../src/server/drive/jobs/importDrive.js').cancelImportDriveJob;
  let recoverOrphanedTransferJobsOnStartup: typeof import('../../src/server/drive/jobs/recovery.js').recoverOrphanedTransferJobsOnStartup;
  let getSourceTokenCacheKey: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenCacheKey;
  let getSourceTokenPath: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenPath;
  let rebalanceFile: typeof import('../../src/server/drive/jobs/rebalance.js').rebalanceFile;
  let rebalanceFilesBatch: typeof import('../../src/server/drive/jobs/rebalance.js').rebalanceFilesBatch;
  let prepareRebalanceBatch: typeof import('../../src/server/drive/jobs/rebalance.js').prepareRebalanceBatch;
  let executeShare: typeof import('../../src/server/drive/share/execute.js').executeShare;
  let copyDriveFileCrossAccount: typeof import('../../src/server/drive/core/crossAccountCopy.js').copyDriveFileCrossAccount;
  let listPendingTempPermissions: typeof import('../../src/server/drive/core/crossAccountCopy.js').listPendingTempPermissions;
  let initChunkedResumableUpload: typeof import('../../src/server/drive/transfers/resumableUpload.js').initChunkedResumableUpload;
  let uploadResumableChunk: typeof import('../../src/server/drive/transfers/resumableUpload.js').uploadResumableChunk;
  let probeOrResumeUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').probeOrResumeUploadJob;
  let cancelUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').cancelUploadJob;
  let renameItem: typeof import('../../src/server/drive/operations/crud.js').renameItem;
  let moveItems: typeof import('../../src/server/drive/operations/move.js').moveItems;
  let copyItems: typeof import('../../src/server/drive/operations/copy.js').copyItems;
  let runIncrementalSync: typeof import('../../src/server/drive/sync/delta.js').runIncrementalSync;
  let tryLoadCachedSourceDriveNonInteractive: typeof import('../../src/server/drive/core/sourceAuth.js').tryLoadCachedSourceDriveNonInteractive;
  let restoreFile: typeof import('../../src/server/drive/operations/trash.js').restoreFile;
  let ItemConflictError: typeof import('../../src/server/drive/core/errors.js').ItemConflictError;
  let MoveConflictError: typeof import('../../src/server/drive/core/errors.js').MoveConflictError;
  let selectAndReservePlacementForFile: typeof import('../../src/server/storage/index.js').selectAndReservePlacementForFile;
  let InsufficientStorageError: typeof import('../../src/server/storage/index.js').InsufficientStorageError;
  let ensureSharePoolExistsInDb: typeof import('../../src/server/drive/core/poolRegistry.js').ensureSharePoolExistsInDb;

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
      authMod,
      debugMod,
      outboxMod,
      evacMod,
      cpmPlanMod,
      cpmMod,
      importMod,
      recoveryMod,
      sourceAuthMod,
      rebalanceMod,
      shareMod,
      copyCrossMod,
      resumableMod,
      opsMod,
      moveMod,
      copyMod,
      trashMod,
      errorsMod,
      storageMod,
      poolRegMod,
      deltaMod,
    ] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/outbox/worker.js'),
      import('../../src/server/drive/jobs/accountEvacuate.js'),
      import('../../src/server/drive/jobs/crossPoolMovePlan.js'),
      import('../../src/server/drive/jobs/crossPoolMove.js'),
      import('../../src/server/drive/jobs/importDrive.js'),
      import('../../src/server/drive/jobs/recovery.js'),
      import('../../src/server/drive/core/sourceAuth.js'),
      import('../../src/server/drive/jobs/rebalance.js'),
      import('../../src/server/drive/share/execute.js'),
      import('../../src/server/drive/core/crossAccountCopy.js'),
      import('../../src/server/drive/transfers/resumableUpload.js'),
      import('../../src/server/drive/operations/crud.js'),
      import('../../src/server/drive/operations/move.js'),
      import('../../src/server/drive/operations/copy.js'),
      import('../../src/server/drive/operations/trash.js'),
      import('../../src/server/drive/core/errors.js'),
      import('../../src/server/storage/index.js'),
      import('../../src/server/drive/core/poolRegistry.js'),
      import('../../src/server/drive/sync/delta.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    drainOutbox = outboxMod.drainOutbox;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    startOutboxWorker = outboxMod.startOutboxWorker;
    startAccountEvacuation = evacMod.startAccountEvacuation;
    resumeAccountEvacuationJob = evacMod.resumeAccountEvacuationJob;
    cancelAccountEvacuationJob = evacMod.cancelAccountEvacuationJob;
    planCrossPoolMove = cpmPlanMod.planCrossPoolMove;
    startCrossPoolMove = cpmMod.startCrossPoolMove;
    resumeCrossPoolMoveJob = cpmMod.resumeCrossPoolMoveJob;
    cancelCrossPoolMoveJob = cpmMod.cancelCrossPoolMoveJob;
    startImportDrive = importMod.startImportDrive;
    resumeImportDriveJob = importMod.resumeImportDriveJob;
    cancelImportDriveJob = importMod.cancelImportDriveJob;
    recoverOrphanedTransferJobsOnStartup = recoveryMod.recoverOrphanedTransferJobsOnStartup;
    getSourceTokenCacheKey = sourceAuthMod.getSourceTokenCacheKey;
    getSourceTokenPath = sourceAuthMod.getSourceTokenPath;
    tryLoadCachedSourceDriveNonInteractive = sourceAuthMod.tryLoadCachedSourceDriveNonInteractive;
    rebalanceFile = rebalanceMod.rebalanceFile;
    rebalanceFilesBatch = rebalanceMod.rebalanceFilesBatch;
    prepareRebalanceBatch = rebalanceMod.prepareRebalanceBatch;
    executeShare = shareMod.executeShare;
    copyDriveFileCrossAccount = copyCrossMod.copyDriveFileCrossAccount;
    listPendingTempPermissions = copyCrossMod.listPendingTempPermissions;
    initChunkedResumableUpload = resumableMod.initChunkedResumableUpload;
    uploadResumableChunk = resumableMod.uploadResumableChunk;
    probeOrResumeUploadJob = resumableMod.probeOrResumeUploadJob;
    cancelUploadJob = resumableMod.cancelUploadJob;
    renameItem = opsMod.renameItem;
    moveItems = moveMod.moveItems;
    copyItems = copyMod.copyItems;
    runIncrementalSync = deltaMod.runIncrementalSync;
    restoreFile = trashMod.restoreFile;
    ItemConflictError = errorsMod.ItemConflictError;
    MoveConflictError = errorsMod.MoveConflictError;
    selectAndReservePlacementForFile = storageMod.selectAndReservePlacementForFile;
    InsufficientStorageError = storageMod.InsufficientStorageError;
    ensureSharePoolExistsInDb = poolRegMod.ensureSharePoolExistsInDb;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.rmSync(path.join(env.homeDir, 'data', 'source-tokens'), { recursive: true, force: true });
    fs.rmSync(path.join(env.homeDir, 'data', 'pending-temp-permissions.json'), { force: true });
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function createPool(id: number, name: string, slug: string): void {
    env.sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (?, ?, ?, ?, ?, 0)`
      )
      .run(id, name, slug, id, `_Tsubasa~ Pool ${id}`);
  }

  function registerAccount(
    accountId: string,
    email: string,
    options: {
      poolId?: number;
      quotaLimitBytes?: number;
      quotaUsedBytes?: number;
    } = {}
  ): FakeDriveAccountHandle & { tsubasaRootFolderId: string } {
    const poolId = options.poolId ?? 1;
    const quotaLimitBytes = options.quotaLimitBytes ?? QUOTA_15GB;
    const quotaUsedBytes = options.quotaUsedBytes ?? 0;

    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes,
      quotaUsedBytes,
    });

    const poolRow = env.sqlite
      .prepare('SELECT drive_folder_name as driveFolderName FROM pools WHERE id = ?')
      .get(poolId) as { driveFolderName: string } | undefined;
    const rootFolderName = poolRow?.driveFolderName ?? `_Tsubasa~ Pool ${poolId}`;

    const tsubasaRoot = fakeDrive.seedFolder(handle.email, {
      name: rootFolderName,
      parents: [handle.rootFolderId],
      appProperties: { tsubasa_managed: 'true', tsubasa_root: 'true' },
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
         VALUES (?, ?, ?, ?, ?, ?, ?, 'idle')`
      )
      .run(
        accountId,
        handle.email,
        handle.displayName,
        poolId,
        quotaLimitBytes,
        quotaUsedBytes,
        tsubasaRoot.id
      );

    return { ...handle, tsubasaRootFolderId: tsubasaRoot.id };
  }

  function registerExternalSourceAccount(email: string): {
    handle: FakeDriveAccountHandle;
    credPath: string;
  } {
    const handle = fakeDrive.addAccount({
      accountId: `ext-${email}`,
      email,
      quotaLimitBytes: QUOTA_15GB,
    });

    const credPath = path.join(env.homeDir, `source-creds-${email.replace(/[^a-z0-9]/gi, '_')}.json`);
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        installed: {
          client_id: handle.clientId,
          client_secret: handle.clientSecret,
          redirect_uris: ['http://127.0.0.1/callback'],
        },
      }),
      'utf8'
    );

    for (const scopeMode of ['drive', 'drive.readonly'] as const) {
      const tokenPath = getSourceTokenPath(handle.clientId, scopeMode, env.homeDir);
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
      fs.writeFileSync(
        tokenPath,
        JSON.stringify({
          cacheKey: getSourceTokenCacheKey(handle.clientId, scopeMode),
          clientId: handle.clientId,
          scopeMode,
          email: handle.email,
          tokens: {
            access_token: handle.accessToken,
            refresh_token: handle.refreshToken,
            id_token: handle.idToken,
            expiry_date: Date.now() + 3_600_000,
          },
          updatedAtMs: Date.now(),
        }),
        'utf8'
      );
    }

    return { handle, credPath };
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

  function seedManagedFile(opts: {
    id: string;
    account: FakeDriveAccountHandle & { tsubasaRootFolderId: string };
    virtualPath: string;
    content: Buffer | string;
    poolId?: number;
    sizeOverride?: number;
    isTrashed?: boolean;
  }): { driveFileId: string; hash: string; sizeBytes: number } {
    const poolId = opts.poolId ?? 1;
    const buf = Buffer.isBuffer(opts.content) ? opts.content : Buffer.from(opts.content, 'utf8');
    const sizeBytes = opts.sizeOverride ?? buf.length;
    const hash = md5Hex(buf);
    const dir = path.posix.dirname(opts.virtualPath);
    const name = path.posix.basename(opts.virtualPath);

    let parentDriveId = opts.account.tsubasaRootFolderId;
    if (dir !== '/' && dir !== '.') {
      seedLocalFolder(poolId, dir);
      const segments = dir.split('/').filter(Boolean);
      for (const seg of segments) {
        const existing = fakeDrive
          .getState()
          .files.find(
            (f) =>
              f.ownerEmail === opts.account.email &&
              f.name === seg &&
              f.mimeType === 'application/vnd.google-apps.folder' &&
              f.parents.includes(parentDriveId) &&
              !f.trashed
          );
        if (existing) {
          parentDriveId = existing.id;
        } else {
          const created = fakeDrive.seedFolder(opts.account.email, {
            name: seg,
            parents: [parentDriveId],
            appProperties: { tsubasa_managed: 'true' },
          });
          parentDriveId = created.id;
        }
      }
    }

    const remote = fakeDrive.seedFile(opts.account.email, {
      name,
      parents: [parentDriveId],
      content: buf,
      sizeBytes: opts.sizeOverride,
      md5Checksum: hash,
      trashed: opts.isTrashed ?? false,
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: opts.id,
        tsubasa_checksum: hash,
      },
    });

    const folderId = dir === '/' || dir === '.' ? null : `${poolId}:${dir}`;
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, trashed_at)
         VALUES (?, ?, ?, ?, ?, 'application/octet-stream', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        poolId,
        opts.virtualPath,
        name,
        sizeBytes,
        hash,
        opts.account.accountId,
        remote.id,
        folderId,
        opts.isTrashed ? 1 : 0,
        opts.isTrashed ? Math.floor(Date.now() / 1000) : null
      );

    env.sqlite
      .prepare('UPDATE accounts SET quota_used_bytes = quota_used_bytes + ? WHERE id = ?')
      .run(sizeBytes, opts.account.accountId);

    return { driveFileId: remote.id, hash, sizeBytes };
  }

  // =========================================================================
  // 1. accountEvacuate
  // =========================================================================

  it('accountEvacuate: evacuates files, enforces removeAfterEvacuate drain guard, and removes cleanly once drained', async () => {
    const src = registerAccount('evac-src', 'evac-src@example.com');
    const dst = registerAccount('evac-dst', 'evac-dst@example.com');

    const seeded = seedManagedFile({
      id: 'evac-file-1',
      account: src,
      virtualPath: '/docs/report.txt',
      content: 'evacuate me safely',
    });

    // Inject persistent 403 on source DELETE so the durable file_delete outbox entry cannot drain yet.
    stopOutboxWorker();
    const faultId = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${seeded.driveFileId}`,
      account: src.email,
      status: 403,
      reason: 'forbidden',
      message: 'Simulated source delete failure',
    });

    const failedRemoveRes = await startAccountEvacuation(src.accountId, {
      removeAfterEvacuate: true,
      wait: true,
    });

    assert.equal(failedRemoveRes.status, 'failed');
    assert.equal(failedRemoveRes.removed, false);
    assert.match(failedRemoveRes.lastError ?? '', /drive_outbox/i);

    // File moved to dst in SQLite, durable file_delete outbox row exists, and src account was NOT cascaded away.
    const movedRow = env.sqlite
      .prepare('SELECT account_id, drive_file_id FROM files WHERE id = ?')
      .get('evac-file-1') as { account_id: string; drive_file_id: string };
    assert.equal(movedRow.account_id, dst.accountId);
    assert.notEqual(movedRow.drive_file_id, seeded.driveFileId);

    const outboxRow = env.sqlite
      .prepare(
        `SELECT id, op_type, drive_file_id FROM drive_outbox WHERE account_id = ? AND op_type = 'file_delete'`
      )
      .get(src.accountId) as { id: string; op_type: string; drive_file_id: string } | undefined;
    assert.ok(outboxRow, 'Finding #17: durable file_delete outbox row must survive post-commit delete failure');
    assert.equal(outboxRow.drive_file_id, seeded.driveFileId);

    const srcStillExists = env.sqlite
      .prepare('SELECT id FROM accounts WHERE id = ?')
      .get(src.accountId);
    assert.ok(srcStillExists, 'removeAfterEvacuate must refuse to delete account while outbox has pending source delete');
    assert.ok(fakeDrive.getFile(seeded.driveFileId), 'source file still on Drive while delete fault active');

    // Clear fault, start outbox worker, and resume evacuation: outbox drains, source file deletes, account removes.
    fakeDrive.removeFault(faultId);
    startOutboxWorker();
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(fakeDrive.getFile(seeded.driveFileId), undefined, 'orphaned source Drive file deleted after drain');

    const finalRes = await resumeAccountEvacuationJob(failedRemoveRes.jobId!, true);
    assert.equal(finalRes.status, 'completed');
    assert.equal(finalRes.removed, true);
    assert.equal(
      env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(src.accountId),
      undefined
    );
  });

  it('accountEvacuate: Finding #18 pre-commit crash resume reuses existing remote copy without duplicating', async () => {
    const src = registerAccount('evac-pre-src', 'evac-pre-src@example.com');
    const dst = registerAccount('evac-pre-dst', 'evac-pre-dst@example.com', {
      quotaLimitBytes: GIB,
      quotaUsedBytes: 512 * MIB,
    });

    const f1 = seedManagedFile({
      id: 'pre-file-1',
      account: src,
      virtualPath: '/a/one.txt',
      content: 'payload-one',
    });
    const f2 = seedManagedFile({
      id: 'pre-file-2',
      isTrashed: true,
      account: src,
      virtualPath: '/a/two.txt',
      content: 'payload-two',
    });

    // Simulate pre-commit copies already landed on dst Drive before crash.
    const dstSubfolder = fakeDrive.seedFolder(dst.email, {
      name: 'a',
      parents: [dst.tsubasaRootFolderId],
      appProperties: { tsubasa_managed: 'true' },
    });
    const preCopy1 = fakeDrive.seedFile(dst.email, {
      name: 'one.txt',
      parents: [dstSubfolder.id],
      content: 'payload-one',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'pre-file-1' },
    });
    const preCopy2 = fakeDrive.seedFile(dst.email, {
      name: 'two.txt',
      parents: [dstSubfolder.id],
      content: 'payload-two',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'pre-file-2' },
    });

    // Seed an orphaned running evacuation job: item1 persisted dest_drive_file_id, item2 crashed before persisting dest_drive_file_id (attempts=1).
    env.sqlite.prepare(`INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
      VALUES (?, ?, 'upload', ?, ?)`).run(`job-copy:${dst.accountId}:${preCopy1.id}`, dst.accountId, f1.sizeBytes, Date.now());
    const jobId = 'evac-crash-job-1';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'account_evacuate', 'running', 1, ?, 'replace', 'copy', 2, ?, ?)`
      )
      .run(
        jobId,
        src.accountId,
        f1.sizeBytes + f2.sizeBytes,
        JSON.stringify({ sourceAccountId: src.accountId, removeAfterEvacuate: false })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id, dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, attempts)
         VALUES (?, ?, 'running', ?, ?, 'pre-file-1', ?, ?, '/a/one.txt', 'one.txt', ?, ?, 1),
                (?, ?, 'running', ?, ?, 'pre-file-2', ?, NULL, '/a/two.txt', 'two.txt', ?, ?, 1)`
      )
      .run(
        'evac-item-1',
        jobId,
        src.accountId,
        dst.accountId,
        f1.driveFileId,
        preCopy1.id,
        f1.sizeBytes,
        f1.hash,
        'evac-item-2',
        jobId,
        src.accountId,
        dst.accountId,
        f2.driveFileId,
        f2.sizeBytes,
        f2.hash
      );

    await recoverOrphanedTransferJobsOnStartup();
    fakeDrive.clearRequests();

    const resumed = await resumeAccountEvacuationJob(jobId, true);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.filesMoved, 2);

    const copyCalls = fakeDrive
      .getRequests({ method: 'POST' })
      .filter((r) => r.path.endsWith('/copy'));
    assert.equal(copyCalls.length, 0, 'resume must reuse pre-commit copies instead of issuing duplicate files.copy calls');

    const dstFiles = fakeDrive
      .getState()
      .files.filter((f) => f.ownerEmail === dst.email && f.parents.includes(dstSubfolder.id));
    assert.equal(dstFiles.length, 2, 'zero duplicate files on target Drive');
    assert.equal(fakeDrive.getFile(preCopy2.id)?.trashed, true);
    assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ? ORDER BY rowid')
      .all(dst.accountId), [{ byte_count: f1.sizeBytes }, { byte_count: f2.sizeBytes }]);
    assert.deepEqual(env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').get(dst.accountId),
      { quota_used_bytes: 512 * MIB });
    assert.equal(
      (env.sqlite.prepare('SELECT drive_file_id FROM files WHERE id = ?').get('pre-file-1') as { drive_file_id: string }).drive_file_id,
      preCopy1.id
    );
    assert.equal(
      (env.sqlite.prepare('SELECT drive_file_id FROM files WHERE id = ?').get('pre-file-2') as { drive_file_id: string }).drive_file_id,
      preCopy2.id
    );
  });

  it('accountEvacuate: Finding #20 cancelling with an active worker does not revoke temp shares out from under in-flight copy', async () => {
    const src = registerAccount('evac-cancel-src', 'evac-cancel-src@example.com');
    const dst = registerAccount('evac-cancel-dst', 'evac-cancel-dst@example.com');

    // Make file1 larger so ORDER BY size_bytes DESC schedules file1 first.
    const f1 = seedManagedFile({
      id: 'cancel-f1',
      account: src,
      virtualPath: '/work/big.bin',
      content: 'A'.repeat(200),
    });
    seedManagedFile({
      id: 'cancel-f2',
      account: src,
      virtualPath: '/work/small.bin',
      content: 'B'.repeat(50),
    });

    const barrierId = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${f1.driveFileId}/copy`,
      once: true,
    });

    const started = await startAccountEvacuation(src.accountId, { wait: false });
    assert.ok(started.jobId);

    await fakeDrive.waitForBarrierHit(barrierId, 5_000);

    // Temp folder share should now be active on src's Tsubasa root folder.
    const rootBeforeCancel = fakeDrive.getFile(src.tsubasaRootFolderId);
    assert.ok(
      rootBeforeCancel?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      'folder-level temp share must exist before cancel'
    );

    // Cancel while f1 copy is actively paused at the barrier.
    await cancelAccountEvacuationJob(started.jobId);

    // CRITICAL: share must NOT be revoked while the active worker is still in flight!
    const rootDuringCancel = fakeDrive.getFile(src.tsubasaRootFolderId);
    assert.ok(
      rootDuringCancel?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      'Finding #20: cancel must not revoke temp folder share while an active worker is copying'
    );

    fakeDrive.releaseBarrier(barrierId);

    await waitUntil(() => {
      const row = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(started.jobId!) as { status: string } | undefined;
      return row?.status === 'cancelled';
    });

    // After active worker unwinds, share must be revoked both on Drive and in SQLite.
    const rootAfterUnwind = fakeDrive.getFile(src.tsubasaRootFolderId);
    assert.equal(
      rootAfterUnwind?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false,
      'folder share must be revoked once active worker finishes'
    );
    const unrevoked = env.sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
      .get(started.jobId) as { cnt: number };
    assert.equal(unrevoked.cnt, 0);
  });

  it('accountEvacuate: Finding #19 concurrent workers enforce atomic capacity reservation against 512 MB reserve', async () => {
    const src = registerAccount('evac-cap-src', 'evac-cap-src@example.com', {
      quotaLimitBytes: QUOTA_15GB,
    });
    // Target has 1 GiB quota -> usable ceiling is 512 MiB (1 GiB - 512 MiB reserve).
    // Two 300 MiB files together need 600 MiB > 512 MiB usable, so only ONE may fit.
    const dst = registerAccount('evac-cap-dst', 'evac-cap-dst@example.com', {
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 0,
    });

    const f1 = seedManagedFile({
      id: 'cap-f1',
      account: src,
      virtualPath: '/cap/one.bin',
      content: 'chunk-one',
      sizeOverride: 300 * MIB,
    });
    const f2 = seedManagedFile({
      id: 'cap-f2',
      account: src,
      virtualPath: '/cap/two.bin',
      content: 'chunk-two',
      sizeOverride: 300 * MIB,
    });

    // Seed job directly (bypassing planner which would reject upfront) to exercise concurrent worker TOCTOU guard.
    const jobId = 'evac-cap-race-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'account_evacuate', 'paused', 1, ?, 'replace', 'copy', 2, ?, ?)`
      )
      .run(
        jobId,
        src.accountId,
        600 * MIB,
        JSON.stringify({ sourceAccountId: src.accountId, removeAfterEvacuate: false })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id, virtual_path, file_name, size_bytes, expected_hash)
         VALUES ('cap-i1', ?, 'pending', ?, ?, 'cap-f1', ?, '/cap/one.bin', 'one.bin', ?, ?),
                ('cap-i2', ?, 'pending', ?, ?, 'cap-f2', ?, '/cap/two.bin', 'two.bin', ?, ?)`
      )
      .run(jobId, src.accountId, dst.accountId, f1.driveFileId, 300 * MIB, f1.hash, jobId, src.accountId, dst.accountId, f2.driveFileId, 300 * MIB, f2.hash);

    // Override Fake Drive file size metadata to match declared sizeOverride on copy responses.
    const res = await resumeAccountEvacuationJob(jobId, true);
    assert.equal(res.filesMoved, 1, 'exactly 1 file fits within 512 MiB usable headroom');
    assert.equal(res.failedItems, 1, 'second concurrent worker must be blocked by atomic capacity reservation');
    assert.equal(res.status, 'failed');

    const dstAcc = env.sqlite
      .prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?')
      .get(dst.accountId) as { quota_used_bytes: number };
    assert.equal(dstAcc.quota_used_bytes, 300 * MIB, 'target account must never breach 512 MiB reserve');
  });

  // =========================================================================
  // 2. crossPoolMove
  // =========================================================================

  it('crossPoolMove: conflict modes reject/skip/keep_both/overwrite, same-batch duplicate finalDestPath, and empty folder pruning', async () => {
    createPool(2, 'Archive', 'archive');
    const src = registerAccount('cpm-src', 'cpm-src@example.com', { poolId: 1 });
    const dst = registerAccount('cpm-dst', 'cpm-dst@example.com', { poolId: 2 });

    seedManagedFile({
      id: 'cpm-existing',
      account: dst,
      virtualPath: '/dest/dup.txt',
      content: 'existing-dest',
      poolId: 2,
    });
    seedManagedFile({
      id: 'cpm-s1',
      account: src,
      virtualPath: '/batch/a/dup.txt',
      content: 'from-a',
      poolId: 1,
    });
    seedManagedFile({
      id: 'cpm-s2',
      account: src,
      virtualPath: '/batch/b/dup.txt',
      content: 'from-b',
      poolId: 1,
    });
    seedManagedFile({
      id: 'cpm-folder-f',
      account: src,
      virtualPath: '/tree/sub/leaf.txt',
      content: 'leaf-content',
      poolId: 1,
    });
    seedLocalFolder(1, '/tree/empty-sub');

    // 1. reject: throws MoveConflictError on existing dest + same-batch collision (canOverwrite=false for batch dup)
    await assert.rejects(
      () =>
        startCrossPoolMove({
          sourcePoolId: 1,
          destPoolId: 2,
          items: [
            { kind: 'file', id: 'cpm-s1' },
            { kind: 'file', id: 'cpm-s2' },
          ],
          destDir: '/dest',
          conflictMode: 'reject',
          wait: true,
        }),
      (err: unknown) => {
        assert.ok(err instanceof MoveConflictError);
        assert.equal(err.conflicts.length, 2);
        assert.equal(err.conflicts[0].canOverwrite, true);
        return true;
      }
    );

    // 2. skip: skips colliding files
    const skipRes = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'file', id: 'cpm-s1' }],
      destDir: '/dest',
      conflictMode: 'skip',
      wait: true,
    });
    assert.equal(skipRes.status, 'completed');
    assert.equal(skipRes.skippedItems, 1);
    assert.equal(skipRes.completedItems, 0);

    // 3. planCrossPoolMove under overwrite with same-batch duplicate finalDestPath:
    // first overwrites pre-existing dest, second disambiguates to keep_both (no duplicate finalDestPath rows!).
    const overwritePlan = await planCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [
        { kind: 'file', id: 'cpm-s1' },
        { kind: 'file', id: 'cpm-s2' },
      ],
      destDir: '/dest',
      conflictMode: 'overwrite',
    });
    assert.equal(overwritePlan.canProceed, true);
    const plannedDestPaths = overwritePlan.resolvedItems.map((i) => i.destPath);
    assert.equal(new Set(plannedDestPaths).size, 2, 'same-batch overwrite must produce distinct finalDestPaths');

    const overwriteRes = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [
        { kind: 'file', id: 'cpm-s1' },
        { kind: 'file', id: 'cpm-s2' },
      ],
      destDir: '/dest',
      conflictMode: 'overwrite',
      wait: true,
    });
    assert.equal(overwriteRes.status, 'completed');
    assert.equal(overwriteRes.completedItems, 2);

    const movedPathsInPool2 = (
      env.sqlite
        .prepare('SELECT virtual_path FROM files WHERE pool_id = 2 AND is_trashed = 0 ORDER BY virtual_path ASC')
        .all() as Array<{ virtual_path: string }>
    ).map((r) => r.virtual_path);
    assert.deepEqual(movedPathsInPool2, ['/dest/dup (1).txt', '/dest/dup.txt']);

    // 4. Folder move with empty subfolder ensured in dest and empty source folders pruned
    const folderMoveRes = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'folder', path: '/tree' }],
      destDir: '/moved',
      conflictMode: 'keep_both',
      wait: true,
    });
    assert.equal(folderMoveRes.status, 'completed');
    assert.equal(folderMoveRes.completedItems, 1);

    const destEmptyFolder = env.sqlite
      .prepare('SELECT virtual_path FROM folders WHERE pool_id = 2 AND virtual_path = ?')
      .get('/moved/tree/empty-sub');
    assert.ok(destEmptyFolder, 'empty destination subfolder must be created');

    const remainingSrcFolders = env.sqlite
      .prepare(`SELECT virtual_path FROM folders WHERE pool_id = 1 AND virtual_path LIKE '/tree%'`)
      .all();
    assert.equal(remainingSrcFolders.length, 0, 'empty source folders must be pruned locally');

    const pruneOutbox = env.sqlite
      .prepare(`SELECT op_type FROM drive_outbox WHERE pool_id = 1 AND op_type = 'folder_prune_account'`)
      .get();
    assert.ok(pruneOutbox, 'folder_prune_account outbox entry must be enqueued for emptied source folders');
  });

  for (const quotaFailure of [false, true]) {
    const condition = quotaFailure ? 'when Drive quota is unavailable' : 'after a live quota refresh';
    it(`crossPoolMove accounts for a recovered copy before other writes ${condition}`, async () => {
      createPool(2, 'Archive', 'archive');
      const src = registerAccount('recovery-src', 'recovery-src@example.com');
      const dst = registerAccount('recovery-dst', 'recovery-dst@example.com', {
        poolId: 2, quotaLimitBytes: 512 * MIB + 100, quotaUsedBytes: 80,
      });
      env.sqlite.prepare('UPDATE accounts SET quota_used_bytes = 0 WHERE id = ?').run(dst.accountId);
      const prior = seedManagedFile({
        id: 'prior', account: src, virtualPath: '/a.txt', content: Buffer.alloc(80),
      });
      const pending = seedManagedFile({
        id: 'pending', account: src, virtualPath: '/b.txt', content: Buffer.alloc(70),
      });
      const copy = fakeDrive.seedFile(dst.email, {
        name: 'a.txt', parents: [dst.tsubasaRootFolderId], content: Buffer.alloc(80),
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'prior' },
      });
      env.sqlite.prepare(`INSERT INTO transfer_jobs
        (id, kind, status, pool_id, source_pool_id, conflict_policy, mode, total_items, total_bytes)
        VALUES ('quota', 'cross_pool_move', 'paused', 2, 1, 'reject', 'copy', 2, 150)`).run();
      env.sqlite.prepare(`INSERT INTO transfer_job_items
        (id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id,
         dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, attempts)
        VALUES ('a', 'quota', 'pending', ?, ?, 'prior', ?, ?, '/a.txt', 'a.txt', 80, ?, 1),
               ('b', 'quota', 'pending', ?, ?, 'pending', ?, NULL, '/b.txt', 'b.txt', 70, ?, 0)`)
        .run(src.accountId, dst.accountId, prior.driveFileId, copy.id, prior.hash,
          src.accountId, dst.accountId, pending.driveFileId, pending.hash);
      const fault = quotaFailure ? fakeDrive.addFault({
        method: 'GET', pathPrefix: '/drive/v3/about', account: dst.email, status: 403, reason: 'forbidden',
      }) : null;
      try {
        const result = await resumeCrossPoolMoveJob('quota', true);
        assert.equal(result.status, 'failed');
        assert.equal(result.completedItems, 1);
        assert.match(result.lastError ?? '', /headroom/);
        assert.deepEqual(env.sqlite.prepare('SELECT id, drive_file_id FROM files ORDER BY id').all(), [
          { id: 'pending', drive_file_id: pending.driveFileId },
          { id: 'prior', drive_file_id: copy.id },
        ]);
        assert.deepEqual(env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').get(dst.accountId),
          { quota_used_bytes: 80 });
        assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ?')
          .all(dst.accountId), [{ byte_count: 80 }]);
        assert.equal(fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')).length, 0);
        const exactFit = selectAndReservePlacementForFile({ virtualPath: '/c.txt', sizeBytes: 20 }, Date.now(), 2);
        exactFit.release();
      } finally {
        if (fault) fakeDrive.removeFault(fault);
      }
    });
  }

  it('crossPoolMove preserves a renamed source and ignores copies queued for deletion on retry', async () => {
    createPool(2, 'Archive', 'archive');
    const src = registerAccount('stale-src', 'stale-src@example.com');
    const dst = registerAccount('stale-dst', 'stale-dst@example.com', { poolId: 2 });
    const source = seedManagedFile({
      id: 'stale', account: src, virtualPath: '/old.txt', content: 'moving',
    });
    const winner = seedManagedFile({
      id: 'winner', account: dst, poolId: 2, virtualPath: '/old.txt', content: 'existing',
    });
    const barrier = fakeDrive.addBarrier({
      method: 'POST', pathPrefix: `/drive/v3/files/${source.driveFileId}/copy`, once: true,
    });
    const fault = fakeDrive.addFault({
      method: 'DELETE', pathPrefix: '/drive/v3/files/', account: dst.email, status: 403, reason: 'forbidden',
    });
    stopOutboxWorker();
    try {
      const moving = startCrossPoolMove({
        sourcePoolId: 1, destPoolId: 2, items: [{ kind: 'file', id: 'stale' }],
        destDir: '/', conflictMode: 'overwrite', wait: true,
      });
      try {
        await fakeDrive.waitForBarrierHit(barrier, 5_000);
        env.sqlite.prepare("UPDATE files SET virtual_path = '/new.txt', name = 'new.txt' WHERE id = 'stale'").run();
      } finally {
        fakeDrive.releaseBarrier(barrier);
      }
      const result = await moving;
      assert.equal(result.status, 'failed');
      assert.match(result.lastError ?? '', /source file changed/i);
      assert.deepEqual(env.sqlite.prepare('SELECT virtual_path, drive_file_id FROM files ORDER BY pool_id').all(), [
        { virtual_path: '/new.txt', drive_file_id: source.driveFileId },
        { virtual_path: '/old.txt', drive_file_id: winner.driveFileId },
      ]);
      assert.ok(fakeDrive.getFile(source.driveFileId));
      const queued = env.sqlite.prepare("SELECT drive_file_id FROM drive_outbox WHERE op_type = 'file_delete'")
        .get() as { drive_file_id: string };
      assert.ok(fakeDrive.getFile(queued.drive_file_id));
      env.sqlite.prepare('UPDATE transfer_job_items SET dest_drive_file_id = ? WHERE job_id = ?')
        .run(queued.drive_file_id, result.jobId);
      const retry = await resumeCrossPoolMoveJob(result.jobId, true);
      assert.equal(retry.status, 'completed');
      const moved = env.sqlite.prepare("SELECT drive_file_id FROM files WHERE id = 'stale'")
        .get() as { drive_file_id: string };
      assert.notEqual(moved.drive_file_id, queued.drive_file_id);
      assert.ok(fakeDrive.getFile(moved.drive_file_id));
      assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ?')
        .all(dst.accountId), [{ byte_count: source.sizeBytes }, { byte_count: source.sizeBytes }]);
    } finally {
      fakeDrive.removeFault(fault);
      startOutboxWorker();
      await drainOutbox({ timeoutMs: 5_000 });
    }
  });

  it('crossPoolMove: Finding #17/#19 post-commit crash recovery, mid-flight conflict guard, and active-worker cancel share safety', async () => {
    createPool(2, 'Pool2', 'pool2');
    const src = registerAccount('cpm-f-src', 'cpm-f-src@example.com', { poolId: 1 });
    const dst = registerAccount('cpm-f-dst', 'cpm-f-dst@example.com', { poolId: 2 });

    const f1 = seedManagedFile({
      id: 'cpm-race-1',
      account: src,
      virtualPath: '/src/race.txt',
      content: 'racing-payload',
      poolId: 1,
    });

    // Mid-flight conflict guard under conflictMode='skip':
    // Pause at copy barrier, insert a conflicting file at /dest/race.txt in pool 2 before commit.
    const copyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${f1.driveFileId}/copy`,
      once: true,
    });

    const movePromise = startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'file', id: 'cpm-race-1' }],
      destDir: '/dest',
      conflictMode: 'skip',
      wait: true,
    });

    await fakeDrive.waitForBarrierHit(copyBarrier, 5_000);

    const concurrentExisting = seedManagedFile({
      id: 'cpm-concurrent-winner',
      account: dst,
      virtualPath: '/dest/race.txt',
      content: 'concurrently-created',
      poolId: 2,
    });

    fakeDrive.releaseBarrier(copyBarrier);
    const skipOutcome = await movePromise;
    assert.equal(skipOutcome.status, 'completed');
    assert.equal(skipOutcome.skippedItems, 1);
    assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ?')
      .all(dst.accountId), [{ byte_count: f1.sizeBytes }]);

    // Concurrently created file must NOT be overwritten, and source file stays intact in pool 1!
    const destRow = env.sqlite
      .prepare('SELECT id, drive_file_id FROM files WHERE pool_id = 2 AND virtual_path = ?')
      .get('/dest/race.txt') as { id: string; drive_file_id: string };
    assert.equal(destRow.id, 'cpm-concurrent-winner');
    assert.equal(destRow.drive_file_id, concurrentExisting.driveFileId);
    assert.ok(fakeDrive.getFile(f1.driveFileId), 'source file must remain untouched when skipped');

    // Post-commit source-delete crash recovery + active-worker cancel share safety
    const f2 = seedManagedFile({
      id: 'cpm-post-2',
      account: src,
      virtualPath: '/src/post.txt',
      content: 'post-commit-file',
      poolId: 1,
    });
    stopOutboxWorker();
    const deleteFault = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${f2.driveFileId}`,
      account: src.email,
      status: 403,
      reason: 'forbidden',
    });

    const postRes = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'file', id: 'cpm-post-2' }],
      destDir: '/post',
      conflictMode: 'reject',
      wait: true,
    });
    assert.equal(postRes.status, 'completed');
    const outboxDelete = env.sqlite
      .prepare(`SELECT id FROM drive_outbox WHERE account_id = ? AND op_type = 'file_delete' AND drive_file_id = ?`)
      .get(src.accountId, f2.driveFileId);
    assert.ok(outboxDelete, 'Finding #17: durable file_delete outbox row must exist atomically after cross-pool commit');

    fakeDrive.removeFault(deleteFault);
    startOutboxWorker();
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(fakeDrive.getFile(f2.driveFileId), undefined);

    // Active-worker cancel share safety on crossPoolMove
    const f3 = seedManagedFile({
      id: 'cpm-cancel-3',
      account: src,
      virtualPath: '/src/c3.txt',
      content: 'c3-data',
      poolId: 1,
    });
    seedManagedFile({
      id: 'cpm-cancel-4',
      account: src,
      virtualPath: '/src/c4.txt',
      content: 'c4-data',
      poolId: 1,
    });
    const cancelBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${f3.driveFileId}/copy`,
      once: true,
    });
    const startedCancel = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [
        { kind: 'file', id: 'cpm-cancel-3' },
        { kind: 'file', id: 'cpm-cancel-4' },
      ],
      destDir: '/cancel-dest',
      conflictMode: 'reject',
      wait: false,
    });
    await fakeDrive.waitForBarrierHit(cancelBarrier, 5_000);
    await cancelCrossPoolMoveJob(startedCancel.jobId);
    assert.ok(
      fakeDrive
        .getFile(src.tsubasaRootFolderId)
        ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      'Finding #20: crossPoolMove cancel must keep folder share active until in-flight worker unwinds'
    );
    fakeDrive.releaseBarrier(cancelBarrier);
    await waitUntil(() => {
      const row = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(startedCancel.jobId) as { status: string } | undefined;
      return row?.status === 'cancelled';
    });
    assert.equal(
      fakeDrive
        .getFile(src.tsubasaRootFolderId)
        ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false
    );
  });

  // =========================================================================
  // 3. importDrive
  // =========================================================================

  it('importDrive: folder copy, My Drive root-split strategy, and 403 writersCanShare=false stream fallback', async () => {
    const dst = registerAccount('imp-dst', 'imp-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('external-src@example.com');

    // Seed My Drive root: a loose root file AND a top-level subfolder with a nested file.
    fakeDrive.seedFile(ext.handle.email, {
      name: 'loose-root.txt',
      parents: [ext.handle.rootFolderId],
      content: 'loose-root-bytes',
    });
    const subFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'albums',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'track.txt',
      parents: [subFolder.id],
      content: 'subfolder-copy-bytes',
    });

    // 1. My Drive root-split: loose file streams, subfolder copies with folder share (and revokes share afterward).
    fakeDrive.clearRequests();
    const rootRes = await startImportDrive({
      folderIdOrUrl: 'root',
      destPath: '/imported-root',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(rootRes.status, 'completed');
    assert.equal(rootRes.completedItems, 2);

    const permCreatesOnRoot = fakeDrive
      .getRequests({ method: 'POST', account: ext.handle.email })
      .filter(
        (r) =>
          r.path === `/drive/v3/files/${ext.handle.rootFolderId}/permissions` ||
          r.path === '/drive/v3/files/root/permissions'
      );
    assert.equal(permCreatesOnRoot.length, 0, 'root-split must never call permissions.create on My Drive root');

    const modes = env.sqlite
      .prepare('SELECT virtual_path, transfer_mode FROM transfer_job_items WHERE job_id = ? ORDER BY virtual_path ASC')
      .all(rootRes.jobId) as Array<{ virtual_path: string; transfer_mode: string }>;
    assert.deepEqual(modes, [
      { virtual_path: '/imported-root/albums/track.txt', transfer_mode: 'copy' },
      { virtual_path: '/imported-root/loose-root.txt', transfer_mode: 'stream' },
    ]);

    // External folder share on subFolder must be revoked after completion.
    assert.equal(
      fakeDrive
        .getFile(subFolder.id)
        ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false,
      'external folder share must be revoked on import completion'
    );

    // 2. Folder copy mode with 403 writersCanShare=false -> automatic stream fallback!
    const lockedFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'shared-readonly',
      parents: [ext.handle.rootFolderId],
      writersCanShare: false,
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'doc.txt',
      parents: [lockedFolder.id],
      content: 'streamed-fallback-content',
    });

    const share403Fault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${lockedFolder.id}/permissions`,
      status: 403,
      reason: 'forbidden',
      message: 'writersCanShare is false',
    });

    const fallbackRes = await startImportDrive({
      folderIdOrUrl: lockedFolder.id,
      destPath: '/fallback',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(share403Fault);

    assert.equal(fallbackRes.status, 'completed');
    assert.equal(fallbackRes.completedItems, 1);
    const fallbackItem = env.sqlite
      .prepare('SELECT transfer_mode FROM transfer_job_items WHERE job_id = ?')
      .get(fallbackRes.jobId) as { transfer_mode: string };
    assert.equal(fallbackItem.transfer_mode, 'stream', '403 share error must fall back to stream mode');
  });

  it('importDrive: 750 GB daily cap pause/resume, post-pipeThrough cancel safety, and non-interactive share revocation', async () => {
    const dst = registerAccount('imp-cap-dst', 'imp-cap-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('external-cap@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'cap-folder',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'a-first.bin',
      parents: [srcFolder.id],
      content: 'first-file',
      sizeBytes: 100,
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'b-second.bin',
      parents: [srcFolder.id],
      content: 'second-file-bigger',
      sizeBytes: 200,
    });

    // Leave exactly 150 bytes of daily 750 GB upload quota remaining so a-first.bin (100B) succeeds and b-second.bin (200B) pauses!
    env.sqlite
      .prepare(
        `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
         VALUES ('cap-seed', ?, 'upload', ?, ?)`
      )
      .run(dst.accountId, DAILY_CAP_750GB - 150, Date.now());

    const pausedRes = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/capped',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: true,
    });

    assert.equal(pausedRes.status, 'paused');
    assert.equal(pausedRes.pauseReason, 'DAILY_TRANSFER_CAP');
    assert.equal(pausedRes.completedItems, 1);

    // Expire the 24h rolling log and resume: b-second.bin completes without re-copying a-first.bin!
    env.sqlite.prepare('DELETE FROM transfer_logs WHERE id = ?').run('cap-seed');
    const resumed = await resumeImportDriveJob(pausedRes.jobId, true);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.completedItems, 2);

    // Finding #20: stream mode upload error after pipeThrough locks sourceRes.body settles cleanly (no locked-stream throw).
    const streamFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'stream-err',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'fail-stream.bin',
      parents: [streamFolder.id],
      content: Buffer.alloc(64 * 1024, 0x42),
    });

    const uploadFailFault = fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      status: 500,
      reason: 'backendError',
      message: 'Simulated target upload failure after pipeThrough',
    });

    const streamFailRes = await startImportDrive({
      folderIdOrUrl: streamFolder.id,
      destPath: '/stream-fail',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'stream',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(uploadFailFault);

    assert.equal(streamFailRes.status, 'failed');
    assert.equal(streamFailRes.failedItems, 1);
    assert.match(streamFailRes.lastError ?? '', /Target Drive streaming upload failed \(500\)/);

    // Finding #20: non-interactive share revocation on cancelImportDriveJob (paused/not-in-process job).
    const extPerm = fakeDrive.grantPermission(ext.handle.email, srcFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: dst.email,
    });
    const orphanImportJobId = 'ext-cancel-revoke-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 1, ?)`
      )
      .run(
        orphanImportJobId,
        JSON.stringify({
          sourceFolderId: srcFolder.id,
          isRootTarget: false,
          destPath: '/ext-cancel',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
          noBrowser: true,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(orphanImportJobId, srcFolder.id, dst.accountId, extPerm.id);

    const cancellation = cancelImportDriveJob(orphanImportJobId);
    assert.deepEqual(env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(orphanImportJobId),
      { status: 'cancelled' });
    await assert.rejects(resumeImportDriveJob(orphanImportJobId, true), /cancelled/);
    const cancelRes = await cancellation;
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.lastError, null);
    assert.equal(
      fakeDrive.getFile(srcFolder.id)?.permissions.some((p) => p.id === extPerm.id),
      false,
      'external share must be revoked non-interactively using cached disk token'
    );
  });

  // =========================================================================
  // 4. rebalance, share, crossAccountCopy, upload startup recovery, ops, trash
  // =========================================================================

  it('rebalance: Finding #17/#19 verifies copy MD5/size, cleans up corrupt copies, reserves capacity atomically, and commits durable source delete', async () => {
    const src = registerAccount('reb-src', 'reb-src@example.com');
    const dst = registerAccount('reb-dst', 'reb-dst@example.com', { quotaLimitBytes: 1 * GIB });

    const f1 = seedManagedFile({
      id: 'reb-file-1',
      account: src,
      virtualPath: '/reb/data.bin',
      content: 'rebalance-integrity-check',
    });

    // 1. Corrupt MD5 from Drive copy -> must fail, delete corrupt target copy, leave source intact!
    fakeDrive.mutateFile(src.email, f1.driveFileId, {
      md5Checksum: '00000000000000000000000000000000',
    });

    await assert.rejects(() => rebalanceFile('reb-file-1', dst.accountId), /verification failed/i);
    fakeDrive.mutateFile(src.email, f1.driveFileId, {
      md5Checksum: f1.hash,
    });

    const dstFilesAfterCorrupt = fakeDrive
      .getState()
      .files.filter(
        (f) => f.ownerEmail === dst.email && f.mimeType !== 'application/vnd.google-apps.folder' && !f.trashed
      );
    assert.equal(dstFilesAfterCorrupt.length, 0, 'corrupt rebalance copy must be deleted from target Drive');
    assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ?')
      .all(dst.accountId), [{ byte_count: f1.sizeBytes }]);
    assert.equal(
      (env.sqlite.prepare('SELECT account_id FROM files WHERE id = ?').get('reb-file-1') as { account_id: string })
        .account_id,
      src.accountId
    );

    // 2. Atomic capacity reservation: prepareRebalanceBatch holds in-flight capacity so concurrent placement sees it.
    const bigFile = seedManagedFile({
      id: 'reb-big',
      account: src,
      virtualPath: '/reb/big.bin',
      content: 'big-payload',
      sizeOverride: 400 * MIB,
    });
    const prepared = await prepareRebalanceBatch(['reb-big'], dst.accountId);
    try {
      // dst has 512 MiB usable, 400 MiB is reserved by prepared rebalance -> a concurrent 200 MiB placement on dst must not fit!
      assert.throws(
        () => {
          // Only dst is eligible if we disable src temporarily
          env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(src.accountId);
          selectAndReservePlacementForFile({ virtualPath: '/other.bin', sizeBytes: 200 * MIB }, Date.now(), 1);
        },
        (err: unknown) => err instanceof InsufficientStorageError
      );
      env.sqlite.prepare('UPDATE accounts SET is_disabled = 0 WHERE id = ?').run(src.accountId);
    } finally {
      prepared.release();
    }

    // 3. Post-commit source-delete crash recovery (Finding #17) on rebalance
    stopOutboxWorker();
    const deleteFault = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${bigFile.driveFileId}`,
      account: src.email,
      status: 403,
      reason: 'forbidden',
    });

    const rebRes = await rebalanceFilesBatch(['reb-big'], dst.accountId);
    assert.equal(rebRes.totalFiles, 1);
    const outboxRow = env.sqlite
      .prepare(`SELECT id FROM drive_outbox WHERE account_id = ? AND op_type = 'file_delete' AND drive_file_id = ?`)
      .get(src.accountId, bigFile.driveFileId);
    assert.ok(outboxRow, 'Finding #17: durable file_delete outbox entry must be committed with rebalance');

    fakeDrive.removeFault(deleteFault);
    startOutboxWorker();
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(fakeDrive.getFile(bigFile.driveFileId), undefined);
  });

  it('share: Finding #20 commits SQLite before granting anyone:reader and rolls back files, permissions, and switched accounts on failure', async () => {
    const src = registerAccount('share-src', 'share-src@example.com', { poolId: 1 });
    const emptyPool1Acc = registerAccount('share-donor', 'share-donor@example.com', { poolId: 1 });
    ensureSharePoolExistsInDb();

    seedManagedFile({
      id: 'share-f1',
      account: src,
      virtualPath: '/photos/pic.jpg',
      content: 'jpeg-bytes-here',
    });

    // Inject failure on creating public anyone:reader permission (which runs AFTER SQLite commit).
    const permFault = fakeDrive.addFault({
      method: 'POST',
      pathRegex: '^/drive/v3/files/[^/]+/permissions(?:\\?|$)',
      account: emptyPool1Acc.email,
      status: 403,
      reason: 'forbidden',
      message: 'Failed to make folder public',
    });

    await assert.rejects(
      () =>
        executeShare({
          sourcePoolId: 1,
          items: [{ kind: 'file', id: 'share-f1' }],
          selectedAccountIds: [emptyPool1Acc.accountId],
        }),
      /Failed to make folder public|500/i
    );
    fakeDrive.removeFault(permFault);

    // Zero leaked public permissions or batch folders on donor Drive!
    const donorFiles = fakeDrive
      .getState()
      .files.filter(
        (f) =>
          f.ownerEmail === emptyPool1Acc.email &&
          f.id !== emptyPool1Acc.tsubasaRootFolderId &&
          !f.trashed
      );
    assert.equal(donorFiles.length, 0, 'rollback must delete batch folder and copied files from Drive');

    const anyonePerms = fakeDrive
      .getState()
      .files.filter((f) => f.ownerEmail === emptyPool1Acc.email)
      .flatMap((f) => f.permissions)
      .filter((p) => p.type === 'anyone');
    assert.equal(anyonePerms.length, 0, 'zero leaked anyone:reader permissions after rollback');

    // SQLite share_links and Share Pool files must be rolled back!
    const sharePoolId = ensureSharePoolExistsInDb();
    assert.equal(
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM files WHERE pool_id = ?').get(sharePoolId) as { cnt: number }).cnt,
      0
    );
    assert.equal(
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM share_links WHERE pool_id = ?').get(sharePoolId) as { cnt: number }).cnt,
      0
    );

    // Donor account must be reverted back to Pool 1 instead of stranded in Share Pool!
    const donorAcc = env.sqlite
      .prepare('SELECT pool_id FROM accounts WHERE id = ?')
      .get(emptyPool1Acc.accountId) as { pool_id: number };
    assert.equal(donorAcc.pool_id, 1, 'switched account must revert to its original pool on share rollback');

    // Pre-commit copy integrity failure must never call permissions.create(anyone:reader) at all!
    fakeDrive.clearRequests();
    const f1Row = env.sqlite
      .prepare('SELECT drive_file_id, hash FROM files WHERE id = ?')
      .get('share-f1') as { drive_file_id: string; hash: string };
    fakeDrive.mutateFile(src.email, f1Row.drive_file_id, {
      md5Checksum: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    await assert.rejects(
      () =>
        executeShare({
          sourcePoolId: 1,
          items: [{ kind: 'file', id: 'share-f1' }],
          selectedAccountIds: [emptyPool1Acc.accountId],
        }),
      /verification failed/i
    );
    fakeDrive.mutateFile(src.email, f1Row.drive_file_id, { md5Checksum: f1Row.hash });

    const donorPermCreates = fakeDrive
      .getRequests({ method: 'POST', account: emptyPool1Acc.email })
      .filter((r) => /\/permissions$/.test(r.path));
    assert.equal(
      donorPermCreates.length,
      0,
      'pre-commit share failure must never grant anyone:reader before SQLite commit'
    );
    assert.equal(
      (env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(emptyPool1Acc.accountId) as { pool_id: number }).pool_id,
      1,
      'switched account must revert to pool 1 after pre-commit share failure'
    );
  });

  it('crossPoolMove & importDrive: Finding #18/#19 pre-commit crash resume reuses remote copies and importDrive guards mid-flight conflicts', async () => {
    createPool(2, 'Archive2', 'archive2');
    const src = registerAccount('pre-cpm-src', 'pre-cpm-src@example.com', { poolId: 1 });
    const dst = registerAccount('pre-cpm-dst', 'pre-cpm-dst@example.com', { poolId: 2 });
    const ext = registerExternalSourceAccount('pre-imp-ext@example.com');

    // 1. crossPoolMove pre-commit crash resume (dest_drive_file_id already persisted before crash)
    const srcFile = seedManagedFile({
      id: 'cpm-pre-f1',
      account: src,
      virtualPath: '/orig/doc.txt',
      content: 'cross-pool-precommit',
      poolId: 1,
    });
    const preCopied = fakeDrive.seedFile(dst.email, {
      name: 'doc.txt',
      parents: [dst.tsubasaRootFolderId],
      content: 'cross-pool-precommit',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'cpm-pre-f1' },
    });

    const cpmJobId = 'cpm-pre-crash-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'cross_pool_move', 'running', 2, 1, 'reject', 'copy', 1, ?, ?)`
      )
      .run(
        cpmJobId,
        srcFile.sizeBytes,
        JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject' })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id, dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, attempts)
         VALUES ('cpm-pre-i1', ?, 'running', ?, ?, 'cpm-pre-f1', ?, ?, '/doc.txt', 'doc.txt', ?, ?, 1)`
      )
      .run(cpmJobId, src.accountId, dst.accountId, srcFile.driveFileId, preCopied.id, srcFile.sizeBytes, srcFile.hash);

    await recoverOrphanedTransferJobsOnStartup();
    fakeDrive.clearRequests();

    env.sqlite.prepare(`INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
      VALUES ('prior-uploads', ?, 'upload', ?, ?)`).run(dst.accountId, DAILY_CAP_750GB, Date.now());
    const cpmResumed = await resumeCrossPoolMoveJob(cpmJobId, true);
    assert.equal(cpmResumed.status, 'completed');
    assert.equal(
      fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')).length,
      0,
      'crossPoolMove resume must reuse pre-commit copy without duplicating'
    );
    assert.equal(
      (env.sqlite.prepare('SELECT drive_file_id FROM files WHERE id = ?').get('cpm-pre-f1') as { drive_file_id: string }).drive_file_id,
      preCopied.id
    );

    // 2. importDrive pre-commit crash resume + mid-flight keep_both conflict guard
    const extFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'imp-pre',
      parents: [ext.handle.rootFolderId],
    });
    const extFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'item.txt',
      parents: [extFolder.id],
      content: 'imported-precommit',
    });
    const preImpCopy = fakeDrive.seedFile(dst.email, {
      name: 'item.txt',
      parents: [dst.tsubasaRootFolderId],
      content: 'imported-precommit',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'imp-pre-virtual-id' },
    });

    // Concurrently occupy /item.txt in pool 2 so keep_both must allocate /item (1).txt instead of overwriting!
    seedManagedFile({
      id: 'imp-concurrent-occupier',
      account: dst,
      virtualPath: '/item.txt',
      content: 'do-not-overwrite-me',
      poolId: 2,
    });

    const impJobId = 'imp-pre-crash-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'import_drive', 'paused', 2, 'keep_both', 'copy', 1, ?, ?)`
      )
      .run(
        impJobId,
        extFile.content.length,
        JSON.stringify({
          sourceFolderId: extFolder.id,
          isRootTarget: false,
          destPath: '/',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          mode: 'copy',
          conflictMode: 'keep_both',
          homeDir: env.homeDir,
          noBrowser: true,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_file_id, target_account_id, source_drive_file_id, source_parent_id, dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, transfer_mode, attempts)
         VALUES ('imp-pre-i1', ?, 'pending', 'imp-pre-virtual-id', ?, ?, ?, ?, '/item.txt', 'item.txt', ?, ?, 'copy', 1)`
      )
      .run(
        impJobId,
        dst.accountId,
        extFile.id,
        extFolder.id,
        preImpCopy.id,
        extFile.content.length,
        md5Hex(extFile.content)
      );

    fakeDrive.clearRequests();
    const impResumed = await resumeImportDriveJob(impJobId, true);
    assert.equal(impResumed.status, 'completed');
    assert.equal(
      fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')).length,
      0,
      'importDrive resume must reuse pre-commit copy without duplicating'
    );

    const pool2Paths = (
      env.sqlite
        .prepare('SELECT id, virtual_path FROM files WHERE pool_id = 2 AND is_trashed = 0 ORDER BY virtual_path ASC')
        .all() as Array<{ id: string; virtual_path: string }>
    );
    assert.ok(
      pool2Paths.some((r) => r.id === 'imp-concurrent-occupier' && r.virtual_path === '/item.txt'),
      'importDrive keep_both must preserve concurrently created file at /item.txt'
    );
    assert.ok(
      pool2Paths.some((r) => r.id === 'imp-pre-virtual-id' && r.virtual_path === '/item (1).txt'),
      'importDrive keep_both must allocate /item (1).txt for resumed item'
    );
  });

  it('crossAccountCopy & startup recovery: Finding #20 recovers leaked temp permissions, kind=upload jobs (preserving transferred_bytes), and internal/external shares', async () => {
    const accA = registerAccount('rec-a', 'rec-a@example.com');
    const accB = registerAccount('rec-b', 'rec-b@example.com');
    const ext = registerExternalSourceAccount('rec-ext@example.com');

    // 1. crossAccountCopy temp permission leak recovery
    const f1 = seedManagedFile({
      id: 'rec-copy-f1',
      account: accA,
      virtualPath: '/rec/doc.txt',
      content: 'cross-copy-perm',
    });

    const delPermFault = fakeDrive.addFault({
      method: 'DELETE',
      pathRegex: `^/drive/v3/files/${f1.driveFileId}/permissions/`,
      account: accA.email,
      status: 403,
      reason: 'forbidden',
    });

    await copyDriveFileCrossAccount({
      sourceAccountId: accA.accountId,
      sourceDriveFileId: f1.driveFileId,
      targetAccountId: accB.accountId,
      targetAccountEmail: accB.email,
      targetRemoteFolderId: accB.tsubasaRootFolderId,
      destFileName: 'doc.txt',
      appProperties: { tsubasa_managed: 'true' },
    });
    fakeDrive.removeFault(delPermFault);

    assert.equal(listPendingTempPermissions().length, 1, 'failed temp permission delete must be durably persisted');
    assert.ok(
      fakeDrive.getFile(f1.driveFileId)?.permissions.some((p) => p.emailAddress === accB.email),
      'permission still on Fake Drive before recovery'
    );

    // 2. Seed an orphaned running kind='upload' job with 256 KiB already uploaded
    const totalBytes = 6 * MIB;
    const chunkBytes = 256 * 1024;
    const initRes = await initChunkedResumableUpload({
      virtualPath: '/uploads/orphaned.bin',
      sizeBytes: totalBytes,
      poolId: 1,
      targetAccountId: accB.accountId,
      chunkSizeBytes: chunkBytes,
    });
    assert.equal(initRes.skipped, false);

    const chunkPayload = Buffer.alloc(chunkBytes, 0x33);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunkPayload);
        controller.close();
      },
    });
    const chunkRes = await uploadResumableChunk({
      jobId: initRes.jobId,
      contentRangeHeader: `bytes 0-${chunkBytes - 1}/${totalBytes}`,
      bodyStream: stream,
    });
    assert.equal(chunkRes.offsetBytes, chunkBytes);

    // 3. Seed an unrevoked internal share AND an unrevoked external share on a running job
    const internalPerm = fakeDrive.grantPermission(accA.email, accA.tsubasaRootFolderId, {
      type: 'user',
      role: 'reader',
      emailAddress: accB.email,
    });
    const extFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'orphan-ext',
      parents: [ext.handle.rootFolderId],
    });
    const externalPerm = fakeDrive.grantPermission(ext.handle.email, extFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: accB.email,
    });

    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, metadata_json)
         VALUES ('orphan-imp', 'import_drive', 'running', 1, 'skip', 'copy', ?)`
      )
      .run(
        JSON.stringify({
          sourceFolderId: extFolder.id,
          isRootTarget: false,
          destPath: '/',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
          noBrowser: true,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES ('orphan-imp', ?, ?, ?, ?),
                ('orphan-imp', ?, ?, ?, NULL)`
      )
      .run(
        accA.tsubasaRootFolderId,
        accB.accountId,
        internalPerm.id,
        accA.accountId,
        extFolder.id,
        accB.accountId,
        externalPerm.id
      );

    // Run startup recovery!
    const recovery = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(recovery.recoveredJobs, 2, 'must recover both kind=upload and kind=import_drive running jobs');
    assert.equal(recovery.revokedShares, 3, 'must revoke internal share + external share + leaked crossAccountCopy temp perm');
    assert.equal(recovery.failedShareRevocations, 0);

    // Verify kind='upload' job is paused and PRESERVED transferred_bytes & drive_session_uri
    const recoveredUploadJob = env.sqlite
      .prepare('SELECT status, pause_reason, transferred_bytes FROM transfer_jobs WHERE id = ?')
      .get(initRes.jobId) as { status: string; pause_reason: string; transferred_bytes: number };
    assert.equal(recoveredUploadJob.status, 'paused');
    assert.equal(recoveredUploadJob.pause_reason, 'SERVER_RESTART_RECOVERY');
    assert.equal(recoveredUploadJob.transferred_bytes, chunkBytes, 'upload recovery must preserve transferred_bytes');

    // Verify probeOrResumeUploadJob and cancelUploadJob still work cleanly on recovered upload job!
    const probed = await probeOrResumeUploadJob(initRes.jobId);
    assert.equal(probed.status, 'running');
    assert.equal(probed.offsetBytes, chunkBytes);
    const cancelled = await cancelUploadJob(initRes.jobId);
    assert.equal(cancelled.status, 'cancelled');

    // Verify all 3 permissions were revoked on Fake Drive
    assert.equal(listPendingTempPermissions().length, 0);
    assert.equal(fakeDrive.getFile(f1.driveFileId)?.permissions.some((p) => p.emailAddress === accB.email), false);
    assert.equal(
      fakeDrive.getFile(accA.tsubasaRootFolderId)?.permissions.some((p) => p.id === internalPerm.id),
      false
    );
    assert.equal(fakeDrive.getFile(extFolder.id)?.permissions.some((p) => p.id === externalPerm.id), false);
  });

  it('copyItems adopts sync-indexed copies and preserves local edits and quota', async () => {
    const acc = registerAccount('copy-sync', 'copy-sync@example.com');
    seedManagedFile({ id: 'copy-sync-first', account: acc, virtualPath: '/src/first.txt', content: 'first' });
    const second = seedManagedFile({
      id: 'copy-sync-second', account: acc, virtualPath: '/src/second.txt', content: 'second',
    });
    await runIncrementalSync(acc.accountId);
    const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix: `/drive/v3/files/${second.driveFileId}/copy` });
    const pending = copyItems([
      { kind: 'file', id: 'copy-sync-first' }, { kind: 'file', id: 'copy-sync-second' },
    ], '/dest', 1);
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5_000);
      await waitUntil(() => fakeDrive.getState().files.some((file) =>
        file.name === 'first.txt' && file.appProperties.tsubasa_virtual_id !== 'copy-sync-first'
      ));
      await runIncrementalSync(acc.accountId);
      const indexed = env.sqlite.prepare('SELECT id, drive_file_id FROM files WHERE virtual_path = ?')
        .get('/dest/first.txt') as { id: string; drive_file_id: string };
      assert.ok(indexed);
      await renameItem('file', indexed.id, 'edited.txt', 1);
      const quotaFault = fakeDrive.addFault({
        method: 'GET', pathPrefix: '/drive/v3/about', once: true, status: 200,
        body: { storageQuota: { usage: '22', limit: String(QUOTA_15GB) } },
      });
      try {
        fakeDrive.releaseBarrier(barrier);
        const result = await pending;
        assert.equal(result.length, 2);
        assert.ok(result.every((item) => item.success));
        assert.equal(result[0].id, indexed.id);
        assert.equal(result[0].destPath, '/dest/edited.txt');
        const rows = env.sqlite.prepare('SELECT id, virtual_path, drive_file_id FROM files WHERE virtual_path LIKE ? ORDER BY virtual_path')
          .all('/dest/%') as Array<{ id: string; virtual_path: string; drive_file_id: string }>;
        assert.equal(rows.length, 2);
        assert.equal(rows[0].virtual_path, '/dest/edited.txt');
        assert.equal(rows[0].drive_file_id, indexed.drive_file_id);
        assert.ok(rows.every((row) => fakeDrive.getFile(row.drive_file_id)));
        assert.deepEqual(env.sqlite.prepare('SELECT COUNT(*) AS count, SUM(byte_count) AS bytes FROM transfer_logs WHERE account_id = ?')
          .get(acc.accountId), { count: 2, bytes: 11 });
        assert.deepEqual(env.sqlite.prepare('SELECT quota_used_bytes AS bytes FROM accounts WHERE id = ?')
          .get(acc.accountId), { bytes: 22 });
      } finally {
        fakeDrive.removeFault(quotaFault);
      }
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await pending.catch(() => undefined);
    }
  });

  it('copyItems commit cleanup retains indexed copies when another insert fails', async () => {
    const acc = registerAccount('copy-fail', 'copy-fail@example.com');
    seedManagedFile({ id: 'copy-fail-first', account: acc, virtualPath: '/src/first.txt', content: 'first' });
    const second = seedManagedFile({
      id: 'copy-fail-second', account: acc, virtualPath: '/src/second.txt', content: 'second',
    });
    await runIncrementalSync(acc.accountId);
    const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix: `/drive/v3/files/${second.driveFileId}/copy` });
    const pending = copyItems([
      { kind: 'file', id: 'copy-fail-first' }, { kind: 'file', id: 'copy-fail-second' },
    ], '/dest', 1);
    const rejection = assert.rejects(pending, /copy insert failure/);
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5_000);
      await waitUntil(() => fakeDrive.getState().files.some((file) =>
        file.name === 'first.txt' && file.appProperties.tsubasa_virtual_id !== 'copy-fail-first'
      ));
      await runIncrementalSync(acc.accountId);
      const indexed = env.sqlite.prepare('SELECT id, drive_file_id FROM files WHERE virtual_path = ?')
        .get('/dest/first.txt') as { id: string; drive_file_id: string };
      assert.ok(indexed);
      env.sqlite.exec(`CREATE TEMP TRIGGER reject_copy_insert BEFORE INSERT ON files
        WHEN NEW.virtual_path = '/dest/second.txt' BEGIN SELECT RAISE(ABORT, 'copy insert failure'); END`);
      fakeDrive.releaseBarrier(barrier);
      await rejection;
      assert.ok(fakeDrive.getFile(indexed.drive_file_id));
      assert.deepEqual(env.sqlite.prepare('SELECT id FROM files WHERE drive_file_id = ?')
        .get(indexed.drive_file_id), { id: indexed.id });
      assert.equal(fakeDrive.getState().files.filter((file) =>
        file.mimeType !== 'application/vnd.google-apps.folder'
      ).length, 3);
      assert.deepEqual(env.sqlite.prepare('SELECT COUNT(*) AS count FROM transfer_logs').get(), { count: 0 });
    } finally {
      env.sqlite.exec('DROP TRIGGER IF EXISTS reject_copy_insert');
      fakeDrive.releaseBarrier(barrier);
      await rejection;
    }
  });

  it('copyItems verification cleanup retains a copy already indexed by sync', async () => {
    const source = registerAccount('copy-verify-source', 'copy-verify-source@example.com', { quotaUsedBytes: QUOTA_15GB });
    const target = registerAccount('copy-verify-target', 'copy-verify-target@example.com');
    const file = seedManagedFile({ id: 'copy-verify-file', account: source, virtualPath: '/first.txt', content: 'first' });
    const barrier = fakeDrive.addBarrier({ method: 'DELETE', pathRegex: `^/drive/v3/files/${file.driveFileId}/permissions/` });
    fakeDrive.mutateFile(source.email, file.driveFileId, {
      md5Checksum: '00000000000000000000000000000000',
    });
    const pending = copyItems([{ kind: 'file', id: 'copy-verify-file' }], '/dest', 1);
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5_000);
      await runIncrementalSync(target.accountId);
      const indexed = env.sqlite.prepare('SELECT id, drive_file_id FROM files WHERE virtual_path = ? AND account_id = ?')
        .get('/dest/first.txt', target.accountId) as { id: string; drive_file_id: string };
      assert.ok(indexed);
      fakeDrive.releaseBarrier(barrier);
      const result = await pending;
      assert.equal(result[0].success, false);
      assert.match(result[0].error ?? '', /Copy verification failed/);
      assert.ok(fakeDrive.getFile(indexed.drive_file_id));
      assert.deepEqual(env.sqlite.prepare('SELECT id FROM files WHERE drive_file_id = ?')
        .get(indexed.drive_file_id), { id: indexed.id });
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await pending.catch(() => undefined);
    }
  });

  it('startup recovery continues past invalid source token records', async () => {
    const acc = registerAccount('token-recovery', 'token-recovery@example.com');
    const external = registerExternalSourceAccount('token-recovery-external@example.com');
    const tokenPath = getSourceTokenPath(external.handle.clientId, 'drive', env.homeDir);
    for (const content of ['null', '{"tokens":{}}', '{invalid']) {
      fs.writeFileSync(tokenPath, content);
      const cached = tryLoadCachedSourceDriveNonInteractive(external.credPath, 'drive', env.homeDir);
      assert.equal(cached.drive, null);
      assert.equal(cached.reason, 'unreadable cached source token');
    }
    const folder = fakeDrive.seedFolder(external.handle.email, { name: 'shared', parents: [external.handle.rootFolderId] });
    const permission = fakeDrive.grantPermission(external.handle.email, folder.id, {
      type: 'user', role: 'reader', emailAddress: acc.email,
    });
    env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, pool_id, metadata_json)
      VALUES ('invalid-token-import', 'import_drive', 'running', 1, ?), ('later-upload', 'upload', 'running', 1, NULL)`)
      .run(JSON.stringify({ sourceAuthPath: external.credPath, homeDir: env.homeDir }));
    env.sqlite.prepare(`INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id)
      VALUES ('invalid-token-import', ?, ?, ?)`).run(folder.id, acc.accountId, permission.id);
    fs.writeFileSync(tokenPath, 'null');
    const recovery = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(recovery.recoveredJobs, 2);
    assert.equal(recovery.failedShareRevocations, 1);
    assert.deepEqual(env.sqlite.prepare('SELECT status FROM transfer_jobs ORDER BY id').all(), [
      { status: 'paused' }, { status: 'paused' },
    ]);
    const job = env.sqlite.prepare('SELECT last_error FROM transfer_jobs WHERE id = ?')
      .get('invalid-token-import') as { last_error: string };
    assert.match(job.last_error, /unreadable cached source token/);
  });

  it('operations* & trash: Finding #19/#20 concurrent operationsMove/operationsCopy/renameItem TOCTOU, copy MD5 check, double-displaced .trashed-* restore, and file-vs-folder collision', async () => {
    const acc = registerAccount('ops-acc', 'ops-acc@example.com');

    // 1. Concurrent moveItems TOCTOU under reject/keep_both
    seedManagedFile({ id: 'mv-a', account: acc, virtualPath: '/dirA/same.txt', content: 'from-A' });
    seedManagedFile({ id: 'mv-b', account: acc, virtualPath: '/dirB/same.txt', content: 'from-B' });
    seedLocalFolder(1, '/mv-dest');

    const [r1, r2] = await Promise.allSettled([
      moveItems([{ kind: 'file', id: 'mv-a' }], '/mv-dest', 1, 'reject'),
      moveItems([{ kind: 'file', id: 'mv-b' }], '/mv-dest', 1, 'reject'),
    ]);
    const fulfilledCount = [r1, r2].filter((r) => r.status === 'fulfilled').length;
    const rejectedErrors = [r1, r2]
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => r.reason);
    assert.equal(fulfilledCount, 1, 'exactly one concurrent reject move must succeed');
    assert.equal(rejectedErrors.length, 1);
    assert.ok(rejectedErrors[0] instanceof MoveConflictError, 'loser must receive MoveConflictError, not SQLITE_CONSTRAINT');

    // 2. Concurrent copyItems TOCTOU: both succeed with distinct copy names and zero remote orphans
    const copySrc = seedManagedFile({
      id: 'cp-src',
      account: acc,
      virtualPath: '/cp-src/item.txt',
      content: 'copy-content',
    });
    seedLocalFolder(1, '/cp-dest');

    const [cp1, cp2] = await Promise.all([
      copyItems([{ kind: 'file', id: 'cp-src' }], '/cp-dest', 1),
      copyItems([{ kind: 'file', id: 'cp-src' }], '/cp-dest', 1),
    ]);
    assert.equal(cp1[0].success, true);
    assert.equal(cp2[0].success, true);
    assert.notEqual(cp1[0].destPath, cp2[0].destPath, 'concurrent copies must produce distinct virtual paths');

    // copyItems MD5 verification cleans up corrupt Drive copy
    fakeDrive.mutateFile(acc.email, copySrc.driveFileId, {
      md5Checksum: 'ffffffffffffffffffffffffffffffff',
    });
    const corruptCopyRes = await copyItems([{ kind: 'file', id: 'cp-src' }], '/cp-dest', 1);
    fakeDrive.mutateFile(acc.email, copySrc.driveFileId, {
      md5Checksum: copySrc.hash,
    });
    assert.equal(corruptCopyRes[0].success, false);
    assert.match(corruptCopyRes[0].error ?? '', /verification failed/i);

    // 3. Concurrent renameItem TOCTOU
    seedManagedFile({ id: 'ren-1', account: acc, virtualPath: '/ren/one.txt', content: '1' });
    seedManagedFile({ id: 'ren-2', account: acc, virtualPath: '/ren/two.txt', content: '2' });
    const [ren1, ren2] = await Promise.allSettled([
      renameItem('file', 'ren-1', 'target.txt', 1),
      renameItem('file', 'ren-2', 'target.txt', 1),
    ]);
    assert.equal([ren1, ren2].filter((r) => r.status === 'fulfilled').length, 1);
    const renReject = [ren1, ren2].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.ok(renReject?.reason instanceof ItemConflictError);

    // 4. trash.ts: double-displaced .trashed-* suffix stripping
    seedManagedFile({
      id: 'tr-double',
      account: acc,
      virtualPath: '/notes/memo.txt.trashed-1700000000001-abc123.trashed-1700000000002-def456',
      content: 'memo-data',
      isTrashed: true,
    });
    const restoredDouble = await restoreFile('tr-double');
    assert.equal(
      restoredDouble.virtualPath,
      '/notes/memo.txt',
      'Finding #20: restoreFile must strip all repeated .trashed-* suffixes'
    );
    assert.equal(restoredDouble.name, 'memo.txt');

    // 5. trash.ts: file-vs-folder collision at target path allocates (restored) name instead of colliding
    seedLocalFolder(1, '/collide/entry');
    seedManagedFile({
      id: 'tr-folder-collide',
      account: acc,
      virtualPath: '/collide/entry.trashed-1700000000010-xyz',
      content: 'file-vs-folder',
      isTrashed: true,
    });
    const restoredAvoidFolder = await restoreFile('tr-folder-collide');
    assert.equal(
      restoredAvoidFolder.virtualPath,
      '/collide/entry (restored)',
      'restoreFile must avoid colliding with an existing folder at target path'
    );

    // 6. trash.ts: parent directory occupied by an active file throws ItemConflictError
    seedManagedFile({
      id: 'active-parent-blocker',
      account: acc,
      virtualPath: '/blocked-parent',
      content: 'i am a file now',
    });
    seedManagedFile({
      id: 'tr-parent-collide',
      account: acc,
      virtualPath: '/blocked-parent/child.txt',
      content: 'child',
      isTrashed: true,
    });
    // Remove /blocked-parent folder row that seedManagedFile created for child.txt so only active file exists at /blocked-parent
    env.sqlite.prepare('DELETE FROM folders WHERE pool_id = 1 AND virtual_path = ?').run('/blocked-parent');

    await assert.rejects(
      () => restoreFile('tr-parent-collide'),
      (err: unknown) => err instanceof ItemConflictError
    );
  });
});
