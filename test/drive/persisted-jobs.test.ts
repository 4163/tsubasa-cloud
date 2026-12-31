import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { hc } from 'hono/client';
import type { AppType } from '../../src/server/app.js';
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
  let planAccountEvacuation: typeof import('../../src/server/drive/jobs/evacuatePlan.js').planAccountEvacuation;
  let startAccountEvacuation: typeof import('../../src/server/drive/jobs/accountEvacuate.js').startAccountEvacuation;
  let resumeAccountEvacuationJob: typeof import('../../src/server/drive/jobs/accountEvacuate.js').resumeAccountEvacuationJob;
  let cancelAccountEvacuationJob: typeof import('../../src/server/drive/jobs/accountEvacuate.js').cancelAccountEvacuationJob;
  let AccountHasActiveSharesError: typeof import('../../src/server/drive/jobs/accountEvacuate.js').AccountHasActiveSharesError;
  let planCrossPoolMove: typeof import('../../src/server/drive/jobs/crossPoolMovePlan.js').planCrossPoolMove;
  let startCrossPoolMove: typeof import('../../src/server/drive/jobs/crossPoolMove.js').startCrossPoolMove;
  let startCrossPoolCopy: typeof import('../../src/server/drive/jobs/crossPoolMove.js').startCrossPoolCopy;
  let resumeCrossPoolMoveJob: typeof import('../../src/server/drive/jobs/crossPoolMove.js').resumeCrossPoolMoveJob;
  let cancelCrossPoolMoveJob: typeof import('../../src/server/drive/jobs/crossPoolMove.js').cancelCrossPoolMoveJob;
  let getPoolRevision: typeof import('../../src/server/db/index.js').getPoolRevision;
  let planImportDrive: typeof import('../../src/server/drive/jobs/importDriveScan.js').planImportDrive;
  let ServerShuttingDownError: typeof import('../../src/server/drive/jobs/importDriveScan.js').ServerShuttingDownError;
  let startImportDrive: typeof import('../../src/server/drive/jobs/importDrive.js').startImportDrive;
  let pauseImportDriveJob: typeof import('../../src/server/drive/jobs/importDrive.js').pauseImportDriveJob;
  let resumeImportDriveJob: typeof import('../../src/server/drive/jobs/importDrive.js').resumeImportDriveJob;
  let cancelImportDriveJob: typeof import('../../src/server/drive/jobs/importDrive.js').cancelImportDriveJob;
  let quiesceTransferJobs: typeof import('../../src/server/drive/jobs/importDrive.js').quiesceTransferJobs;
  let isTransferAdmissionClosed: typeof import('../../src/server/drive/jobs/importDrive.js').isTransferAdmissionClosed;
  let openTransferAdmission: typeof import('../../src/server/drive/jobs/importDrive.js').openTransferAdmission;
  let recoverOrphanedTransferJobsOnStartup: typeof import('../../src/server/drive/jobs/recovery.js').recoverOrphanedTransferJobsOnStartup;
  let getSourceTokenCacheKey: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenCacheKey;
  let getSourceTokenPath: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenPath;
  let rebalanceFile: typeof import('../../src/server/drive/jobs/rebalance.js').rebalanceFile;
  let rebalanceFilesBatch: typeof import('../../src/server/drive/jobs/rebalance.js').rebalanceFilesBatch;
  let prepareRebalanceBatch: typeof import('../../src/server/drive/jobs/rebalance.js').prepareRebalanceBatch;
  let planAccountRebalance: typeof import('../../src/server/drive/jobs/rebalance.js').planAccountRebalance;
  let executeAutoRebalance: typeof import('../../src/server/drive/jobs/rebalance.js').executeAutoRebalance;
  let getActiveRebalanceAccountsSnapshot: typeof import('../../src/server/drive/jobs/rebalance.js').getActiveRebalanceAccountsSnapshot;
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
  let ItemNotFoundError: typeof import('../../src/server/drive/core/errors.js').ItemNotFoundError;
  let ImportDriveError: typeof import('../../src/server/drive/core/errors.js').ImportDriveError;
  let UploadJobStateError: typeof import('../../src/server/drive/core/errors.js').UploadJobStateError;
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
      evacPlanMod,
      evacMod,
      cpmPlanMod,
      cpmMod,
      importScanMod,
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
      dbMod,
    ] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/outbox/worker.js'),
      import('../../src/server/drive/jobs/evacuatePlan.js'),
      import('../../src/server/drive/jobs/accountEvacuate.js'),
      import('../../src/server/drive/jobs/crossPoolMovePlan.js'),
      import('../../src/server/drive/jobs/crossPoolMove.js'),
      import('../../src/server/drive/jobs/importDriveScan.js'),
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
      import('../../src/server/db/index.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    drainOutbox = outboxMod.drainOutbox;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
    startOutboxWorker = outboxMod.startOutboxWorker;
    planAccountEvacuation = evacPlanMod.planAccountEvacuation;
    startAccountEvacuation = evacMod.startAccountEvacuation;
    resumeAccountEvacuationJob = evacMod.resumeAccountEvacuationJob;
    cancelAccountEvacuationJob = evacMod.cancelAccountEvacuationJob;
    AccountHasActiveSharesError = evacMod.AccountHasActiveSharesError;
    planCrossPoolMove = cpmPlanMod.planCrossPoolMove;
    startCrossPoolMove = cpmMod.startCrossPoolMove;
    startCrossPoolCopy = cpmMod.startCrossPoolCopy;
    resumeCrossPoolMoveJob = cpmMod.resumeCrossPoolMoveJob;
    cancelCrossPoolMoveJob = cpmMod.cancelCrossPoolMoveJob;
    getPoolRevision = dbMod.getPoolRevision;
    planImportDrive = importScanMod.planImportDrive;
    ServerShuttingDownError = importScanMod.ServerShuttingDownError;
    startImportDrive = importMod.startImportDrive;
    pauseImportDriveJob = importMod.pauseImportDriveJob;
    resumeImportDriveJob = importMod.resumeImportDriveJob;
    cancelImportDriveJob = importMod.cancelImportDriveJob;
    quiesceTransferJobs = importMod.quiesceTransferJobs;
    isTransferAdmissionClosed = importMod.isTransferAdmissionClosed;
    openTransferAdmission = importMod.openTransferAdmission;
    recoverOrphanedTransferJobsOnStartup = recoveryMod.recoverOrphanedTransferJobsOnStartup;
    getSourceTokenCacheKey = sourceAuthMod.getSourceTokenCacheKey;
    getSourceTokenPath = sourceAuthMod.getSourceTokenPath;
    tryLoadCachedSourceDriveNonInteractive = sourceAuthMod.tryLoadCachedSourceDriveNonInteractive;
    rebalanceFile = rebalanceMod.rebalanceFile;
    rebalanceFilesBatch = rebalanceMod.rebalanceFilesBatch;
    prepareRebalanceBatch = rebalanceMod.prepareRebalanceBatch;
    planAccountRebalance = rebalanceMod.planAccountRebalance;
    executeAutoRebalance = rebalanceMod.executeAutoRebalance;
    getActiveRebalanceAccountsSnapshot = rebalanceMod.getActiveRebalanceAccountsSnapshot;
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
    ItemNotFoundError = errorsMod.ItemNotFoundError;
    ImportDriveError = errorsMod.ImportDriveError;
    UploadJobStateError = errorsMod.UploadJobStateError;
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

  async function runAtCopyBarrier<Job, Value>(driveFileId: string, options: {
    start: () => Promise<{ jobId: string | null }>;
    resume: (jobId: string, wait: boolean) => Promise<Job>;
    cancel: (jobId: string) => Promise<unknown>;
    whilePaused: (jobId: string) => Value | Promise<Value>;
  }) {
    const barrier = fakeDrive.addBarrier({
      method: 'POST', pathPrefix: `/drive/v3/files/${driveFileId}/copy`, once: true,
    });
    let worker: Promise<Job> | undefined;
    let value: Value;
    try {
      const { jobId } = await options.start();
      assert.ok(jobId);
      worker = options.resume(jobId, true);
      try {
        await Promise.race([
          fakeDrive.waitForBarrierHit(barrier, 5_000),
          worker.then(() => assert.fail(`Job ${jobId} ended before reaching the copy barrier`)),
        ]);
        value = await options.whilePaused(jobId);
      } catch (error) {
        await options.cancel(jobId);
        throw error;
      }
    } finally {
      fakeDrive.releaseBarrier(barrier);
      if (worker) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            worker,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Copy worker did not settle')), 5_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return { outcome: await worker, value };
  }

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


  it('accountEvacuate: evacuates files, enforces removeAfterEvacuate drain guard, and removes cleanly once drained', async () => {
    const src = registerAccount('evac-src', 'evac-src@example.com');
    const dst = registerAccount('evac-dst', 'evac-dst@example.com');

    const seeded = seedManagedFile({
      id: 'evac-file-1',
      account: src,
      virtualPath: '/docs/report.txt',
      content: 'evacuate me safely',
    });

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

    const { outcome } = await runAtCopyBarrier(f1.driveFileId, {
      start: () => startAccountEvacuation(src.accountId, { wait: false }),
      resume: resumeAccountEvacuationJob,
      cancel: cancelAccountEvacuationJob,
      whilePaused: async (jobId) => {
        const rootBeforeCancel = fakeDrive.getFile(src.tsubasaRootFolderId);
        assert.ok(
          rootBeforeCancel?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
          'folder-level temp share must exist before cancel'
        );
        await cancelAccountEvacuationJob(jobId);
        const rootDuringCancel = fakeDrive.getFile(src.tsubasaRootFolderId);
        assert.ok(
          rootDuringCancel?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
          'Finding #20: cancel must not revoke temp folder share while an active worker is copying'
        );
      },
    });
    assert.equal(outcome.status, 'cancelled');
    assert.ok(outcome.jobId);

    const rootAfterUnwind = fakeDrive.getFile(src.tsubasaRootFolderId);
    assert.equal(
      rootAfterUnwind?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false,
      'folder share must be revoked once active worker finishes'
    );
    const unrevoked = env.sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
      .get(outcome.jobId) as { cnt: number };
    assert.equal(unrevoked.cnt, 0);
  });

  it('accountEvacuate: Finding #19 concurrent workers enforce atomic capacity reservation against 512 MB reserve', async () => {
    const src = registerAccount('evac-cap-src', 'evac-cap-src@example.com', {
      quotaLimitBytes: QUOTA_15GB,
    });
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

    const res = await resumeAccountEvacuationJob(jobId, true);
    assert.equal(res.filesMoved, 1, 'exactly 1 file fits within 512 MiB usable headroom');
    assert.equal(res.failedItems, 1, 'second concurrent worker must be blocked by atomic capacity reservation');
    assert.equal(res.status, 'failed');

    const dstAcc = env.sqlite
      .prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?')
      .get(dst.accountId) as { quota_used_bytes: number };
    assert.equal(dstAcc.quota_used_bytes, 300 * MIB, 'target account must never breach 512 MiB reserve');
  });

  it('accountEvacuate: planAccountEvacuation and POST /evacuate/plan exclude receiver IDs and reject conflicting targetAccountId', async () => {
    const src = registerAccount('evac-excl-src', 'evac-excl-src@example.com');
    const excluded = registerAccount('evac-excl-skip', 'evac-excl-skip@example.com');
    const keep = registerAccount('evac-excl-keep', 'evac-excl-keep@example.com');

    seedManagedFile({
      id: 'excl-plan-src-file',
      account: src,
      virtualPath: '/shared/report.txt',
      content: 'planned evacuation payload',
    });
    seedManagedFile({
      id: 'excl-plan-affinity-file',
      account: excluded,
      virtualPath: '/shared/sibling.txt',
      content: 'folder affinity anchor on excluded receiver',
    });

    const directPlan = await planAccountEvacuation(src.accountId, {
      removeAfterEvacuate: true,
      excludeAccountIds: [excluded.accountId],
    });
    assert.equal(directPlan.canProceed, true);
    assert.equal(directPlan.blockedReason, null);
    assert.deepEqual(
      directPlan.targetAccountSummary.map((entry) => entry.accountId),
      [keep.accountId]
    );

    const app = env.createApp({ enableHttpLogger: false });

    const filteredRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ removeAfter: true, excludeAccountIds: [excluded.accountId] }),
    });
    assert.equal(filteredRes.status, 200);
    const filteredBody = (await filteredRes.json()) as {
      canProceed: boolean;
      targetAccountSummary: Array<{ accountId: string }>;
    };
    assert.equal(filteredBody.canProceed, true);
    assert.deepEqual(
      filteredBody.targetAccountSummary.map((entry) => entry.accountId),
      [keep.accountId]
    );

    const blockedRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        removeAfter: true,
        excludeAccountIds: [excluded.accountId, keep.accountId],
      }),
    });
    assert.equal(blockedRes.status, 200);
    const blockedBody = (await blockedRes.json()) as {
      canProceed: boolean;
      blockedReason: string | null;
      targetAccountSummary: Array<{ accountId: string }>;
    };
    assert.equal(blockedBody.canProceed, false);
    assert.ok(blockedBody.blockedReason);
    assert.deepEqual(blockedBody.targetAccountSummary, []);

    const conflictRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetAccountId: excluded.accountId,
        excludeAccountIds: [excluded.accountId],
      }),
    });
    assert.equal(conflictRes.status, 400);
    const conflictBody = (await conflictRes.json()) as { code?: string };
    assert.equal(conflictBody.code, 'VALIDATION_ERROR');
  });

  it('accountEvacuate: startAccountEvacuation and POST /evacuate never place files onto excluded accounts', async () => {
    const src = registerAccount('evac-exec-src', 'evac-exec-src@example.com');
    const excluded = registerAccount('evac-exec-skip', 'evac-exec-skip@example.com');
    const keep = registerAccount('evac-exec-keep', 'evac-exec-keep@example.com');

    seedManagedFile({
      id: 'excl-exec-src-file',
      account: src,
      virtualPath: '/batch/data.bin',
      content: 'bulk removal evacuation payload',
    });
    seedManagedFile({
      id: 'excl-exec-affinity-file',
      account: excluded,
      virtualPath: '/batch/anchor.bin',
      content: 'affinity anchor on excluded receiver',
    });

    const app = env.createApp({ enableHttpLogger: false });

    const conflictRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetAccountId: excluded.accountId,
        excludeAccountIds: [excluded.accountId],
        wait: true,
      }),
    });
    assert.equal(conflictRes.status, 400);

    await assert.rejects(
      startAccountEvacuation(src.accountId, {
        removeAfterEvacuate: true,
        wait: true,
        excludeAccountIds: [excluded.accountId, keep.accountId],
      }),
      InsufficientStorageError
    );

    const execRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        removeAfter: true,
        excludeAccountIds: [excluded.accountId],
        wait: true,
      }),
    });
    assert.equal(execRes.status, 200);
    const execBody = (await execRes.json()) as {
      status: string;
      removed: boolean;
      filesMoved: number;
      targetAccountSummary?: Array<{ accountId: string | null }>;
    };
    assert.equal(execBody.status, 'completed');
    assert.equal(execBody.removed, true);
    assert.equal(execBody.filesMoved, 1);
    assert.deepEqual(
      (execBody.targetAccountSummary ?? []).map((entry) => entry.accountId),
      [keep.accountId]
    );

    const movedRow = env.sqlite
      .prepare('SELECT account_id FROM files WHERE id = ?')
      .get('excl-exec-src-file') as { account_id: string };
    assert.equal(movedRow.account_id, keep.accountId);
    assert.equal(
      env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(src.accountId),
      undefined
    );
  });

  it('accountEvacuate: automatic receiver selection ignores enabled SQLite accounts missing OAuth credentials', async () => {
    const src = registerAccount('evac-unauth-src', 'evac-unauth-src@example.com');
    const unauth = registerAccount('evac-unauth-skip', 'evac-unauth-skip@example.com');
    const authDst = registerAccount('evac-unauth-dst', 'evac-unauth-dst@example.com');

    seedManagedFile({
      id: 'unauth-src-file',
      account: src,
      virtualPath: '/docs/guarded.txt',
      content: 'must skip unauthorized receiver',
    });
    seedManagedFile({
      id: 'unauth-affinity-file',
      account: unauth,
      virtualPath: '/docs/anchor.txt',
      content: 'folder affinity on revoked receiver',
    });

    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(path.join(oauthDir, `${unauth.accountId}.tokens.json`), { force: true });
    fs.rmSync(path.join(oauthDir, `${unauth.accountId}.json`), { force: true });
    authPool.scan();

    const plan = await planAccountEvacuation(src.accountId, { removeAfterEvacuate: true });
    assert.equal(plan.canProceed, true);
    assert.deepEqual(
      plan.targetAccountSummary.map((entry) => entry.accountId),
      [authDst.accountId]
    );

    const blockedPlan = await planAccountEvacuation(src.accountId, {
      removeAfterEvacuate: true,
      excludeAccountIds: [authDst.accountId],
    });
    assert.equal(blockedPlan.canProceed, false);
    assert.ok(blockedPlan.blockedReason);
    assert.deepEqual(blockedPlan.targetAccountSummary, []);

    const execRes = await startAccountEvacuation(src.accountId, {
      removeAfterEvacuate: true,
      wait: true,
    });
    assert.equal(execRes.status, 'completed');
    assert.equal(execRes.removed, true);
    const movedRow = env.sqlite
      .prepare('SELECT account_id FROM files WHERE id = ?')
      .get('unauth-src-file') as { account_id: string };
    assert.equal(movedRow.account_id, authDst.accountId);
  });

  it('accountEvacuate: DELETE query excludeAccountIds, empty synchronous evacuate removal, and persisted excludeAccountIds across restart/resume', async () => {
    const src = registerAccount('evac-del-src', 'evac-del-src@example.com');
    const excluded = registerAccount('evac-del-skip', 'evac-del-skip@example.com');
    const keep = registerAccount('evac-del-keep', 'evac-del-keep@example.com');
    const emptyAcc = registerAccount('evac-del-empty', 'evac-del-empty@example.com');

    seedManagedFile({
      id: 'del-excl-src-file',
      account: src,
      virtualPath: '/del/item.bin',
      content: 'delete query exclude payload',
    });
    seedManagedFile({
      id: 'del-excl-affinity-file',
      account: excluded,
      virtualPath: '/del/anchor.bin',
      content: 'affinity anchor on excluded receiver',
    });

    const app = env.createApp({ enableHttpLogger: false });

    const delRes = await app.request(
      `/api/accounts/${encodeURIComponent(src.accountId)}?wait=true&excludeAccountIds=${encodeURIComponent(`${excluded.accountId},${emptyAcc.accountId}`)}`,
      { method: 'DELETE' }
    );
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { removed: boolean; filesMoved: number };
    assert.equal(delBody.removed, true);
    assert.equal(delBody.filesMoved, 1);
    const movedRow = env.sqlite
      .prepare('SELECT account_id FROM files WHERE id = ?')
      .get('del-excl-src-file') as { account_id: string };
    assert.equal(movedRow.account_id, keep.accountId);

    const emptyEvacRes = await app.request(
      `/api/accounts/${encodeURIComponent(emptyAcc.accountId)}/evacuate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ removeAfter: true, excludeAccountIds: [excluded.accountId] }),
      }
    );
    assert.equal(emptyEvacRes.status, 200);
    const emptyEvacBody = (await emptyEvacRes.json()) as {
      status: string;
      removed: boolean;
      queued: boolean;
    };
    assert.equal(emptyEvacBody.status, 'completed');
    assert.equal(emptyEvacBody.removed, true);
    assert.equal(emptyEvacBody.queued, false);
    assert.equal(
      env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(emptyAcc.accountId),
      undefined
    );

    const resumeSrc = registerAccount('evac-res-src', 'evac-res-src@example.com');
    seedManagedFile({
      id: 'resume-excl-file',
      account: resumeSrc,
      virtualPath: '/res/payload.bin',
      content: 'persisted exclude metadata payload',
    });
    const started = await startAccountEvacuation(resumeSrc.accountId, {
      removeAfterEvacuate: false,
      wait: false,
      excludeAccountIds: [excluded.accountId],
    });
    assert.ok(started.jobId);
    await waitUntil(() => {
      const row = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(started.jobId) as { status: string } | undefined;
      return row?.status === 'completed';
    });
    const jobRow = env.sqlite
      .prepare('SELECT metadata_json FROM transfer_jobs WHERE id = ?')
      .get(started.jobId) as { metadata_json: string };
    const parsedMeta = JSON.parse(jobRow.metadata_json) as { excludeAccountIds?: string[] };
    assert.deepEqual(parsedMeta.excludeAccountIds, [excluded.accountId]);

    const crashedSrc = registerAccount('evac-crash-excl-src', 'evac-crash-excl-src@example.com');
    const crashedFile = seedManagedFile({
      id: 'crash-excl-file',
      account: crashedSrc,
      virtualPath: '/res/crash.bin',
      content: 'guard on resume after restart',
    });
    const crashedJobId = 'evac-crash-excl-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'account_evacuate', 'running', 1, ?, 'replace', 'copy', 1, ?, ?)`
      )
      .run(
        crashedJobId,
        crashedSrc.accountId,
        crashedFile.sizeBytes,
        JSON.stringify({
          sourceAccountId: crashedSrc.accountId,
          removeAfterEvacuate: false,
          excludeAccountIds: [excluded.accountId],
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id, virtual_path, file_name, size_bytes, expected_hash)
         VALUES ('crash-excl-item', ?, 'running', ?, ?, 'crash-excl-file', ?, '/res/crash.bin', 'crash.bin', ?, ?)`
      )
      .run(
        crashedJobId,
        crashedSrc.accountId,
        excluded.accountId,
        crashedFile.driveFileId,
        crashedFile.sizeBytes,
        crashedFile.hash
      );
    fakeDrive.clearRequests();
    await recoverOrphanedTransferJobsOnStartup();
    const resumed = await resumeAccountEvacuationJob(crashedJobId, true);
    assert.equal(resumed.status, 'failed');
    assert.equal(resumed.failedItems, 1);
    assert.match(resumed.lastError ?? '', /excluded/i);
    const permissionPosts = fakeDrive.getRequests({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${crashedSrc.tsubasaRootFolderId}/permissions`,
    });
    assert.equal(permissionPosts.length, 0);
    const shareRows = env.sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ?')
      .get(crashedJobId) as { cnt: number };
    assert.equal(shareRows.cnt, 0);
    const untouchedRow = env.sqlite
      .prepare('SELECT account_id FROM files WHERE id = ?')
      .get('crash-excl-file') as { account_id: string };
    assert.equal(untouchedRow.account_id, crashedSrc.accountId);
  });

  it('accountEvacuate: HTTP evacuation routes handle blank JSON, malformed JSON, missing Content-Type, and typed RPC calls', async () => {
    const src = registerAccount('evac-http-src', 'evac-http-src@example.com');
    const excluded = registerAccount('evac-http-excl', 'evac-http-excl@example.com');
    const target = registerAccount('evac-http-target', 'evac-http-target@example.com');
    const emptyAcc = registerAccount('evac-http-empty', 'evac-http-empty@example.com');

    seedManagedFile({
      id: 'evac-http-file',
      account: src,
      virtualPath: '/http/doc.txt',
      content: 'body parser regression payload',
    });

    const app = env.createApp({ enableHttpLogger: false });

    for (const suffix of ['evacuate/plan', 'evacuate'] as const) {
      const emptyBodyRes = await app.request(`/api/accounts/${encodeURIComponent(emptyAcc.accountId)}/${suffix}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '   ',
      });
      assert.equal(emptyBodyRes.status, 200, `blank JSON body on /${suffix}`);

      const malformedRes = await app.request(`/api/accounts/${encodeURIComponent(emptyAcc.accountId)}/${suffix}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"broken":',
      });
      assert.equal(malformedRes.status, 400, `malformed JSON on /${suffix}`);
      assert.match(malformedRes.headers.get('content-type') ?? '', /application\/json/i);
      const malformedBody = (await malformedRes.json()) as { error?: string; code?: string };
      assert.equal(malformedBody.code, 'VALIDATION_ERROR');
      assert.equal(malformedBody.error, 'Invalid JSON request body');
    }

    const noCtPlanRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate/plan`, {
      method: 'POST',
      body: JSON.stringify({
        removeAfter: false,
        keepEnabled: true,
        targetAccountId: target.accountId,
        excludeAccountIds: [excluded.accountId],
      }),
    });
    assert.equal(noCtPlanRes.status, 200);
    const noCtPlan = (await noCtPlanRes.json()) as {
      canProceed: boolean;
      willDisableSource: boolean;
      targetAccountSummary: Array<{ accountId: string }>;
    };
    assert.equal(noCtPlan.canProceed, true);
    assert.equal(noCtPlan.willDisableSource, false);
    assert.deepEqual(
      noCtPlan.targetAccountSummary.map((entry) => entry.accountId),
      [target.accountId]
    );

    const noCtExecRes = await app.request(`/api/accounts/${encodeURIComponent(src.accountId)}/evacuate`, {
      method: 'POST',
      body: JSON.stringify({
        removeAfter: false,
        keepEnabled: true,
        targetAccountId: target.accountId,
        excludeAccountIds: [excluded.accountId],
        wait: true,
      }),
    });
    assert.equal(noCtExecRes.status, 200);
    const noCtExec = (await noCtExecRes.json()) as {
      status: string;
      removed: boolean;
      filesMoved: number;
    };
    assert.equal(noCtExec.status, 'completed');
    assert.equal(noCtExec.removed, false);
    assert.equal(noCtExec.filesMoved, 1);
    const srcAfter = env.sqlite
      .prepare('SELECT is_disabled FROM accounts WHERE id = ?')
      .get(src.accountId) as { is_disabled: number };
    assert.equal(srcAfter.is_disabled, 0);
    const movedFile = env.sqlite
      .prepare('SELECT account_id FROM files WHERE id = ?')
      .get('evac-http-file') as { account_id: string };
    assert.equal(movedFile.account_id, target.accountId);

    const rpc = hc<AppType>('http://localhost', {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
    });
    const rpcPlanRes = await rpc.api.accounts[':id'].evacuate.plan.$post({
      param: { id: emptyAcc.accountId },
      json: { removeAfter: true, excludeAccountIds: [excluded.accountId] },
    });
    assert.equal(rpcPlanRes.status, 200);
    const rpcDelRes = await rpc.api.accounts[':id'].$delete({
      param: { id: emptyAcc.accountId },
    });
    assert.equal(rpcDelRes.status, 200);
    const rpcDelBody = await rpcDelRes.json();
    assert.equal('removed' in rpcDelBody && rpcDelBody.removed, true);
  });

  it('accountEvacuate: DELETE /api/accounts/:id credentialOnlyPoolId validation, preconditions, post-drain race guard, and clean removal', async () => {
    createPool(2, 'Pool Two', 'pool-two');
    const authAcc = registerAccount('cred-auth-acc', 'cred-auth-acc@example.com');
    const app = env.createApp({ enableHttpLogger: false });
    const oauthDir = path.join(env.homeDir, '.oauths');

    const seedUnauthCredential = (id: string, poolId?: number) => {
      fs.writeFileSync(
        path.join(oauthDir, `${id}.json`),
        JSON.stringify({
          installed: {
            client_id: `${id}-client`,
            client_secret: `${id}-secret`,
            redirect_uris: ['http://localhost:3001/api/auth/callback'],
          },
        }),
        'utf8'
      );
      authPool.scan();
      if (poolId !== undefined) {
        authPool.setPreferredPool(id, poolId);
      }
    };

    for (const invalidQuery of [
      '?credentialOnlyPoolId=',
      '?credentialOnlyPoolId=%20',
      '?credentialOnlyPoolId=0',
      '?credentialOnlyPoolId=-2',
      '?credentialOnlyPoolId=1.2',
      '?credentialOnlyPoolId=abc',
      '?credentialOnlyPoolId=9007199254740992',
      '?credentialOnlyPoolId=1&credentialOnlyPoolId=1',
    ]) {
      const badRes = await app.request(`/api/accounts/${encodeURIComponent(authAcc.accountId)}${invalidQuery}`, {
        method: 'DELETE',
      });
      assert.equal(badRes.status, 400, `Expected 400 for ${invalidQuery}`);
      const badBody = (await badRes.json()) as { error?: string; code?: string };
      assert.equal(badBody.code, 'VALIDATION_ERROR');
      assert.equal(badBody.error, 'credentialOnlyPoolId must be a positive integer');
    }

    const authMismatchRes = await app.request(
      `/api/accounts/${encodeURIComponent(authAcc.accountId)}?credentialOnlyPoolId=1`,
      { method: 'DELETE' }
    );
    assert.equal(authMismatchRes.status, 409);
    const authMismatchBody = (await authMismatchRes.json()) as { error?: string; code?: string };
    assert.equal(authMismatchBody.code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
    assert.equal(authMismatchBody.error, 'This account changed. Reopen the dialog to review it.');
    assert.ok(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(authAcc.accountId));

    const missingMismatchRes = await app.request('/api/accounts/missing-cred?credentialOnlyPoolId=1', {
      method: 'DELETE',
    });
    assert.equal(missingMismatchRes.status, 409);
    assert.equal(((await missingMismatchRes.json()) as { code?: string }).code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');

    seedUnauthCredential('cred-only-pool2', 2);
    const wrongPoolRes = await app.request('/api/accounts/cred-only-pool2?credentialOnlyPoolId=1', {
      method: 'DELETE',
    });
    assert.equal(wrongPoolRes.status, 409);
    assert.equal(((await wrongPoolRes.json()) as { code?: string }).code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
    assert.ok(authPool.getRecord('cred-only-pool2'));

    seedUnauthCredential('cred-with-trash', 1);
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state)
         VALUES ('cred-with-trash', 'cred-with-trash@example.com', 'Cred Trash', 1, 15000000000, 128, 'idle')`
      )
      .run();
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
         VALUES ('cred-trashed-file', 1, '/old.txt', 'old.txt', 128, 'text/plain', 'cred-with-trash', 'drv-cred-trash', 1)`
      )
      .run();

    const trashMismatchRes = await app.request('/api/accounts/cred-with-trash?credentialOnlyPoolId=1', {
      method: 'DELETE',
    });
    assert.equal(trashMismatchRes.status, 409);
    assert.equal(((await trashMismatchRes.json()) as { code?: string }).code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
    assert.ok(authPool.getRecord('cred-with-trash'));
    assert.ok(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get('cred-with-trash'));

    seedUnauthCredential('cred-db-empty', 1);
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state)
         VALUES ('cred-db-empty', 'cred-db-empty@example.com', 'Cred DB Empty', 1, 15000000000, 0, 'idle')`
      )
      .run();

    const rpc = hc<AppType>('http://localhost', {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
    });
    const okPool2Res = await rpc.api.accounts[':id'].$delete({
      param: { id: 'cred-only-pool2' },
      query: { excludeAccountIds: [authAcc.accountId], credentialOnlyPoolId: '2' },
    });
    assert.equal(okPool2Res.status, 200);
    const okPool2Body = await okPool2Res.json();
    assert.equal('removed' in okPool2Body && okPool2Body.removed, true);
    assert.equal(authPool.getRecord('cred-only-pool2'), undefined);
    assert.equal(fs.existsSync(path.join(oauthDir, 'cred-only-pool2.json')), false);

    const okDbEmptyRes = await app.request('/api/accounts/cred-db-empty?credentialOnlyPoolId=1', {
      method: 'DELETE',
    });
    assert.equal(okDbEmptyRes.status, 200);
    assert.equal(((await okDbEmptyRes.json()) as { removed: boolean }).removed, true);
    assert.equal(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get('cred-db-empty'), undefined);
    assert.equal(authPool.getRecord('cred-db-empty'), undefined);

    seedUnauthCredential('cred-race-drain', 1);
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state)
         VALUES ('cred-race-drain', 'cred-race-drain@example.com', 'Cred Race', 1, 15000000000, 0, 'idle')`
      )
      .run();
    env.sqlite
      .prepare(
        `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status)
         VALUES ('race-outbox-1', 'cred-race-drain', 1, 'file_delete', '{}', 'pending')`
      )
      .run();

    stopOutboxWorker();
    try {
      const deleteRacePromise = app.request('/api/accounts/cred-race-drain?credentialOnlyPoolId=1', {
        method: 'DELETE',
      });
      env.sqlite
        .prepare('UPDATE accounts SET pool_id = 2 WHERE id = ?')
        .run('cred-race-drain');
      env.sqlite.prepare('DELETE FROM drive_outbox WHERE id = ?').run('race-outbox-1');
      const raceRes = await deleteRacePromise;
      assert.equal(raceRes.status, 409);
      assert.equal(((await raceRes.json()) as { code?: string }).code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
      assert.ok(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get('cred-race-drain'));
      assert.ok(authPool.getRecord('cred-race-drain'));
    } finally {
      startOutboxWorker();
    }

    const omittedQueryRes = await app.request(`/api/accounts/${encodeURIComponent(authAcc.accountId)}?wait=true`, {
      method: 'DELETE',
    });
    assert.equal(omittedQueryRes.status, 200);
    assert.equal(((await omittedQueryRes.json()) as { removed: boolean }).removed, true);
    assert.equal(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(authAcc.accountId), undefined);
  });


  it('cross-pool copy preserves source files, empty folders and quota through conflicts and overwrite', async () => {
    createPool(2, 'Archive', 'archive');
    const src = registerAccount('copy-src', 'copy-src@example.com');
    const dst = registerAccount('copy-dst', 'copy-dst@example.com', { poolId: 2 });
    const source = seedManagedFile({ id: 'original', account: src, virtualPath: '/tree/a.txt', content: 'original' });
    seedLocalFolder(1, '/tree/empty');
    const sourceFiles = () => env.sqlite.prepare('SELECT * FROM files WHERE pool_id = 1').all();
    const sourceFolders = () => env.sqlite.prepare('SELECT * FROM folders WHERE pool_id = 1 ORDER BY id').all();
    const beforeFiles = sourceFiles();
    const beforeFolders = sourceFolders();
    const quota = env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').pluck();
    const app = env.createApp({ enableHttpLogger: false });
    const request = (suffix: string, conflictMode = 'reject') => app.request(`/api/transfers/cross-pool-copy${suffix}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePoolId: 1, destPoolId: 2, items: [{ path: '/tree' }], destPath: '/archive', conflictMode, wait: true,
      }),
    });
    const plan = await request('/plan');
    assert.equal(plan.status, 200);
    const preview = await plan.json() as { resolvedItems: Array<{ action: string; destPath: string }> };
    assert.equal(preview.resolvedItems[0].action, 'copy');
    assert.equal(preview.resolvedItems[0].destPath, '/archive/a.txt');
    assert.deepEqual(env.sqlite.prepare('SELECT id FROM transfer_jobs').all(), []);
    assert.equal((await request('', 'invalid')).status, 400);
    const response = await request('');
    assert.equal(response.status, 200);
    const result = await response.json() as { status: string; jobId: string };
    assert.equal(result.status, 'completed');
    const item = env.sqlite.prepare(
      `SELECT i.id, i.dest_drive_file_id AS remoteId FROM transfer_job_items i JOIN transfer_jobs j ON j.id = i.job_id
       WHERE j.id = ? AND j.kind = 'cross_pool_copy' AND i.source_file_id = 'original'`
    ).get(result.jobId) as { id: string; remoteId: string };
    assert.ok(item);
    assert.notEqual(item.id, 'original');
    assert.notEqual(item.remoteId, source.driveFileId);
    assert.equal(fakeDrive.getFile(item.remoteId)?.appProperties.tsubasa_virtual_id, item.id);
    assert.equal(fakeDrive.getFile(item.remoteId)?.content.toString(), 'original');
    assert.deepEqual(env.sqlite.prepare('SELECT id, hash, virtual_path FROM files WHERE pool_id = 2').get(),
      { id: item.id, hash: source.hash, virtual_path: '/archive/a.txt' });
    assert.ok(env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 2 AND virtual_path = '/archive/empty'").get());
    assert.equal(quota.get(dst.accountId), source.sizeBytes);
    assert.equal((await request('')).status, 409);
    const skipped = await request('', 'skip');
    assert.equal((await skipped.json() as { skippedItems: number }).skippedItems, 1);
    const overwritten = await request('', 'overwrite');
    assert.equal((await overwritten.json() as { status: string }).status, 'completed');
    assert.equal(env.sqlite.prepare('SELECT id FROM files WHERE id = ?').get(item.id), undefined);
    assert.equal(quota.get(dst.accountId), source.sizeBytes);
    const kept = await request('', 'keep_both');
    assert.equal((await kept.json() as { status: string }).status, 'completed');
    assert.deepEqual(env.sqlite.prepare('SELECT virtual_path FROM files WHERE pool_id = 2 ORDER BY virtual_path').pluck().all(),
      ['/archive/a (1).txt', '/archive/a.txt']);
    assert.equal(quota.get(dst.accountId), 2 * source.sizeBytes);
    assert.equal(quota.get(src.accountId), source.sizeBytes);
    assert.deepEqual(sourceFiles(), beforeFiles);
    assert.deepEqual(sourceFolders(), beforeFolders);
    assert.equal(fakeDrive.getFile(source.driveFileId)?.trashed, false);
    assert.deepEqual(env.sqlite.prepare('SELECT op_type FROM drive_outbox WHERE pool_id = 1').all(), []);
    assert.equal(env.sqlite.prepare("SELECT SUM(byte_count) FROM transfer_logs WHERE account_id = ? AND transfer_type = 'upload'")
      .pluck().get(dst.accountId), 3 * source.sizeBytes);
  });

  it('cross-pool copy recovers by destination UUID and resumes without a second copy or quota charge', async () => {
    createPool(2, 'Archive', 'archive');
    const src = registerAccount('adopt-src', 'adopt-src@example.com');
    const dst = registerAccount('adopt-dst', 'adopt-dst@example.com', { poolId: 2 });
    const source = seedManagedFile({ id: 'original', account: src, virtualPath: '/source.txt', content: 'recover' });
    const itemId = crypto.randomUUID();
    const remote = fakeDrive.seedFile(dst.email, {
      name: 'copied.txt', parents: [dst.tsubasaRootFolderId], content: 'recover',
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: itemId },
    });
    env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, mode, total_items, total_bytes)
      VALUES ('adopt', 'cross_pool_copy', 'running', 2, 1, 'copy', 1, ?)`).run(source.sizeBytes);
    env.sqlite.prepare(`INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id,
      source_file_id, source_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, attempts)
      VALUES (?, 'adopt', 'running', ?, ?, 'original', ?, '/copied.txt', 'copied.txt', ?, ?, 1)`)
      .run(itemId, src.accountId, dst.accountId, source.driveFileId, source.sizeBytes, source.hash);
    await recoverOrphanedTransferJobsOnStartup();
    assert.deepEqual(env.sqlite.prepare("SELECT status, pause_reason FROM transfer_jobs WHERE id = 'adopt'").get(),
      { status: 'paused', pause_reason: 'SERVER_RESTART_RECOVERY' });
    const app = env.createApp({ enableHttpLogger: false });
    fakeDrive.clearRequests();
    for (const attempt of [1, 2]) {
      const response = await app.request('/api/jobs/adopt/resume', { method: 'POST', body: JSON.stringify({ wait: true }) });
      assert.equal(response.status, 200);
      const result = await response.json() as { status: string; completedItems: number };
      assert.equal(result.status, 'completed', `resume attempt ${attempt}`);
      assert.equal(result.completedItems, 1);
    }
    assert.deepEqual(fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')), []);
    assert.deepEqual(env.sqlite.prepare('SELECT id, drive_file_id FROM files ORDER BY pool_id').all(), [
      { id: 'original', drive_file_id: source.driveFileId }, { id: itemId, drive_file_id: remote.id },
    ]);
    assert.equal(env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').pluck().get(dst.accountId), source.sizeBytes);
    assert.equal(env.sqlite.prepare('SELECT SUM(byte_count) FROM transfer_logs WHERE account_id = ?').pluck().get(dst.accountId), source.sizeBytes);
  });

  it('cross-pool copy retries failed items and cancels active jobs without deleting the source', async () => {
    createPool(2, 'Archive', 'archive');
    const src = registerAccount('retry-src', 'retry-src@example.com');
    const dst = registerAccount('retry-dst', 'retry-dst@example.com', { poolId: 2 });
    const source = seedManagedFile({ id: 'original', account: src, virtualPath: '/one.txt', content: 'keep' });
    const app = env.createApp({ enableHttpLogger: false });
    const start = async (destPath: string) => {
      const response = await app.request('/api/transfers/cross-pool-copy', {
        method: 'POST',
        body: JSON.stringify({ sourcePoolId: 1, destPoolId: 2, items: [{ id: 'original' }], destPath, wait: false }),
      });
      assert.equal(response.status, 202);
      return await response.json() as { jobId: string };
    };
    const { outcome: failed } = await runAtCopyBarrier(source.driveFileId, {
      start: () => start('/retry.txt'),
      resume: resumeCrossPoolMoveJob,
      cancel: cancelCrossPoolMoveJob,
      whilePaused: () => {
        env.sqlite.prepare("UPDATE files SET virtual_path = '/renamed.txt', name = 'renamed.txt' WHERE id = 'original'").run();
      },
    });
    assert.equal(failed.status, 'failed');
    assert.match(failed.lastError ?? '', /source file changed/i);
    const itemId = env.sqlite.prepare('SELECT id FROM transfer_job_items WHERE job_id = ?').pluck().get(failed.jobId);
    assert.equal(fakeDrive.getState().files.some((f) => f.ownerEmail === dst.email && f.name === 'retry.txt'), false);
    env.sqlite.prepare(`INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
      VALUES ('cap', ?, 'upload', ?, ?)`).run(dst.accountId, DAILY_CAP_750GB, Date.now());
    assert.equal((await resumeCrossPoolMoveJob(failed.jobId, true)).status, 'failed');
    env.sqlite.prepare("DELETE FROM transfer_logs WHERE id = 'cap'").run();
    const retried = await resumeCrossPoolMoveJob(failed.jobId, true);
    assert.equal(retried.status, 'completed');
    assert.equal(retried.failedItems, 0);
    assert.deepEqual(env.sqlite.prepare("SELECT id FROM files WHERE pool_id = 2 AND virtual_path = '/retry.txt'").get(), { id: itemId });
    const { outcome: cancelled } = await runAtCopyBarrier(source.driveFileId, {
      start: () => start('/cancel.txt'),
      resume: resumeCrossPoolMoveJob,
      cancel: cancelCrossPoolMoveJob,
      whilePaused: async (jobId) => {
        const response = await app.request(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
        assert.equal(response.status, 200);
        assert.ok(fakeDrive.getFile(src.tsubasaRootFolderId)?.permissions.some((p) => p.emailAddress === dst.email));
      },
    });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.permissions.some((p) => p.emailAddress === dst.email), false);
    assert.equal(fakeDrive.getFile(source.driveFileId)?.trashed, false);
    assert.deepEqual(env.sqlite.prepare('SELECT id, virtual_path FROM files WHERE pool_id = 1').all(),
      [{ id: 'original', virtual_path: '/renamed.txt' }]);
    assert.deepEqual(env.sqlite.prepare('SELECT op_type FROM drive_outbox WHERE pool_id = 1').all(), []);
  });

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
    const fault = fakeDrive.addFault({
      method: 'DELETE', pathPrefix: '/drive/v3/files/', account: dst.email, status: 403, reason: 'forbidden',
    });
    stopOutboxWorker();
    try {
      const { outcome: result } = await runAtCopyBarrier(source.driveFileId, {
        start: () => startCrossPoolMove({
          sourcePoolId: 1, destPoolId: 2, items: [{ kind: 'file', id: 'stale' }],
          destDir: '/', conflictMode: 'overwrite', wait: false,
        }),
        resume: resumeCrossPoolMoveJob,
        cancel: cancelCrossPoolMoveJob,
        whilePaused: () => {
          env.sqlite.prepare("UPDATE files SET virtual_path = '/new.txt', name = 'new.txt' WHERE id = 'stale'").run();
        },
      });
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

    const { outcome: skipOutcome, value: concurrentExisting } = await runAtCopyBarrier(f1.driveFileId, {
      start: () => startCrossPoolMove({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'cpm-race-1' }],
        destDir: '/dest',
        conflictMode: 'skip',
        wait: false,
      }),
      resume: resumeCrossPoolMoveJob,
      cancel: cancelCrossPoolMoveJob,
      whilePaused: () => seedManagedFile({
        id: 'cpm-concurrent-winner',
        account: dst,
        virtualPath: '/dest/race.txt',
        content: 'concurrently-created',
        poolId: 2,
      }),
    });
    assert.equal(skipOutcome.status, 'completed');
    assert.equal(skipOutcome.skippedItems, 1);
    assert.deepEqual(env.sqlite.prepare('SELECT byte_count FROM transfer_logs WHERE account_id = ?')
      .all(dst.accountId), [{ byte_count: f1.sizeBytes }]);

    const destRow = env.sqlite
      .prepare('SELECT id, drive_file_id FROM files WHERE pool_id = 2 AND virtual_path = ?')
      .get('/dest/race.txt') as { id: string; drive_file_id: string };
    assert.equal(destRow.id, 'cpm-concurrent-winner');
    assert.equal(destRow.drive_file_id, concurrentExisting.driveFileId);
    assert.ok(fakeDrive.getFile(f1.driveFileId), 'source file must remain untouched when skipped');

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
    const { outcome } = await runAtCopyBarrier(f3.driveFileId, {
      start: () => startCrossPoolMove({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [
          { kind: 'file', id: 'cpm-cancel-3' },
          { kind: 'file', id: 'cpm-cancel-4' },
        ],
        destDir: '/cancel-dest',
        conflictMode: 'reject',
        wait: false,
      }),
      resume: resumeCrossPoolMoveJob,
      cancel: cancelCrossPoolMoveJob,
      whilePaused: async (jobId) => {
        await cancelCrossPoolMoveJob(jobId);
        assert.ok(
          fakeDrive
            .getFile(src.tsubasaRootFolderId)
            ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
          'Finding #20: crossPoolMove cancel must keep folder share active until in-flight worker unwinds'
        );
      },
    });
    assert.equal(outcome.status, 'cancelled');
    assert.equal(
      fakeDrive
        .getFile(src.tsubasaRootFolderId)
        ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false
    );
  });


  it('importDrive: folder copy, My Drive root-split strategy, and strict copy-mode policy denial', async () => {
    const dst = registerAccount('imp-dst', 'imp-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('external-src@example.com');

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

    assert.equal(
      fakeDrive
        .getFile(subFolder.id)
        ?.permissions.some((p) => p.type === 'user' && p.emailAddress === dst.email),
      false,
      'external folder share must be revoked on import completion'
    );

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
      reason: 'cannotShare',
      message: 'writersCanShare is false',
    });

    fakeDrive.clearRequests();
    const deniedCopyRes = await startImportDrive({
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

    assert.equal(deniedCopyRes.status, 'failed');
    assert.equal(deniedCopyRes.errorCode, 'STREAM_FALLBACK_REQUIRED');
    assert.match(deniedCopyRes.lastError ?? '', /--mode stream/i);
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', account: ext.handle.email }).filter((r) => r.query.alt === 'media').length,
      0,
      'copy mode must never silently stream when sharing is denied by policy'
    );

    const explicitStreamRes = await startImportDrive({
      folderIdOrUrl: lockedFolder.id,
      destPath: '/fallback-stream',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'stream',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(explicitStreamRes.status, 'completed');
    assert.equal(explicitStreamRes.completedItems, 1);
    const streamItem = env.sqlite
      .prepare('SELECT transfer_mode FROM transfer_job_items WHERE job_id = ?')
      .get(explicitStreamRes.jobId) as { transfer_mode: string };
    assert.equal(streamItem.transfer_mode, 'stream');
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

    env.sqlite
      .prepare(
        `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
         VALUES ('cap-seed', ?, 'upload', ?, ?)`
      )
      .run(dst.accountId, DAILY_CAP_750GB - 150, Date.now());

    fakeDrive.clearRequests();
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
    assert.equal(pausedRes.errorCode, 'DAILY_TRANSFER_CAP');
    assert.equal(pausedRes.completedItems, 0, 'UX-1: unpackable batch must pause before starting transfers');
    assert.equal(
      fakeDrive.getRequests({ method: 'POST', pathPrefix: `/drive/v3/files/${srcFolder.id}/permissions` }).length,
      0,
      'UX-1: unpackable batch must not create Drive shares'
    );

    env.sqlite.prepare('DELETE FROM transfer_logs WHERE id = ?').run('cap-seed');
    const resumed = await resumeImportDriveJob(pausedRes.jobId, true);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.completedItems, 2);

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


  it('rebalance: Finding #17/#19 verifies copy MD5/size, cleans up corrupt copies, reserves capacity atomically, and commits durable source delete', async () => {
    const src = registerAccount('reb-src', 'reb-src@example.com');
    const dst = registerAccount('reb-dst', 'reb-dst@example.com', { quotaLimitBytes: 1 * GIB });

    const f1 = seedManagedFile({
      id: 'reb-file-1',
      account: src,
      virtualPath: '/reb/data.bin',
      content: 'rebalance-integrity-check',
    });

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

    const bigFile = seedManagedFile({
      id: 'reb-big',
      account: src,
      virtualPath: '/reb/big.bin',
      content: 'big-payload',
      sizeOverride: 400 * MIB,
    });
    const prepared = await prepareRebalanceBatch(['reb-big'], dst.accountId);
    try {
      assert.throws(
        () => {
          env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(src.accountId);
          selectAndReservePlacementForFile({ virtualPath: '/other.bin', sizeBytes: 200 * MIB }, Date.now(), 1);
        },
        (err: unknown) => err instanceof InsufficientStorageError
      );
      env.sqlite.prepare('UPDATE accounts SET is_disabled = 0 WHERE id = ?').run(src.accountId);
    } finally {
      prepared.release();
    }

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

  it('planAccountRebalance & executeAutoRebalance: enforces usable-limit boundary, descending size selection, headroom + 24h transfer filtering, and multi-target grouping', async () => {
    await assert.rejects(
      () => planAccountRebalance('missing-reb-acc'),
      /Account missing-reb-acc not found/
    );
    await assert.rejects(
      () => executeAutoRebalance('missing-reb-acc'),
      /Source account missing-reb-acc not found/
    );

    const exactBoundary = registerAccount('auto-boundary', 'auto-boundary@example.com', {
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 512 * MIB,
    });
    assert.equal(await planAccountRebalance(exactBoundary.accountId), null);
    assert.deepEqual(await executeAutoRebalance(exactBoundary.accountId), []);

    const emptyOver = registerAccount('auto-empty-over', 'auto-empty-over@example.com', {
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 600 * MIB,
    });
    const emptyPlan = await planAccountRebalance(emptyOver.accountId);
    assert.ok(emptyPlan);
    assert.equal(emptyPlan.excessBytes, 88 * MIB);
    assert.deepEqual(emptyPlan.candidateFiles, []);
    assert.deepEqual(await executeAutoRebalance(emptyOver.accountId), []);

    createPool(2, 'RebalancePool2', 'rebalance-pool-2');
    const src = registerAccount('auto-src', 'auto-src@example.com', {
      poolId: 1,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 50 * MIB,
    });
    const dstOtherPool = registerAccount('auto-dst-pool2', 'auto-dst-pool2@example.com', {
      poolId: 2,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });
    const dstDisabled = registerAccount('auto-dst-disabled', 'auto-dst-disabled@example.com', {
      poolId: 1,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });
    env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(dstDisabled.accountId);

    const dstDailyCapped = registerAccount('auto-dst-daily', 'auto-dst-daily@example.com', {
      poolId: 1,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
         VALUES ('auto-daily-cap', ?, 'upload', ?, ?)`
      )
      .run(dstDailyCapped.accountId, DAILY_CAP_750GB - 50 * MIB, Date.now());

    const dstA = registerAccount('auto-dst-a', 'auto-dst-a@example.com', {
      poolId: 1,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 292 * MIB,
    });
    const dstB = registerAccount('auto-dst-b', 'auto-dst-b@example.com', {
      poolId: 1,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 352 * MIB,
    });

    const fTiny = seedManagedFile({
      id: 'auto-f-tiny',
      account: src,
      virtualPath: '/auto/tiny.bin',
      content: 'tiny-payload',
      sizeOverride: 20 * MIB,
    });
    const fC = seedManagedFile({
      id: 'auto-f-c',
      account: src,
      virtualPath: '/auto/c.bin',
      content: 'c-payload',
      sizeOverride: 60 * MIB,
    });
    const fB = seedManagedFile({
      id: 'auto-f-b',
      account: src,
      virtualPath: '/auto/b.bin',
      content: 'b-payload',
      sizeOverride: 120 * MIB,
    });
    const fA = seedManagedFile({
      id: 'auto-f-a',
      account: src,
      virtualPath: '/auto/a.bin',
      content: 'a-payload',
      sizeOverride: 150 * MIB,
    });
    const fHuge = seedManagedFile({
      id: 'auto-f-huge',
      account: src,
      virtualPath: '/auto/huge.bin',
      content: 'huge-payload',
      sizeOverride: 400 * MIB,
    });

    const plan = await planAccountRebalance(src.accountId);
    assert.ok(plan);
    assert.equal(plan.sourceAccountId, src.accountId);
    assert.equal(plan.excessBytes, 288 * MIB);
    assert.deepEqual(
      plan.candidateFiles.map((f) => f.id),
      ['auto-f-huge', 'auto-f-a', 'auto-f-b', 'auto-f-c', 'auto-f-tiny']
    );

    const moved = await executeAutoRebalance(src.accountId);
    assert.equal(moved.length, 3);
    const movedById = new Map(moved.map((r) => [r.fileId, r]));
    assert.equal(movedById.get('auto-f-a')?.targetAccountId, dstA.accountId);
    assert.equal(movedById.get('auto-f-c')?.targetAccountId, dstA.accountId);
    assert.equal(movedById.get('auto-f-b')?.targetAccountId, dstB.accountId);
    assert.equal(movedById.get('auto-f-a')?.bytesMoved, 150 * MIB);
    assert.equal(movedById.get('auto-f-c')?.bytesMoved, 60 * MIB);
    assert.equal(movedById.get('auto-f-b')?.bytesMoved, 120 * MIB);

    const fileRows = new Map(
      (
        env.sqlite
          .prepare('SELECT id, account_id, drive_file_id FROM files WHERE id LIKE ?')
          .all('auto-f-%') as Array<{ id: string; account_id: string; drive_file_id: string }>
      ).map((row) => [row.id, row])
    );
    assert.equal(fileRows.get('auto-f-a')?.account_id, dstA.accountId);
    assert.equal(fileRows.get('auto-f-c')?.account_id, dstA.accountId);
    assert.equal(fileRows.get('auto-f-b')?.account_id, dstB.accountId);
    assert.equal(fileRows.get('auto-f-huge')?.account_id, src.accountId);
    assert.equal(fileRows.get('auto-f-tiny')?.account_id, src.accountId);
    assert.equal(fileRows.get('auto-f-a')?.drive_file_id, movedById.get('auto-f-a')?.newDriveFileId);
    assert.equal(fileRows.get('auto-f-c')?.drive_file_id, movedById.get('auto-f-c')?.newDriveFileId);
    assert.equal(fileRows.get('auto-f-b')?.drive_file_id, movedById.get('auto-f-b')?.newDriveFileId);

    const readQuota = (id: string) =>
      (env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').get(id) as { quota_used_bytes: number })
        .quota_used_bytes;
    assert.equal(readQuota(src.accountId), 470 * MIB);
    assert.equal(readQuota(dstA.accountId), 502 * MIB);
    assert.equal(readQuota(dstB.accountId), 472 * MIB);
    assert.equal(readQuota(dstDailyCapped.accountId), 0);
    assert.equal(readQuota(dstDisabled.accountId), 0);
    assert.equal(readQuota(dstOtherPool.accountId), 0);
    assert.equal(await planAccountRebalance(src.accountId), null);

    assert.equal(fakeDrive.getFile(fA.driveFileId), undefined);
    assert.equal(fakeDrive.getFile(fB.driveFileId), undefined);
    assert.equal(fakeDrive.getFile(fC.driveFileId), undefined);
    assert.ok(fakeDrive.getFile(fHuge.driveFileId));
    assert.ok(fakeDrive.getFile(fTiny.driveFileId));
    assert.ok(fakeDrive.getFile(movedById.get('auto-f-a')!.newDriveFileId));
    assert.ok(fakeDrive.getFile(movedById.get('auto-f-b')!.newDriveFileId));
    assert.ok(fakeDrive.getFile(movedById.get('auto-f-c')!.newDriveFileId));
    assert.deepEqual(getActiveRebalanceAccountsSnapshot(), []);
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
  });

  it('executeAutoRebalance: propagates single target error directly, wraps multi-target failures in AggregateError, and cleans up failed copies and locks', async () => {
    const singleSrc = registerAccount('auto-err1-src', 'auto-err1-src@example.com', {
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 400 * MIB,
    });
    const singleDst = registerAccount('auto-err1-dst', 'auto-err1-dst@example.com', {
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 0,
    });
    const singleFile = seedManagedFile({
      id: 'auto-err1-f',
      account: singleSrc,
      virtualPath: '/err1/bad.bin',
      content: 'single-target-corrupt',
      sizeOverride: 200 * MIB,
    });
    fakeDrive.mutateFile(singleSrc.email, singleFile.driveFileId, {
      md5Checksum: '00000000000000000000000000000000',
    });

    await assert.rejects(
      () => executeAutoRebalance(singleSrc.accountId),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof AggregateError) &&
        /verification failed/i.test(err.message)
    );

    const nonFolderFilesFor = (email: string) =>
      fakeDrive
        .getState()
        .files.filter(
          (f) => f.ownerEmail === email && f.mimeType !== 'application/vnd.google-apps.folder' && !f.trashed
        );
    assert.equal(nonFolderFilesFor(singleDst.email).length, 0);
    assert.equal(
      (env.sqlite.prepare('SELECT account_id FROM files WHERE id = ?').get('auto-err1-f') as { account_id: string })
        .account_id,
      singleSrc.accountId
    );
    assert.deepEqual(getActiveRebalanceAccountsSnapshot(), []);
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});

    createPool(3, 'RebalanceErrPool', 'rebalance-err-pool');
    const aggSrc = registerAccount('auto-agg-src', 'auto-agg-src@example.com', {
      poolId: 3,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 420 * MIB,
    });
    const aggDst1 = registerAccount('auto-agg-dst1', 'auto-agg-dst1@example.com', {
      poolId: 3,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 312 * MIB,
    });
    const aggDst2 = registerAccount('auto-agg-dst2', 'auto-agg-dst2@example.com', {
      poolId: 3,
      quotaLimitBytes: 1 * GIB,
      quotaUsedBytes: 332 * MIB,
    });

    const aggF1 = seedManagedFile({
      id: 'auto-agg-f1',
      account: aggSrc,
      poolId: 3,
      virtualPath: '/agg/one.bin',
      content: 'agg-corrupt-one',
      sizeOverride: 150 * MIB,
    });
    const aggF2 = seedManagedFile({
      id: 'auto-agg-f2',
      account: aggSrc,
      poolId: 3,
      virtualPath: '/agg/two.bin',
      content: 'agg-fault-two',
      sizeOverride: 120 * MIB,
    });

    fakeDrive.mutateFile(aggSrc.email, aggF1.driveFileId, {
      md5Checksum: '11111111111111111111111111111111',
    });
    const copyFaultId = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${aggF2.driveFileId}/copy`,
      account: aggDst2.email,
      status: 403,
      reason: 'forbidden',
      message: 'target2 copy forbidden',
    });

    try {
      await assert.rejects(
        () => executeAutoRebalance(aggSrc.accountId),
        (err: unknown) => {
          if (!(err instanceof AggregateError)) return false;
          if (!/Auto-rebalance failed for 2 target account\(s\)/.test(err.message)) return false;
          if (err.errors.length !== 2) return false;
          const messages = err.errors.map((e) => (e instanceof Error ? e.message : String(e)));
          return (
            messages.some((m) => /verification failed/i.test(m)) &&
            messages.some((m) => /target2 copy forbidden/i.test(m))
          );
        }
      );
    } finally {
      fakeDrive.removeFault(copyFaultId);
    }

    assert.equal(nonFolderFilesFor(aggDst1.email).length, 0);
    assert.equal(nonFolderFilesFor(aggDst2.email).length, 0);
    assert.deepEqual(
      env.sqlite
        .prepare('SELECT id, account_id FROM files WHERE id IN (?, ?) ORDER BY id')
        .all('auto-agg-f1', 'auto-agg-f2'),
      [
        { id: 'auto-agg-f1', account_id: aggSrc.accountId },
        { id: 'auto-agg-f2', account_id: aggSrc.accountId },
      ]
    );
    assert.deepEqual(getActiveRebalanceAccountsSnapshot(), []);
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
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

    const sharePoolId = ensureSharePoolExistsInDb();
    assert.equal(
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM files WHERE pool_id = ?').get(sharePoolId) as { cnt: number }).cnt,
      0
    );
    assert.equal(
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM share_links WHERE pool_id = ?').get(sharePoolId) as { cnt: number }).cnt,
      0
    );

    const donorAcc = env.sqlite
      .prepare('SELECT pool_id FROM accounts WHERE id = ?')
      .get(emptyPool1Acc.accountId) as { pool_id: number };
    assert.equal(donorAcc.pool_id, 1, 'switched account must revert to its original pool on share rollback');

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

    const recovery = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(recovery.recoveredJobs, 2, 'must recover both kind=upload and kind=import_drive running jobs');
    assert.equal(recovery.revokedShares, 3, 'must revoke internal share + external share + leaked crossAccountCopy temp perm');
    assert.equal(recovery.failedShareRevocations, 0);

    const recoveredUploadJob = env.sqlite
      .prepare('SELECT status, pause_reason, transferred_bytes FROM transfer_jobs WHERE id = ?')
      .get(initRes.jobId) as { status: string; pause_reason: string; transferred_bytes: number };
    assert.equal(recoveredUploadJob.status, 'paused');
    assert.equal(recoveredUploadJob.pause_reason, 'SERVER_RESTART_RECOVERY');
    assert.equal(recoveredUploadJob.transferred_bytes, chunkBytes, 'upload recovery must preserve transferred_bytes');

    const probed = await probeOrResumeUploadJob(initRes.jobId);
    assert.equal(probed.status, 'running');
    assert.equal(probed.offsetBytes, chunkBytes);
    const cancelled = await cancelUploadJob(initRes.jobId);
    assert.equal(cancelled.status, 'cancelled');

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

    fakeDrive.mutateFile(acc.email, copySrc.driveFileId, {
      md5Checksum: 'ffffffffffffffffffffffffffffffff',
    });
    const corruptCopyRes = await copyItems([{ kind: 'file', id: 'cp-src' }], '/cp-dest', 1);
    fakeDrive.mutateFile(acc.email, copySrc.driveFileId, {
      md5Checksum: copySrc.hash,
    });
    assert.equal(corruptCopyRes[0].success, false);
    assert.match(corruptCopyRes[0].error ?? '', /verification failed/i);

    seedManagedFile({ id: 'ren-1', account: acc, virtualPath: '/ren/one.txt', content: '1' });
    seedManagedFile({ id: 'ren-2', account: acc, virtualPath: '/ren/two.txt', content: '2' });
    const [ren1, ren2] = await Promise.allSettled([
      renameItem('file', 'ren-1', 'target.txt', 1),
      renameItem('file', 'ren-2', 'target.txt', 1),
    ]);
    assert.equal([ren1, ren2].filter((r) => r.status === 'fulfilled').length, 1);
    const renReject = [ren1, ren2].find((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.ok(renReject?.reason instanceof ItemConflictError);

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
    env.sqlite.prepare('DELETE FROM folders WHERE pool_id = 1 AND virtual_path = ?').run('/blocked-parent');

    await assert.rejects(
      () => restoreFile('tr-parent-collide'),
      (err: unknown) => err instanceof ItemConflictError
    );
  });

  it('importDrive F1: reactivates reused grantee permission IDs, revokes incrementally, and surfaces/recovers SHARES_NOT_REVOKED', async () => {
    const accA = registerAccount('f1-a', 'f1-a@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const ext = registerExternalSourceAccount('f1-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'shared-src',
      parents: [ext.handle.rootFolderId],
    });
    const f1 = fakeDrive.seedFile(ext.handle.email, {
      name: 'alpha.bin',
      parents: [srcFolder.id],
      content: 'alpha-payload',
      sizeBytes: 300 * MIB,
    });
    const f2 = fakeDrive.seedFile(ext.handle.email, {
      name: 'beta.bin',
      parents: [srcFolder.id],
      content: 'beta-payload',
      sizeBytes: 300 * MIB,
    });

    const f2Barrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${f2.id}/copy`,
      once: true,
    });

    const firstRun = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f1',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      conflictMode: 'skip',
      noBrowser: true,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(f2Barrier, 5_000);
      const paused = await pauseImportDriveJob(firstRun.jobId);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.activeShareCount, 0);
    } finally {
      fakeDrive.releaseBarrier(f2Barrier);
    }

    const afterPauseRow = env.sqlite
      .prepare('SELECT completed_items FROM transfer_jobs WHERE id = ?')
      .get(firstRun.jobId) as { completed_items: number };
    assert.equal(afterPauseRow.completed_items, 1);

    const shareRowBefore = env.sqlite
      .prepare('SELECT permission_id, revoked_at FROM transfer_job_shares WHERE job_id = ? AND target_account_id = ?')
      .get(firstRun.jobId, accA.accountId) as { permission_id: string; revoked_at: number | null };
    assert.ok(shareRowBefore.permission_id);
    assert.notEqual(shareRowBefore.revoked_at, null);

    const deleteFailFault = fakeDrive.addFault({
      method: 'DELETE',
      pathRegex: `^/drive/v3/files/${srcFolder.id}/permissions/`,
      account: ext.handle.email,
      status: 403,
      reason: 'forbidden',
      message: 'Simulated share revoke denial',
    });

    const resumed = await resumeImportDriveJob(firstRun.jobId, { wait: true, interactive: false });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.completedItems, 2);
    assert.equal(resumed.activeShareCount, 1);
    assert.equal(resumed.errorCode, 'SHARES_NOT_REVOKED');
    assert.ok(resumed.warnings.length >= 1);

    const shareRowReactivated = env.sqlite
      .prepare('SELECT permission_id, revoked_at FROM transfer_job_shares WHERE job_id = ? AND target_account_id = ?')
      .get(firstRun.jobId, accA.accountId) as { permission_id: string; revoked_at: number | null };
    assert.equal(
      shareRowReactivated.permission_id,
      shareRowBefore.permission_id,
      'FakeDrive must reuse the same grantee permission ID across revoke + re-grant'
    );
    assert.equal(
      shareRowReactivated.revoked_at,
      null,
      'recordTransferJobShare upsert must reactivate revoked_at to NULL on reused permissionId'
    );

    fakeDrive.removeFault(deleteFailFault);
    fakeDrive.clearRequests();
    const cleaned = await resumeImportDriveJob(firstRun.jobId, { wait: true, interactive: false });
    assert.equal(cleaned.status, 'completed');
    assert.equal(cleaned.activeShareCount, 0);
    assert.equal(cleaned.errorCode, null);
    assert.equal(cleaned.lastError, null);
    assert.equal(cleaned.warnings.length, 0);
    assert.equal(
      fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')).length,
      0,
      'resuming completed job with active shares must only revoke shares without recopying'
    );
    assert.equal(
      fakeDrive.getFile(srcFolder.id)?.permissions.some((p) => p.emailAddress === accA.email),
      false
    );
    assert.ok(f1.id && f2.id);
  });

  it('importDrive F2/F3: planImportDrive validates pool early, uses bin-packing, prioritizes itemsLimit, and execution pauses with typed quota errorCode', async () => {
    const ext = registerExternalSourceAccount('f2-src@example.com');
    fakeDrive.clearRequests();

    await assert.rejects(
      () =>
        planImportDrive({
          folderIdOrUrl: 'root',
          poolId: 999,
          sourceAuthPath: ext.credPath,
          interactive: false,
          homeDir: env.homeDir,
        }),
      (err: unknown) => err instanceof ItemNotFoundError
    );
    assert.equal(fakeDrive.getRequests().length, 0, 'pool validation must occur before OAuth or Drive calls');

    registerAccount('f2-acc1', 'f2-acc1@example.com', { poolId: 1, quotaLimitBytes: 1 * GIB, quotaUsedBytes: 100 * MIB });
    registerAccount('f2-acc2', 'f2-acc2@example.com', { poolId: 1, quotaLimitBytes: 1 * GIB, quotaUsedBytes: 100 * MIB });

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'pack-test',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: '01-small.bin',
      parents: [srcFolder.id],
      content: 'small',
      sizeBytes: 100 * MIB,
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: '02-doc',
      mimeType: 'application/vnd.google-apps.document',
      parents: [srcFolder.id],
      content: 'doc',
      sizeBytes: 1024,
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: '03-too-wide.bin',
      parents: [srcFolder.id],
      content: 'wide',
      sizeBytes: 450 * MIB,
    });

    const summaryOnly = await planImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/pack',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      interactive: false,
      itemsLimit: 0,
      homeDir: env.homeDir,
    });
    assert.equal(summaryOnly.items.length, 0);
    assert.equal(summaryOnly.itemsTotal, 3);
    assert.equal(summaryOnly.itemsTruncated, true);
    assert.equal(summaryOnly.canPack, false);
    assert.equal(summaryOnly.feasible, false);
    assert.equal(summaryOnly.packingFailureReason, 'INSUFFICIENT_STORAGE');
    assert.equal(summaryOnly.unplaceableCount, 1);
    assert.equal(summaryOnly.unplaceableBytes, 450 * MIB);
    assert.equal(summaryOnly.totalSkippedBytes, 1024);
    assert.equal(summaryOnly.skippedBytesByReason.skipped_workspace_doc, 1024);
    assert.ok(summaryOnly.projectedAccountSummary.length >= 1);

    const truncated = await planImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/pack',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      interactive: false,
      itemsLimit: 2,
      homeDir: env.homeDir,
    });
    assert.equal(truncated.items.length, 2);
    assert.equal(truncated.itemsTruncated, true);
    assert.equal(truncated.items[0].unplaceable, true, 'unplaceable items must surface first');
    assert.equal(truncated.items[1].status, 'skipped_workspace_doc', 'skipped items must surface before ordinary items');

    fakeDrive.clearRequests();
    const pausedStorage = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/pack-run',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(pausedStorage.status, 'paused');
    assert.equal(pausedStorage.pauseReason, 'INSUFFICIENT_STORAGE');
    assert.equal(pausedStorage.errorCode, 'INSUFFICIENT_STORAGE');
    assert.equal(pausedStorage.completedItems, 0, 'UX-1: unpackable batch must pause before starting transfers');
    assert.match(pausedStorage.lastError ?? '', /tsubasa plan import-drive/i);
    assert.equal(
      fakeDrive.getRequests({ method: 'POST', pathPrefix: `/drive/v3/files/${srcFolder.id}/permissions` }).length,
      0,
      'UX-1: unpackable batch must not create Drive shares'
    );
    const metaRow = env.sqlite
      .prepare('SELECT metadata_json FROM transfer_jobs WHERE id = ?')
      .get(pausedStorage.jobId) as { metadata_json: string };
    const parsedMeta = JSON.parse(metaRow.metadata_json) as {
      unplaceableCount?: number;
      unplaceableBytes?: number;
    };
    assert.equal(parsedMeta.unplaceableCount, 1);
    assert.equal(parsedMeta.unplaceableBytes, 450 * MIB);
  });

  it('importDrive F4: reroutes around poisoned target accounts and pauses when no healthy accounts remain', async () => {
    const badAuthAcc = registerAccount('f4-bad-auth', 'f4-bad-auth@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const fullAcc = registerAccount('f4-full', 'f4-full@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const healthyAcc = registerAccount('f4-healthy', 'f4-healthy@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const ext = registerExternalSourceAccount('f4-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'reroute-src',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'only.bin',
      parents: [srcFolder.id],
      content: 'reroute-payload',
    });

    fakeDrive.revokeAccountTokens(badAuthAcc.email);
    fakeDrive.addFault({
      method: 'POST',
      pathRegex: '^/drive/v3/files/[^/]+/copy(?:\\?|$)',
      account: fullAcc.email,
      status: 403,
      reason: 'storageQuotaExceeded',
      message: 'The user Drive storage quota has been exceeded.',
    });

    const res = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f4-ok',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.completedItems, 1);
    const saved = env.sqlite
      .prepare('SELECT account_id FROM files WHERE virtual_path = ?')
      .get('/f4-ok/only.bin') as { account_id: string };
    assert.equal(saved.account_id, healthyAcc.accountId);

    fakeDrive.addFault({
      method: 'POST',
      pathRegex: '^/drive/v3/files/[^/]+/copy(?:\\?|$)',
      account: healthyAcc.email,
      status: 403,
      reason: 'storageQuotaExceeded',
      message: 'All accounts full',
    });
    const paused = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f4-paused',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.errorCode, 'TARGET_STORAGE_EXCEEDED');
    assert.equal(paused.failedItems, 0);
  });

  it('importDrive F5: retries sharingRateLimitExceeded and pauses with SHARE_RATE_LIMITED instead of silent stream fallback', async () => {
    registerAccount('f5-dst', 'f5-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('f5-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'rate-src',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'doc.txt',
      parents: [srcFolder.id],
      content: 'hello-rate',
    });

    const transientFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${srcFolder.id}/permissions`,
      status: 403,
      reason: 'sharingRateLimitExceeded',
      message: 'Sharing rate limit exceeded',
      once: true,
    });
    const okRes = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f5-retry-ok',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(transientFault);
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.completedItems, 1);

    const persistentFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${srcFolder.id}/permissions`,
      status: 403,
      reason: 'sharingRateLimitExceeded',
      message: 'Sharing rate limit exceeded',
      retryAfter: 5,
    });
    fakeDrive.clearRequests();
    const pausedRes = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f5-paused',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(persistentFault);

    assert.equal(pausedRes.status, 'paused');
    assert.equal(pausedRes.pauseReason, 'SHARE_RATE_LIMITED');
    assert.equal(pausedRes.errorCode, 'SHARE_RATE_LIMITED');
    assert.equal(pausedRes.failedItems, 0);
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', account: ext.handle.email }).filter((r) => r.query.alt === 'media').length,
      0,
      'sharingRateLimitExceeded must never silently fall back to local streaming'
    );
    const metaRow = env.sqlite
      .prepare('SELECT metadata_json FROM transfer_jobs WHERE id = ?')
      .get(pausedRes.jobId) as { metadata_json: string };
    const parsedMeta = JSON.parse(metaRow.metadata_json) as { retryAfterMs?: number };
    assert.equal(parsedMeta.retryAfterMs, 5000);
  });

  it('importDrive F6: chunked streaming upload recovers from transient 503 via offset probe and aborts promptly on pause', async () => {
    registerAccount('f6-dst', 'f6-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('f6-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'stream-src',
      parents: [ext.handle.rootFolderId],
    });
    const payload = crypto.randomBytes(600 * 1024);
    const expectedHash = md5Hex(payload);
    fakeDrive.seedFile(ext.handle.email, {
      name: 'chunked.bin',
      parents: [srcFolder.id],
      content: payload,
    });

    const chunkFault = fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      status: 503,
      reason: 'backendError',
      message: 'Transient chunk failure',
      once: true,
    });
    fakeDrive.clearRequests();

    const streamed = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f6-ok',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'stream',
      interactive: false,
      homeDir: env.homeDir,
      streamChunkSizeBytes: 256 * 1024,
      wait: true,
    });
    fakeDrive.removeFault(chunkFault);

    assert.equal(streamed.status, 'completed');
    assert.equal(streamed.completedItems, 1);
    assert.equal(streamed.streamedBytes, payload.byteLength);
    const saved = env.sqlite
      .prepare('SELECT hash, size_bytes FROM files WHERE virtual_path = ?')
      .get('/f6-ok/chunked.bin') as { hash: string; size_bytes: number };
    assert.equal(saved.hash, expectedHash);
    assert.equal(saved.size_bytes, payload.byteLength);

    const putRequests = fakeDrive.getRequests({ method: 'PUT', pathPrefix: '/upload/drive/v3/files' });
    assert.ok(
      putRequests.some((r) => r.headers['content-range'] === 'bytes */*'),
      'chunk retry must probe server offset using Content-Range: bytes */*'
    );

    const barrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });
    const started = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f6-abort',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'stream',
      interactive: false,
      homeDir: env.homeDir,
      streamChunkSizeBytes: 256 * 1024,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5_000);
      const paused = await pauseImportDriveJob(started.jobId);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.pauseReason, 'USER_PAUSED');
      const abortedFile = env.sqlite
        .prepare('SELECT id FROM files WHERE virtual_path = ?')
        .get('/f6-abort/chunked.bin');
      assert.equal(abortedFile, undefined);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
  });

  it('importDrive F8 & F12: deduplicates ambiguous copy 500 via item key and enforces observed metadata for non-empty files', async () => {
    const dst = registerAccount('f8-dst', 'f8-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('f8-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'f8-folder',
      parents: [ext.handle.rootFolderId],
    });
    const srcFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'dedupe.bin',
      parents: [srcFolder.id],
      content: 'idempotent-copy-content',
    });

    const ambiguousFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${srcFile.id}/copy`,
      once: true,
      failAfterSideEffect: { status: 500, reason: 'backendError', message: 'Ambiguous 500 after copy' },
    });
    fakeDrive.clearRequests();

    const dedupedRes = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f8',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(ambiguousFault);

    assert.equal(dedupedRes.status, 'completed');
    assert.equal(dedupedRes.completedItems, 1);
    assert.equal(
      fakeDrive.getRequests({ method: 'POST' }).filter((r) => r.path.endsWith('/copy')).length,
      1,
      'ambiguous 500 copy retry must adopt existing remote copy via tsubasa_import_item_key without second files.copy'
    );
    const copiedOnTarget = fakeDrive
      .getState()
      .files.filter((f) => f.ownerEmail === dst.email && f.name === 'dedupe.bin');
    assert.equal(copiedOnTarget.length, 1);
    assert.ok(copiedOnTarget[0].appProperties.tsubasa_import_item_key);

    const f12Folder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'f12-folder',
      parents: [ext.handle.rootFolderId],
    });
    const nonEmptyFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'non-empty.bin',
      parents: [f12Folder.id],
      content: 'needs-md5',
    });
    const zeroByteFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'empty.bin',
      parents: [f12Folder.id],
      content: Buffer.alloc(0),
    });

    const omitNonEmpty = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${nonEmptyFile.id}/copy`,
      omitMd5: true,
    });
    const omitEmpty = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${zeroByteFile.id}/copy`,
      omitMd5: true,
    });

    const f12Res = await startImportDrive({
      folderIdOrUrl: f12Folder.id,
      destPath: '/f12',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(omitNonEmpty);
    fakeDrive.removeFault(omitEmpty);

    assert.equal(f12Res.status, 'failed');
    assert.equal(f12Res.completedItems, 1, '0-byte file must stay permissive when md5Checksum is omitted');
    assert.equal(f12Res.failedItems, 1, 'non-empty file must fail strict observed metadata verification');
    assert.ok(env.sqlite.prepare('SELECT id FROM files WHERE virtual_path = ?').get('/f12/empty.bin'));
    assert.equal(env.sqlite.prepare('SELECT id FROM files WHERE virtual_path = ?').get('/f12/non-empty.bin'), undefined);
  });

  it('importDrive F9 & F14: runs concurrent copies across distinct target accounts and handles same-name folder merge plus file-vs-folder collision', async () => {
    registerAccount('f9-a', 'f9-a@example.com', { poolId: 1, quotaLimitBytes: 1 * GIB });
    registerAccount('f9-b', 'f9-b@example.com', { poolId: 1, quotaLimitBytes: 1 * GIB });
    const ext = registerExternalSourceAccount('f9-src@example.com');

    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'f9-root',
      parents: [ext.handle.rootFolderId],
    });
    const dirA1 = fakeDrive.seedFolder(ext.handle.email, { name: 'photos', parents: [srcFolder.id] });
    const dirA2 = fakeDrive.seedFolder(ext.handle.email, { name: 'photos', parents: [srcFolder.id] });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'photos',
      parents: [srcFolder.id],
      content: 'colliding-file',
      sizeBytes: 100 * MIB,
    });
    const fileA = fakeDrive.seedFile(ext.handle.email, {
      name: 'a.bin',
      parents: [dirA1.id],
      content: 'payload-a',
      sizeBytes: 300 * MIB,
    });
    const fileB = fakeDrive.seedFile(ext.handle.email, {
      name: 'b.bin',
      parents: [dirA2.id],
      content: 'payload-b',
      sizeBytes: 300 * MIB,
    });

    const barrierA = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${fileA.id}/copy`,
      once: true,
    });
    const barrierB = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${fileB.id}/copy`,
      once: true,
    });

    const started = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f9',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });

    try {
      await Promise.all([
        fakeDrive.waitForBarrierHit(barrierA, 5_000),
        fakeDrive.waitForBarrierHit(barrierB, 5_000),
      ]);
    } finally {
      fakeDrive.releaseBarrier(barrierA);
      fakeDrive.releaseBarrier(barrierB);
    }

    const final = await resumeImportDriveJob(started.jobId, { wait: true, interactive: false });
    assert.equal(final.status, 'completed');
    assert.equal(final.completedItems, 3);

    const paths = (
      env.sqlite
        .prepare('SELECT virtual_path FROM files WHERE pool_id = 1 ORDER BY virtual_path ASC')
        .all() as Array<{ virtual_path: string }>
    ).map((r) => r.virtual_path);
    assert.deepEqual(paths, ['/f9/photos (1)', '/f9/photos/a.bin', '/f9/photos/b.bin']);
  });

  it('importDrive F10: pins sourcePermissionId and rejects account mismatch with 409 on resume and recovery', async () => {
    const dst = registerAccount('f10-dst', 'f10-dst@example.com', { poolId: 1 });
    const extA = registerExternalSourceAccount('f10-src-a@example.com');
    const extB = fakeDrive.addAccount({ accountId: 'ext-f10-b', email: 'f10-src-b@example.com' });

    const srcFolder = fakeDrive.seedFolder(extA.handle.email, {
      name: 'pinned-src',
      parents: [extA.handle.rootFolderId],
    });
    fakeDrive.seedFile(extA.handle.email, {
      name: 'item.txt',
      parents: [srcFolder.id],
      content: 'pinned',
    });

    const scanBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      account: extA.handle.email,
      once: true,
    });

    const started = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f10',
      poolId: 1,
      sourceAuthPath: extA.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(scanBarrier, 5_000);
      await pauseImportDriveJob(started.jobId);
    } finally {
      fakeDrive.releaseBarrier(scanBarrier);
    }

    const tokenPath = getSourceTokenPath(extA.handle.clientId, 'drive', env.homeDir);
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        cacheKey: getSourceTokenCacheKey(extA.handle.clientId, 'drive'),
        clientId: extA.handle.clientId,
        scopeMode: 'drive',
        email: extB.email,
        sourcePermissionId: extB.permissionId,
        tokens: {
          access_token: extB.accessToken,
          refresh_token: extB.refreshToken,
          id_token: extB.idToken,
          expiry_date: Date.now() + 3_600_000,
        },
        updatedAtMs: Date.now(),
      }),
      'utf8'
    );

    await assert.rejects(
      () => resumeImportDriveJob(started.jobId, { wait: true, interactive: false }),
      (err: unknown) =>
        err instanceof ImportDriveError &&
        err.code === 'SOURCE_IDENTITY_MISMATCH' &&
        err.httpStatus === 409
    );

    const extPerm = fakeDrive.grantPermission(extA.handle.email, srcFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: dst.email,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(started.jobId, srcFolder.id, dst.accountId, extPerm.id);

    const recovery = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(recovery.failedShareRevocations, 1);
    assert.equal(
      fakeDrive.getFile(srcFolder.id)?.permissions.some((p) => p.id === extPerm.id),
      true,
      'recovery must refuse to revoke shares when cached source token identity does not match pinned account'
    );
  });

  it('importDrive F17/F18/F13: async durable wait=false start, idempotency/overlap precedence, pause/resume from scanning, quiesce, and recovery quota floor', async () => {
    const dst = registerAccount('f17-dst', 'f17-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('f17-src@example.com');
    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'async-src',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'doc.txt',
      parents: [srcFolder.id],
      content: 'async-payload',
    });

    const unauthCredPath = path.join(env.homeDir, 'unauth-source.json');
    fs.writeFileSync(
      unauthCredPath,
      JSON.stringify({
        installed: {
          client_id: 'unauth-client-id',
          client_secret: 'unauth-secret',
          redirect_uris: ['http://127.0.0.1/callback'],
        },
      }),
      'utf8'
    );
    await assert.rejects(
      () =>
        startImportDrive({
          folderIdOrUrl: srcFolder.id,
          destPath: '/unauth',
          poolId: 1,
          sourceAuthPath: unauthCredPath,
          interactive: false,
          homeDir: env.homeDir,
          wait: false,
        }),
      (err: unknown) =>
        err instanceof ImportDriveError &&
        err.code === 'SOURCE_AUTH_REQUIRED' &&
        err.httpStatus === 401
    );
    assert.equal(
      (env.sqlite.prepare("SELECT COUNT(*) as cnt FROM transfer_jobs WHERE kind = 'import_drive'").get() as { cnt: number }).cnt,
      0
    );

    const scanBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      account: ext.handle.email,
      once: true,
    });

    const started = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f17/sub',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      idempotencyKey: 'idem-key-1',
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      assert.equal(started.queued, true);
      assert.equal(started.status, 'running');
      assert.equal(started.phase, 'scanning');
      await fakeDrive.waitForBarrierHit(scanBarrier, 5_000);

      const sameIdem = await startImportDrive({
        folderIdOrUrl: srcFolder.id,
        destPath: '/f17/sub',
        poolId: 1,
        sourceAuthPath: ext.credPath,
        mode: 'copy',
        interactive: false,
        idempotencyKey: 'idem-key-1',
        homeDir: env.homeDir,
        wait: false,
      });
      assert.equal(sameIdem.jobId, started.jobId, 'identical idempotencyKey must return existing job before overlap check');

      await assert.rejects(
        () =>
          startImportDrive({
            folderIdOrUrl: srcFolder.id,
            destPath: '/f17/different',
            poolId: 1,
            sourceAuthPath: ext.credPath,
            mode: 'copy',
            interactive: false,
            idempotencyKey: 'idem-key-1',
            homeDir: env.homeDir,
            wait: false,
          }),
        (err: unknown) =>
          err instanceof ImportDriveError &&
          err.code === 'IDEMPOTENCY_CONFLICT' &&
          err.httpStatus === 409 &&
          err.details?.jobId === started.jobId
      );

      await assert.rejects(
        () =>
          startImportDrive({
            folderIdOrUrl: srcFolder.id,
            destPath: '/f17',
            poolId: 1,
            sourceAuthPath: ext.credPath,
            mode: 'copy',
            interactive: false,
            homeDir: env.homeDir,
            wait: false,
          }),
        (err: unknown) =>
          err instanceof ImportDriveError &&
          err.code === 'IMPORT_ALREADY_ACTIVE' &&
          err.httpStatus === 409 &&
          err.details?.jobId === started.jobId
      );

      const paused = await pauseImportDriveJob(started.jobId);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.phase, 'paused');
      assert.equal(paused.pauseReason, 'USER_PAUSED');
    } finally {
      fakeDrive.releaseBarrier(scanBarrier);
    }

    const resumedFromScan = await resumeImportDriveJob(started.jobId, { wait: true, interactive: false });
    assert.equal(resumedFromScan.status, 'completed');
    assert.equal(resumedFromScan.completedItems, 1);

    const orphanScanJobId = 'orphan-scan-job';
    env.sqlite
      .prepare('UPDATE accounts SET quota_used_bytes = ? WHERE id = ?')
      .run(400 * MIB, dst.accountId);
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, conflict_policy, mode, metadata_json)
         VALUES (?, 'import_drive', 'running', 1, ?, 'skip', 'copy', ?)`
      )
      .run(
        orphanScanJobId,
        dst.accountId,
        JSON.stringify({
          sourceFolderId: srcFolder.id,
          isRootTarget: false,
          destPath: '/f13-recovered',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          mode: 'copy',
          conflictMode: 'skip',
          phase: 'scanning',
          scanCompleted: false,
          homeDir: env.homeDir,
          noBrowser: true,
        })
      );

    const rec = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(rec.recoveredJobs, 1);
    const quotaAfterRecovery = env.sqlite
      .prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?')
      .get(dst.accountId) as { quota_used_bytes: number };
    assert.equal(
      quotaAfterRecovery.quota_used_bytes,
      400 * MIB,
      'startup recovery must apply minimumUsageBytes quota floor against stale Drive storageQuota.usage'
    );
    const recoveredResume = await resumeImportDriveJob(orphanScanJobId, { wait: true, interactive: false });
    assert.equal(recoveredResume.status, 'completed');
    assert.equal(recoveredResume.completedItems, 1);

    const quiesceBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: '/drive/v3/files',
      account: ext.handle.email,
      once: true,
    });
    const runningForQuiesce = await startImportDrive({
      folderIdOrUrl: srcFolder.id,
      destPath: '/f18-quiesce',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(quiesceBarrier, 5_000);
      await quiesceTransferJobs(200);
      assert.equal(isTransferAdmissionClosed(), true);

      const postQuiesceRow = env.sqlite
        .prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?')
        .get(runningForQuiesce.jobId) as { status: string; pause_reason: string | null };
      assert.equal(postQuiesceRow.status, 'paused');
      assert.equal(postQuiesceRow.pause_reason, 'SERVER_SHUTDOWN');

      await assert.rejects(
        () =>
          startImportDrive({
            folderIdOrUrl: srcFolder.id,
            destPath: '/rejected',
            poolId: 1,
            sourceAuthPath: ext.credPath,
            interactive: false,
            homeDir: env.homeDir,
            wait: false,
          }),
        (err: unknown) => err instanceof ServerShuttingDownError && err.httpStatus === 503
      );
      await assert.rejects(
        () =>
          planImportDrive({
            folderIdOrUrl: srcFolder.id,
            destPath: '/rejected',
            poolId: 1,
            sourceAuthPath: ext.credPath,
            interactive: false,
            homeDir: env.homeDir,
          }),
        (err: unknown) => err instanceof ServerShuttingDownError && err.httpStatus === 503
      );
      await assert.rejects(
        () => resumeImportDriveJob(runningForQuiesce.jobId, { wait: false, interactive: false }),
        (err: unknown) => err instanceof ServerShuttingDownError && err.httpStatus === 503
      );
    } finally {
      fakeDrive.releaseBarrier(quiesceBarrier);
    }
  });

  it('importDrive Fix Slice B: pre-existing permissions survive cleanup, aborted share grants reconcile, paused overlap rejects with hint, concurrent resumes serialize, and terminal pause rejects', async () => {
    const dst = registerAccount('fixb-dst', 'fixb-dst@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('fixb-src@example.com');

    const preSharedFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'pre-shared',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'keep-perm.txt',
      parents: [preSharedFolder.id],
      content: 'pre-existing-access',
    });
    const prePerm = fakeDrive.grantPermission(ext.handle.email, preSharedFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: dst.email,
    });

    fakeDrive.clearRequests();
    const preSharedRes = await startImportDrive({
      folderIdOrUrl: preSharedFolder.id,
      destPath: '/fixb-pre',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    assert.equal(preSharedRes.status, 'completed');
    assert.equal(
      fakeDrive.getRequests({ method: 'POST', pathPrefix: `/drive/v3/files/${preSharedFolder.id}/permissions` }).length,
      0,
      'V1-3: must not call permissions.create when grantee already has reader access'
    );
    assert.equal(
      fakeDrive.getRequests({ method: 'DELETE', pathPrefix: `/drive/v3/files/${preSharedFolder.id}/permissions` }).length,
      0,
      'V1-3: must never revoke pre-existing user permissions'
    );
    assert.equal(
      fakeDrive.getFile(preSharedFolder.id)?.permissions.some((p) => p.id === prePerm.id),
      true,
      'V1-3: pre-existing permission must remain intact after import cleanup'
    );

    const reconcileFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'reconcile-share',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'a.txt',
      parents: [reconcileFolder.id],
      content: 'reconcile-me',
    });
    const permSideEffectFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${reconcileFolder.id}/permissions`,
      failAfterSideEffect: { status: 500, reason: 'backendError', message: 'Ambiguous 500 after share create' },
    });

    const reconcileRes = await startImportDrive({
      folderIdOrUrl: reconcileFolder.id,
      destPath: '/fixb-reconcile',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    fakeDrive.removeFault(permSideEffectFault);
    assert.equal(reconcileRes.status, 'failed');
    assert.equal(
      fakeDrive.getFile(reconcileFolder.id)?.permissions.some((p) => p.emailAddress === dst.email),
      false,
      'V1-4: ambiguous/aborted permissions.create must be reconciled via permissions.list and revoked on cleanup'
    );

    await assert.rejects(
      () => pauseImportDriveJob(reconcileRes.jobId),
      (err: unknown) => err instanceof UploadJobStateError && err.code === 'JOB_NOT_ACTIVE'
    );
    await cancelImportDriveJob(reconcileRes.jobId);
    await assert.rejects(
      () => pauseImportDriveJob(reconcileRes.jobId),
      (err: unknown) => err instanceof UploadJobStateError && err.code === 'JOB_NOT_ACTIVE'
    );

    const pausedOverlapFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'paused-overlap',
      parents: [ext.handle.rootFolderId],
    });
    const overlapFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'item.txt',
      parents: [pausedOverlapFolder.id],
      content: 'overlap-payload',
    });

    const copyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${overlapFile.id}/copy`,
      once: true,
    });
    const started = await startImportDrive({
      folderIdOrUrl: pausedOverlapFolder.id,
      destPath: '/fixb-overlap',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(copyBarrier, 5_000);
      await pauseImportDriveJob(started.jobId);
    } finally {
      fakeDrive.releaseBarrier(copyBarrier);
    }

    await assert.rejects(
      () =>
        startImportDrive({
          folderIdOrUrl: pausedOverlapFolder.id,
          destPath: '/fixb-overlap',
          poolId: 1,
          sourceAuthPath: ext.credPath,
          mode: 'copy',
          interactive: false,
          homeDir: env.homeDir,
          wait: false,
        }),
      (err: unknown) =>
        err instanceof ImportDriveError &&
        err.code === 'IMPORT_ALREADY_ACTIVE' &&
        err.httpStatus === 409 &&
        err.details?.jobId === started.jobId &&
        err.details?.status === 'paused' &&
        Boolean(err.hint?.includes(`tsubasa job resume ${started.jobId}`))
    );

    fakeDrive.clearRequests();
    const [res1, res2] = await Promise.all([
      resumeImportDriveJob(started.jobId, { wait: true, interactive: false }),
      resumeImportDriveJob(started.jobId, { wait: true, interactive: false }),
    ]);
    assert.equal(res1.status, 'completed');
    assert.equal(res2.status, 'completed');
    assert.equal(
      fakeDrive.getRequests({ method: 'POST', pathPrefix: `/drive/v3/files/${overlapFile.id}/copy` }).length,
      1,
      'V1-1: concurrent resumeImportDriveJob calls must serialize and never launch duplicate workers'
    );
  });

  it('importDrive Fix Slice B: source invalid_grant pauses without poisoning target, quota floor preserves adopted bytes, warnings redact paths, quiesce enforces deadline, and recovery clears SHARES_NOT_REVOKED', async () => {
    const dst = registerAccount('fixb2-dst', 'fixb2-dst@example.com', {
      poolId: 1,
      quotaLimitBytes: 2 * GIB,
      quotaUsedBytes: 100 * MIB,
    });
    const ext = registerExternalSourceAccount('fixb2-src@example.com');

    const streamFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'src-auth-drop',
      parents: [ext.handle.rootFolderId],
    });
    const streamFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'secret.bin',
      parents: [streamFolder.id],
      content: 'stream-auth-content',
    });

    const authBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });
    const streamJob = await startImportDrive({
      folderIdOrUrl: streamFolder.id,
      destPath: '/fixb2-stream',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'stream',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(authBarrier, 5_000);
      fakeDrive.revokeAccountTokens(ext.handle.email);
    } finally {
      fakeDrive.releaseBarrier(authBarrier);
    }

    await waitUntil(() => {
      const row = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(streamJob.jobId) as { status: string } | undefined;
      return row?.status !== 'running';
    });
    const streamOutcome = env.sqlite
      .prepare('SELECT status, pause_reason, metadata_json FROM transfer_jobs WHERE id = ?')
      .get(streamJob.jobId) as { status: string; pause_reason: string | null; metadata_json: string };
    assert.equal(streamOutcome.status, 'paused');
    assert.equal(streamOutcome.pause_reason, 'SOURCE_AUTH_REQUIRED');
    assert.equal((JSON.parse(streamOutcome.metadata_json) as { errorCode?: string }).errorCode, 'SOURCE_AUTH_REQUIRED');
    const dstState = env.sqlite
      .prepare('SELECT sync_state FROM accounts WHERE id = ?')
      .get(dst.accountId) as { sync_state: string };
    assert.equal(dstState.sync_state, 'idle', 'V1-6: source invalid_grant must never poison healthy target accounts');
    await cancelImportDriveJob(streamJob.jobId);

    const ext2 = registerExternalSourceAccount('fixb2-src2@example.com');
    const adoptFolder = fakeDrive.seedFolder(ext2.handle.email, {
      name: 'adopt-floor',
      parents: [ext2.handle.rootFolderId],
    });
    const adoptSrc = fakeDrive.seedFile(ext2.handle.email, {
      name: 'adopted.bin',
      parents: [adoptFolder.id],
      content: 'adopted-payload',
      sizeBytes: 50 * MIB,
    });
    seedManagedFile({
      id: 'committed-existing',
      account: dst,
      virtualPath: '/committed/existing.bin',
      content: 'already-committed',
      sizeOverride: 400 * MIB,
    });
    const preCopy = fakeDrive.seedFile(dst.email, {
      name: 'adopted.bin',
      parents: [dst.tsubasaRootFolderId],
      content: 'adopted-payload',
      sizeBytes: 50 * MIB,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'adopt-virt-id' },
    });

    const adoptJobId = 'fixb2-adopt-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 1, ?, ?)`
      )
      .run(
        adoptJobId,
        50 * MIB,
        JSON.stringify({
          sourceFolderId: adoptFolder.id,
          isRootTarget: false,
          destPath: '/',
          sourceAuthPath: ext2.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext2.handle.email,
          sourcePermissionId: ext2.handle.permissionId,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
          noBrowser: true,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_file_id, target_account_id, source_drive_file_id, source_parent_id, dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, transfer_mode, attempts)
         VALUES ('adopt-i1', ?, 'pending', 'adopt-virt-id', ?, ?, ?, ?, '/adopted.bin', 'adopted.bin', ?, ?, 'copy', 1)`
      )
      .run(adoptJobId, dst.accountId, adoptSrc.id, adoptFolder.id, preCopy.id, 50 * MIB, md5Hex('adopted-payload'));

    const adoptResumed = await resumeImportDriveJob(adoptJobId, { wait: true, interactive: false });
    assert.equal(adoptResumed.status, 'completed');
    const quotaAfterAdopt = env.sqlite
      .prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?')
      .get(dst.accountId) as { quota_used_bytes: number };
    assert.ok(
      quotaAfterAdopt.quota_used_bytes >= 450 * MIB,
      `V1-7: stale Drive quota must not drop below committed 400 MiB + adopted 50 MiB (got ${quotaAfterAdopt.quota_used_bytes})`
    );

    const missingCredPath = path.join(env.homeDir, 'deleted-secret-creds.json');
    const leakedPerm = fakeDrive.grantPermission(ext2.handle.email, adoptFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: dst.email,
    });
    const redactJobId = 'fixb2-redact-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', ?)`
      )
      .run(
        redactJobId,
        JSON.stringify({
          sourceFolderId: adoptFolder.id,
          destPath: '/redact',
          sourceAuthPath: missingCredPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext2.handle.email,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(redactJobId, adoptFolder.id, dst.accountId, leakedPerm.id);

    const cancelWithMissingCred = await cancelImportDriveJob(redactJobId);
    assert.ok(cancelWithMissingCred.warnings.length >= 1);
    for (const warn of cancelWithMissingCred.warnings) {
      assert.equal(warn.includes('deleted-secret-creds.json'), false, 'V1-9: warning must not leak raw local credential path');
    }

    const staleDoneJobId = 'fixb2-stale-share-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, last_error, metadata_json)
         VALUES (?, 'import_drive', 'completed', 1, 'skip', 'copy', ?, ?)`
      )
      .run(
        staleDoneJobId,
        '1 temporary Drive share(s) could not be revoked.',
        JSON.stringify({
          sourceFolderId: adoptFolder.id,
          destPath: '/stale-done',
          sourceAuthPath: ext2.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext2.handle.email,
          sourcePermissionId: ext2.handle.permissionId,
          phase: 'completed',
          errorCode: 'SHARES_NOT_REVOKED',
          warnings: ['1 temporary Drive share(s) could not be revoked.'],
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(staleDoneJobId, adoptFolder.id, dst.accountId, leakedPerm.id);
    env.sqlite.prepare('DELETE FROM transfer_job_shares WHERE job_id = ?').run(redactJobId);

    const recCleanup = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(recCleanup.revokedShares, 1);
    const cleanedRow = env.sqlite
      .prepare('SELECT last_error, metadata_json FROM transfer_jobs WHERE id = ?')
      .get(staleDoneJobId) as { last_error: string | null; metadata_json: string };
    assert.equal(cleanedRow.last_error, null, 'V1-10: startup recovery must clear share-only last_error once activeShareCount reaches 0');
    const cleanedMeta = JSON.parse(cleanedRow.metadata_json) as { errorCode: string | null; warnings: string[] };
    assert.equal(cleanedMeta.errorCode, null, 'V1-10: startup recovery must clear stale SHARES_NOT_REVOKED');
    assert.deepEqual(cleanedMeta.warnings, []);

    const qFolder = fakeDrive.seedFolder(ext2.handle.email, {
      name: 'quiesce-deadline',
      parents: [ext2.handle.rootFolderId],
    });
    const qFile = fakeDrive.seedFile(ext2.handle.email, {
      name: 'stall.txt',
      parents: [qFolder.id],
      content: 'stall-payload',
    });
    const stallCopyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${qFile.id}/copy`,
      once: true,
    });
    const stallRevokeBarrier = fakeDrive.addBarrier({
      method: 'DELETE',
      pathRegex: `^/drive/v3/files/${qFolder.id}/permissions/`,
      once: true,
    });

    const qStarted = await startImportDrive({
      folderIdOrUrl: qFolder.id,
      destPath: '/fixb2-quiesce',
      poolId: 1,
      sourceAuthPath: ext2.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(stallCopyBarrier, 5_000);
      const t0 = Date.now();
      await quiesceTransferJobs(150);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2_000, `V2-P1-5: quiesceTransferJobs(150) must return near deadline, took ${elapsed}ms`);
      assert.equal(isTransferAdmissionClosed(), true);
    } finally {
      fakeDrive.releaseBarrier(stallCopyBarrier);
      fakeDrive.releaseBarrier(stallRevokeBarrier);
    }

    openTransferAdmission();
    assert.equal(isTransferAdmissionClosed(), false, 'V2-P1-6a: openTransferAdmission must reopen admission');
    await waitUntil(() => {
      const row = env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(qStarted.jobId) as { status: string };
      return row.status !== 'running';
    });
    const resumedAfterOpen = await resumeImportDriveJob(qStarted.jobId, { wait: true, interactive: false });
    assert.equal(resumedAfterOpen.status, 'completed');
    assert.ok(streamFile.id);
  });

  it('importDrive Astra re-check: persisted pending share intent survives failed reconciliation, busy fallback defers without spinning, partial observed excess avoids double-count, >32 depth ancestry blocks overlap, and inactive pause/cancel clears SHARES_NOT_REVOKED', async () => {
    const acc1 = registerAccount('astra-1', 'astra-1@example.com', {
      poolId: 1,
      quotaLimitBytes: 2 * GIB,
      quotaUsedBytes: 500 * MIB,
    });
    const acc2 = registerAccount('astra-2', 'astra-2@example.com', {
      poolId: 1,
      quotaLimitBytes: 2 * GIB,
      quotaUsedBytes: 0,
    });
    const ext = registerExternalSourceAccount('astra-src@example.com');

    const pendingFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'pending-reconcile',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'a.txt',
      parents: [pendingFolder.id],
      content: 'pending-intent-payload',
    });

    const create500 = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${pendingFolder.id}/permissions`,
      failAfterSideEffect: { status: 500, reason: 'backendError', message: 'Ambiguous 500 after grant' },
    });

    const initialListBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${pendingFolder.id}/permissions`,
      once: true,
    });
    let list500Id: string | null = null;
    const pendingRunPromise = startImportDrive({
      folderIdOrUrl: pendingFolder.id,
      destPath: '/astra-pending',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: true,
    });
    try {
      await fakeDrive.waitForBarrierHit(initialListBarrier, 5_000);
      list500Id = fakeDrive.addFault({
        method: 'GET',
        pathPrefix: `/drive/v3/files/${pendingFolder.id}/permissions`,
        status: 403,
        reason: 'forbidden',
        message: 'Reconciliation list failed',
      });
    } finally {
      fakeDrive.releaseBarrier(initialListBarrier);
    }
    const pendingOutcome = await pendingRunPromise;
    fakeDrive.removeFault(create500);
    if (list500Id) fakeDrive.removeFault(list500Id);

    assert.equal(pendingOutcome.status, 'failed');
    assert.equal(pendingOutcome.activeShareCount, 1, 'failed reconciliation must keep pending: share row active');
    assert.equal(pendingOutcome.errorCode, 'SHARES_NOT_REVOKED');
    const pendingShareRow = env.sqlite
      .prepare('SELECT permission_id FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
      .get(pendingOutcome.jobId) as { permission_id: string } | undefined;
    assert.ok(pendingShareRow?.permission_id.startsWith('pending:'), 'pending intent sentinel must be persisted');
    assert.equal(
      fakeDrive.getFile(pendingFolder.id)?.permissions.some((p) => p.type === 'user'),
      true,
      'permission still exists on Drive until reconciled'
    );

    const resumedPending = await resumeImportDriveJob(pendingOutcome.jobId, { wait: true, interactive: false });
    assert.equal(resumedPending.status, 'completed');
    assert.equal(resumedPending.activeShareCount, 0);
    assert.equal(resumedPending.errorCode, null);
    assert.equal(
      fakeDrive.getFile(pendingFolder.id)?.permissions.some((p) => p.type === 'user'),
      false,
      'resume must resolve and revoke pending: share intent on Drive'
    );

    const partialAcc = registerAccount('astra-partial', 'astra-partial@example.com', {
      poolId: 1,
      quotaLimitBytes: 2 * GIB,
      quotaUsedBytes: 500 * MIB,
    });
    const partialFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'partial-excess',
      parents: [ext.handle.rootFolderId],
    });
    const partSrc1 = fakeDrive.seedFile(ext.handle.email, {
      name: 'part1.bin',
      parents: [partialFolder.id],
      content: 'part1-data',
      sizeBytes: 100 * MIB,
    });
    const partSrc2 = fakeDrive.seedFile(ext.handle.email, {
      name: 'part2.bin',
      parents: [partialFolder.id],
      content: 'part2-data',
      sizeBytes: 100 * MIB,
    });
    seedManagedFile({
      id: 'astra-committed-400',
      account: partialAcc,
      virtualPath: '/astra-base/committed.bin',
      content: 'committed',
      sizeOverride: 400 * MIB,
    });
    env.sqlite
      .prepare('UPDATE accounts SET quota_used_bytes = ? WHERE id = ?')
      .run(400 * MIB, partialAcc.accountId);
    const prePart1 = fakeDrive.seedFile(partialAcc.email, {
      name: 'part1.bin',
      parents: [partialAcc.tsubasaRootFolderId],
      content: 'part1-data',
      sizeBytes: 100 * MIB,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'astra-p1' },
    });
    const prePart2 = fakeDrive.seedFile(partialAcc.email, {
      name: 'part2.bin',
      parents: [partialAcc.tsubasaRootFolderId],
      content: 'part2-data',
      sizeBytes: 100 * MIB,
      appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: 'astra-p2' },
    });

    const partialJobId = 'astra-partial-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 2, ?, ?)`
      )
      .run(
        partialJobId,
        200 * MIB,
        JSON.stringify({
          sourceFolderId: partialFolder.id,
          isRootTarget: false,
          destPath: '/',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_file_id, target_account_id, source_drive_file_id, source_parent_id, dest_drive_file_id, virtual_path, file_name, size_bytes, expected_hash, transfer_mode, attempts)
         VALUES ('ap1', ?, 'pending', 'astra-p1', ?, ?, ?, ?, '/part1.bin', 'part1.bin', ?, ?, 'copy', 1),
                ('ap2', ?, 'pending', 'astra-p2', ?, ?, ?, ?, '/part2.bin', 'part2.bin', ?, ?, 'copy', 1)`
      )
      .run(
        partialJobId,
        partialAcc.accountId,
        partSrc1.id,
        partialFolder.id,
        prePart1.id,
        100 * MIB,
        md5Hex('part1-data'),
        partialJobId,
        partialAcc.accountId,
        partSrc2.id,
        partialFolder.id,
        prePart2.id,
        100 * MIB,
        md5Hex('part2-data')
      );

    const partialRes = await resumeImportDriveJob(partialJobId, { wait: true, interactive: false });
    assert.equal(partialRes.status, 'completed');
    const partialQuota = env.sqlite
      .prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?')
      .get(partialAcc.accountId) as { quota_used_bytes: number };
    assert.equal(
      partialQuota.quota_used_bytes,
      600 * MIB,
      'per-account observed excess must account for 1 observed + 1 unobserved copy without double-counting'
    );
    env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(partialAcc.accountId);

    const busyFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'busy-defer',
      parents: [ext.handle.rootFolderId],
    });
    const busySrc1 = fakeDrive.seedFile(ext.handle.email, {
      name: 'busy1.bin',
      parents: [busyFolder.id],
      content: 'busy-1',
    });
    const busySrc2 = fakeDrive.seedFile(ext.handle.email, {
      name: 'busy2.bin',
      parents: [busyFolder.id],
      content: 'busy-2',
    });
    env.sqlite
      .prepare('UPDATE accounts SET quota_used_bytes = ? WHERE id = ?')
      .run(2 * GIB - 100 * MIB, acc1.accountId);

    const busyJobId = 'astra-busy-defer-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 2, ?, ?)`
      )
      .run(
        busyJobId,
        12,
        JSON.stringify({
          sourceFolderId: busyFolder.id,
          isRootTarget: false,
          destPath: '/busy',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, target_account_id, source_drive_file_id, source_parent_id, virtual_path, file_name, size_bytes, expected_hash, transfer_mode, attempts)
         VALUES ('bi1', ?, 'pending', ?, ?, ?, '/busy/busy1.bin', 'busy1.bin', 6, ?, 'copy', 0),
                ('bi2', ?, 'pending', ?, ?, ?, '/busy/busy2.bin', 'busy2.bin', 6, ?, 'copy', 1)`
      )
      .run(
        busyJobId,
        acc2.accountId,
        busySrc1.id,
        busyFolder.id,
        md5Hex('busy-1'),
        busyJobId,
        acc1.accountId,
        busySrc2.id,
        busyFolder.id,
        md5Hex('busy-2')
      );

    const busyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${busySrc1.id}/copy`,
      once: true,
    });
    const busyPromise = resumeImportDriveJob(busyJobId, { wait: true, interactive: false });
    try {
      await fakeDrive.waitForBarrierHit(busyBarrier, 5_000);
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      fakeDrive.releaseBarrier(busyBarrier);
    }
    const busyRes = await busyPromise;
    assert.equal(busyRes.status, 'completed');
    assert.equal(busyRes.completedItems, 2);
    const busy2Row = env.sqlite
      .prepare('SELECT account_id FROM files WHERE virtual_path = ?')
      .get('/busy/busy2.bin') as { account_id: string };
    assert.equal(busy2Row.account_id, acc2.accountId, 'deferred item must reroute cleanly to acc2 after acc2 settles');

    let parentId = ext.handle.rootFolderId;
    for (let d = 0; d < 35; d++) {
      const nextFolder = fakeDrive.seedFolder(ext.handle.email, {
        name: `lvl-${d}`,
        parents: [parentId],
      });
      parentId = nextFolder.id;
    }
    const deepA = fakeDrive.seedFolder(ext.handle.email, { name: 'deep-a', parents: [parentId] });
    const deepB = fakeDrive.seedFolder(ext.handle.email, { name: 'deep-b', parents: [parentId] });
    fakeDrive.seedFile(ext.handle.email, { name: 'x.txt', parents: [deepA.id], content: 'x' });
    fakeDrive.seedFile(ext.handle.email, { name: 'y.txt', parents: [deepB.id], content: 'y' });

    const deepBarrier = fakeDrive.addBarrier({
      method: 'GET',
      pathRegex: '^/drive/v3/files\\?',
      account: ext.handle.email,
      once: true,
    });
    const deepJobA = await startImportDrive({
      folderIdOrUrl: deepA.id,
      destPath: '/deep-a',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      mode: 'copy',
      interactive: false,
      homeDir: env.homeDir,
      wait: false,
    });
    try {
      await fakeDrive.waitForBarrierHit(deepBarrier, 5_000);
      await assert.rejects(
        () =>
          startImportDrive({
            folderIdOrUrl: deepB.id,
            destPath: '/deep-b',
            poolId: 1,
            sourceAuthPath: ext.credPath,
            mode: 'copy',
            interactive: false,
            homeDir: env.homeDir,
            wait: false,
          }),
        (err: unknown) =>
          err instanceof ImportDriveError &&
          err.code === 'IMPORT_ALREADY_ACTIVE' &&
          err.httpStatus === 409
      );
      await cancelImportDriveJob(deepJobA.jobId);
    } finally {
      fakeDrive.releaseBarrier(deepBarrier);
    }
    await waitUntil(() => {
      const r = env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(deepJobA.jobId) as { status: string };
      return r.status === 'cancelled';
    });

    const inactivePauseId = 'astra-inactive-pause-clear';
    const pausePerm = fakeDrive.grantPermission(ext.handle.email, pendingFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: acc2.email,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, pause_reason, last_error, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 'USER_PAUSED', ?, ?)`
      )
      .run(
        inactivePauseId,
        '1 temporary Drive share(s) could not be revoked.',
        JSON.stringify({
          sourceFolderId: pendingFolder.id,
          destPath: '/ip',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          phase: 'paused',
          errorCode: 'SHARES_NOT_REVOKED',
          warnings: ['1 temporary Drive share(s) could not be revoked.'],
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(inactivePauseId, pendingFolder.id, acc2.accountId, pausePerm.id);

    const clearedPause = await pauseImportDriveJob(inactivePauseId);
    assert.equal(clearedPause.activeShareCount, 0);
    assert.equal(clearedPause.errorCode, null);
    assert.equal(clearedPause.lastError, null);
    assert.deepEqual(clearedPause.warnings, []);

    const inactiveCancelId = 'astra-inactive-cancel-clear';
    const cancelPerm = fakeDrive.grantPermission(ext.handle.email, pendingFolder.id, {
      type: 'user',
      role: 'reader',
      emailAddress: acc2.email,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, last_error, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', ?, ?)`
      )
      .run(
        inactiveCancelId,
        '1 temporary Drive share(s) could not be revoked.',
        JSON.stringify({
          sourceFolderId: pendingFolder.id,
          destPath: '/ic',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          phase: 'paused',
          errorCode: 'SHARES_NOT_REVOKED',
          warnings: ['1 temporary Drive share(s) could not be revoked.'],
          homeDir: env.homeDir,
        })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(inactiveCancelId, pendingFolder.id, acc2.accountId, cancelPerm.id);

    const clearedCancel = await cancelImportDriveJob(inactiveCancelId);
    assert.equal(clearedCancel.status, 'cancelled');
    assert.equal(clearedCancel.activeShareCount, 0);
    assert.equal(clearedCancel.errorCode, null);
    assert.equal(clearedCancel.lastError, null);
    assert.deepEqual(clearedCancel.warnings, []);
  });

  it('importDrive Item 5: preserves pending share intent across ambiguous retry->4xx and 404 permissions.list failures', async () => {
    const helpersMod = await import('../../src/server/drive/jobs/helpers.js');
    const acc = registerAccount('i5-acc', 'i5-acc@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const ext = registerExternalSourceAccount('i5-src@example.com');
    const folder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'i5-folder',
      parents: [ext.handle.rootFolderId],
    });

    const jobId = 'i5-pending-intent-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, metadata_json)
         VALUES (?, 'import_drive', 'running', 1, 'skip', 'copy', ?)`
      )
      .run(
        jobId,
        JSON.stringify({
          sourceFolderId: folder.id,
          destPath: '/i5',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          homeDir: env.homeDir,
        })
      );

    const { drive: sourceDrive } = tryLoadCachedSourceDriveNonInteractive(ext.credPath, 'drive', env.homeDir);
    assert.ok(sourceDrive);

    const createFault1 = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folder.id}/permissions`,
      account: ext.handle.email,
      failAfterSideEffect: {
        status: 500,
        message: 'Ambiguous 500 after Drive committed permission',
      },
      once: true,
    });
    const createFault2 = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folder.id}/permissions`,
      account: ext.handle.email,
      status: 403,
      reason: 'cannotShare',
      once: true,
      message: 'Definitive client error on retry after ambiguous attempt',
    });

    try {
      await assert.rejects(() =>
        helpersMod.ensureExternalFolderShareForJob({
          jobId,
          sourceDrive,
          sourceFolderId: folder.id,
          targetAccountId: acc.accountId,
          targetAccountEmail: acc.email,
        })
      );
    } finally {
      fakeDrive.removeFault(createFault1);
      fakeDrive.removeFault(createFault2);
    }

    assert.equal(
      helpersMod.countActiveJobShares(jobId),
      1,
      'pending share intent must stay persisted after an ambiguous retry followed by a definitive 4xx'
    );

    const list404Fault = fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${folder.id}/permissions`,
      account: ext.handle.email,
      status: 404,
      reason: 'notFound',
      message: 'Transient or missing-scope 404 on permissions.list',
    });
    try {
      const failedRevoke = await helpersMod.revokeExternalImportJobShares(jobId, sourceDrive);
      assert.equal(failedRevoke.failedCount, 1);
      assert.equal(
        helpersMod.countActiveJobShares(jobId),
        1,
        '404/410 on permissions.list must never mark a pending share intent as revoked'
      );
    } finally {
      fakeDrive.removeFault(list404Fault);
    }

    const recoveredRevoke = await helpersMod.revokeExternalImportJobShares(jobId, sourceDrive);
    assert.equal(recoveredRevoke.failedCount, 0);
    assert.equal(recoveredRevoke.revokedCount, 1);
    assert.equal(helpersMod.countActiveJobShares(jobId), 0);
  });

  it('Slice E 1A-4/1U-1/1U-5: crossPoolCopy and crossPoolMove surface SHARES_NOT_REVOKED, run cleanup-only resume, and preserve failed status', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('se-cp-src', 'se-cp-src@example.com', { poolId: 1 });
    const dst = registerAccount('se-cp-dst', 'se-cp-dst@example.com', { poolId: 2 });

    seedManagedFile({ id: 'se-copy-f1', account: src, virtualPath: '/copy-a.txt', content: 'copy-alpha', poolId: 1 });
    seedManagedFile({ id: 'se-move-f1', account: src, virtualPath: '/move-a.txt', content: 'move-alpha', poolId: 1 });
    const failFile1 = seedManagedFile({
      id: 'se-fail-f1',
      account: src,
      virtualPath: '/fail-ok.txt',
      content: 'fail-ok',
      poolId: 1,
    });
    const failFile2 = seedManagedFile({
      id: 'se-fail-f2',
      account: src,
      virtualPath: '/fail-bad.txt',
      content: 'fail-bad',
      poolId: 1,
    });

    const revokeFault = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${src.tsubasaRootFolderId}/permissions`,
      account: src.email,
      status: 500,
      message: 'Share revoke temporarily unavailable',
    });

    let copyRes: Awaited<ReturnType<typeof startCrossPoolCopy>>;
    let moveRes: Awaited<ReturnType<typeof startCrossPoolMove>>;
    let failedRes: Awaited<ReturnType<typeof startCrossPoolMove>>;
    try {
      copyRes = await startCrossPoolCopy({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'se-copy-f1' }],
        destDir: '/',
        wait: true,
      });

      assert.equal(copyRes.status, 'completed');
      assert.equal(copyRes.errorCode, 'SHARES_NOT_REVOKED');
      assert.equal(copyRes.activeShareCount, 1);
      assert.equal(copyRes.phase, null);
      assert.equal(copyRes.lastError, 'Copy completed, but 1 temporary Drive share(s) are still open.');

      moveRes = await startCrossPoolMove({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'se-move-f1' }],
        destDir: '/',
        wait: true,
      });

      assert.equal(moveRes.status, 'completed');
      assert.equal(moveRes.errorCode, 'SHARES_NOT_REVOKED');
      assert.equal(moveRes.activeShareCount, 1);
      assert.equal(moveRes.phase, null);
      assert.equal(moveRes.lastError, 'Move completed, but 1 temporary Drive share(s) are still open.');

      const badCopyFault = fakeDrive.addFault({
        method: 'POST',
        pathPrefix: `/drive/v3/files/${failFile2.driveFileId}/copy`,
        status: 403,
        reason: 'cannotCopyFile',
        message: 'Copy forbidden for fail-bad',
      });
      try {
        failedRes = await startCrossPoolMove({
          sourcePoolId: 1,
          destPoolId: 2,
          items: [
            { kind: 'file', id: 'se-fail-f1' },
            { kind: 'file', id: 'se-fail-f2' },
          ],
          destDir: '/',
          wait: true,
        });
      } finally {
        fakeDrive.removeFault(badCopyFault);
      }

      assert.ok(failFile1.driveFileId);
      assert.equal(failedRes.status, 'failed');
      assert.equal(failedRes.failedItems, 1);
      assert.equal(failedRes.errorCode, null);
      assert.equal(failedRes.activeShareCount, 1);
      assert.equal(failedRes.phase, null);
      assert.match(failedRes.lastError ?? '', /Copy forbidden for fail-bad/i);
    } finally {
      fakeDrive.removeFault(revokeFault);
    }

    const legacyMetaRow = env.sqlite
      .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ?')
      .get(copyRes.jobId) as { metadataJson: string };
    const strippedMeta = JSON.parse(legacyMetaRow.metadataJson) as Record<string, unknown>;
    delete strippedMeta.errorCode;
    env.sqlite
      .prepare('UPDATE transfer_jobs SET metadata_json = ? WHERE id = ?')
      .run(JSON.stringify(strippedMeta), copyRes.jobId);

    const quotaBeforeResume = (
      env.sqlite.prepare('SELECT quota_used_bytes as q FROM accounts WHERE id = ?').get(dst.accountId) as { q: number }
    ).q;
    const copyReqsBefore = fakeDrive.getRequests().filter((r) => r.path.endsWith('/copy')).length;

    const resumedCopy = await resumeCrossPoolMoveJob(copyRes.jobId, true);
    assert.equal(resumedCopy.status, 'completed');
    assert.equal(resumedCopy.errorCode, null);
    assert.equal(resumedCopy.activeShareCount, 0);
    assert.equal(resumedCopy.phase, null);
    assert.equal(resumedCopy.lastError, null);
    assert.equal(resumedCopy.queued, false);

    const resumedMove = await resumeCrossPoolMoveJob(moveRes.jobId, true);
    assert.equal(resumedMove.status, 'completed');
    assert.equal(resumedMove.errorCode, null);
    assert.equal(resumedMove.activeShareCount, 0);
    assert.equal(resumedMove.phase, null);
    assert.equal(resumedMove.lastError, null);

    const copyReqsAfter = fakeDrive.getRequests().filter((r) => r.path.endsWith('/copy')).length;
    assert.equal(copyReqsAfter, copyReqsBefore, 'cleanup-only resume must never recopy files');
    const quotaAfterResume = (
      env.sqlite.prepare('SELECT quota_used_bytes as q FROM accounts WHERE id = ?').get(dst.accountId) as { q: number }
    ).q;
    assert.equal(quotaAfterResume, quotaBeforeResume, 'cleanup-only resume must never alter target quota');
  });

  it('Slice E 1A-4/1U-5: accountEvacuate defers removeAfterEvacuate while shares remain open and removes on cleanup-only resume', async () => {
    const src = registerAccount('se-evac-src', 'se-evac-src@example.com', { poolId: 1 });
    registerAccount('se-evac-dst', 'se-evac-dst@example.com', { poolId: 1 });
    seedManagedFile({ id: 'se-evac-f1', account: src, virtualPath: '/evac-a.txt', content: 'evac-payload', poolId: 1 });

    const revokeFault = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${src.tsubasaRootFolderId}/permissions`,
      account: src.email,
      status: 500,
      message: 'Share revoke failed during evacuation',
    });

    let evacRes: Awaited<ReturnType<typeof startAccountEvacuation>>;
    try {
      evacRes = await startAccountEvacuation(src.accountId, { removeAfterEvacuate: true, wait: true });
      assert.ok(evacRes.jobId);
      assert.equal(evacRes.status, 'completed');
      assert.equal(evacRes.errorCode, 'SHARES_NOT_REVOKED');
      assert.equal(evacRes.activeShareCount, 1);
      assert.equal(evacRes.phase, null);
      assert.equal(evacRes.removed, false);
      assert.equal(
        evacRes.lastError,
        'Evacuation completed, but 1 temporary Drive share(s) are still open. Account removal deferred until shares are revoked.'
      );

      assert.ok(
        env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(src.accountId),
        'source account must stay in SQLite while shares need its credentials'
      );
      assert.ok(
        authPool.getRecord(src.accountId),
        'source OAuth credentials must stay in authPool while shares need revocation'
      );

      await assert.rejects(
        () => startAccountEvacuation(src.accountId, { removeAfterEvacuate: true, wait: true }),
        (err: unknown) =>
          err instanceof AccountHasActiveSharesError &&
          err.code === 'SHARES_NOT_REVOKED' &&
          err.activeShareCount === 1
      );
    } finally {
      fakeDrive.removeFault(revokeFault);
    }

    const copyReqsBefore = fakeDrive.getRequests().filter((r) => r.path.endsWith('/copy')).length;
    const resumed = await resumeAccountEvacuationJob(evacRes.jobId!, true);
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.errorCode, null);
    assert.equal(resumed.activeShareCount, 0);
    assert.equal(resumed.phase, null);
    assert.equal(resumed.lastError, null);
    assert.equal(resumed.removed, true);

    const copyReqsAfter = fakeDrive.getRequests().filter((r) => r.path.endsWith('/copy')).length;
    assert.equal(copyReqsAfter, copyReqsBefore, 'cleanup-only evacuation resume must never recopy files');
    assert.equal(env.sqlite.prepare('SELECT id FROM accounts WHERE id = ?').get(src.accountId), undefined);
    assert.equal(authPool.getRecord(src.accountId), undefined);
  });

  it('Slice E recovery: widens stale SHARES_NOT_REVOKED and stale phase normalization across internal and import jobs', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('se-rec-src', 'se-rec-src@example.com', { poolId: 1 });
    const dst = registerAccount('se-rec-dst', 'se-rec-dst@example.com', { poolId: 2 });

    const permRes = await fakeDrive.getState();
    assert.ok(permRes.accounts.length >= 2);

    const insertJob = env.sqlite.prepare(
      `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, account_id, last_error, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    insertJob.run(
      'rec-stale-move',
      'cross_pool_move',
      'completed',
      2,
      1,
      null,
      'Move completed, but 1 temporary Drive share(s) are still open.',
      JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: 'revoking_shares', errorCode: 'SHARES_NOT_REVOKED' })
    );
    insertJob.run(
      'rec-stale-copy',
      'cross_pool_copy',
      'completed',
      2,
      1,
      null,
      'Copy completed, but 2 temporary Drive share(s) are still open.',
      JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: 'transferring', errorCode: 'SHARES_NOT_REVOKED' })
    );
    insertJob.run(
      'rec-stale-evac',
      'account_evacuate',
      'completed',
      1,
      null,
      src.accountId,
      'Evacuation completed, but 1 temporary Drive share(s) are still open.',
      JSON.stringify({ sourceAccountId: src.accountId, removeAfterEvacuate: false, phase: 'revoking_shares', errorCode: 'SHARES_NOT_REVOKED' })
    );
    insertJob.run(
      'rec-running-move',
      'cross_pool_move',
      'running',
      2,
      1,
      null,
      null,
      JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: 'transferring', errorCode: null })
    );
    insertJob.run(
      'rec-active-share-copy',
      'cross_pool_copy',
      'completed',
      2,
      1,
      null,
      'Copy completed, but 1 temporary Drive share(s) are still open.',
      JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: 'revoking_shares', errorCode: 'SHARES_NOT_REVOKED' })
    );

    const helpersMod = await import('../../src/server/drive/jobs/helpers.js');
    await helpersMod.ensureFolderShareForJob({
      jobId: 'rec-active-share-copy',
      sourceAccountId: src.accountId,
      sourceFolderId: src.tsubasaRootFolderId,
      targetAccountId: dst.accountId,
      targetAccountEmail: dst.email,
    });

    const summary = await recoverOrphanedTransferJobsOnStartup();
    assert.equal(summary.recoveredJobs, 1);
    assert.ok(summary.revokedShares >= 1);
    assert.equal(summary.failedShareRevocations, 0);

    for (const id of ['rec-stale-move', 'rec-stale-copy', 'rec-stale-evac', 'rec-active-share-copy']) {
      const row = env.sqlite
        .prepare('SELECT status, last_error as lastError, metadata_json as metadataJson FROM transfer_jobs WHERE id = ?')
        .get(id) as { status: string; lastError: string | null; metadataJson: string };
      const meta = JSON.parse(row.metadataJson) as Record<string, unknown>;
      assert.equal(row.status, 'completed', `${id} must remain completed`);
      assert.equal(row.lastError, null, `${id} must clear share warning`);
      assert.equal(meta.errorCode, null, `${id} must clear SHARES_NOT_REVOKED`);
      assert.equal(meta.phase, null, `${id} must clear stale phase`);
    }

    const pausedMove = env.sqlite
      .prepare("SELECT status, metadata_json as metadataJson FROM transfer_jobs WHERE id = 'rec-running-move'")
      .get() as { status: string; metadataJson: string };
    assert.equal(pausedMove.status, 'paused');
    assert.equal((JSON.parse(pausedMove.metadataJson) as Record<string, unknown>).phase, null);
  });

  it('Slice E 1U-4: bumps pool revisions immediately on committed catalog mutations before share revocation and post-commit deletes', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const p1Src = registerAccount('se-rev-p1a', 'se-rev-p1a@example.com', { poolId: 1 });
    const p1Dst = registerAccount('se-rev-p1b', 'se-rev-p1b@example.com', { poolId: 1 });
    const p2Dst = registerAccount('se-rev-p2', 'se-rev-p2@example.com', { poolId: 2 });

    seedManagedFile({ id: 'se-rev-move-f1', account: p1Src, virtualPath: '/rev-move.txt', content: 'rev-move', poolId: 1 });
    seedLocalFolder(1, '/empty-folder');

    const moveRevBeforeSrc = getPoolRevision(1);
    const moveRevBeforeDst = getPoolRevision(2);
    const moveShareBarrier = fakeDrive.addBarrier({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${p1Src.tsubasaRootFolderId}/permissions`,
      account: p1Src.email,
      once: true,
    });
    const movePromise = startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'file', id: 'se-rev-move-f1' }],
      destDir: '/',
      wait: true,
    });
    try {
      await fakeDrive.waitForBarrierHit(moveShareBarrier, 5_000);
      assert.ok(getPoolRevision(2) > moveRevBeforeDst, 'crossPoolMove must bump dest pool revision before share revocation');
      assert.ok(getPoolRevision(1) > moveRevBeforeSrc, 'crossPoolMove must bump source pool revision before share revocation');
    } finally {
      fakeDrive.releaseBarrier(moveShareBarrier);
    }
    await movePromise;

    const emptyCopyRevBefore = getPoolRevision(2);
    await startCrossPoolCopy({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'folder', id: '1:/empty-folder' }],
      destDir: '/',
      wait: true,
    });
    assert.ok(getPoolRevision(2) > emptyCopyRevBefore, 'empty folder cross-pool copy must bump dest pool revision');

    seedManagedFile({ id: 'se-rev-evac-f1', account: p1Src, virtualPath: '/rev-evac.txt', content: 'rev-evac', poolId: 1 });
    const evacRevBefore = getPoolRevision(1);
    const evacShareBarrier = fakeDrive.addBarrier({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${p1Src.tsubasaRootFolderId}/permissions`,
      account: p1Src.email,
      once: true,
    });
    const evacPromise = startAccountEvacuation(p1Src.accountId, { keepEnabled: true, wait: true });
    try {
      await fakeDrive.waitForBarrierHit(evacShareBarrier, 5_000);
      assert.ok(getPoolRevision(1) > evacRevBefore, 'accountEvacuate must bump pool revision before share revocation');
    } finally {
      fakeDrive.releaseBarrier(evacShareBarrier);
    }
    await evacPromise;

    const ext = registerExternalSourceAccount('se-rev-ext@example.com');
    const extFolder = fakeDrive.seedFolder(ext.handle.email, { name: 'rev-import', parents: [ext.handle.rootFolderId] });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'imp.txt',
      parents: [extFolder.id],
      content: 'rev-import-data',
    });
    const impRevBefore = getPoolRevision(1);
    const impShareBarrier = fakeDrive.addBarrier({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${extFolder.id}/permissions`,
      account: ext.handle.email,
      once: true,
    });
    const impPromise = startImportDrive({
      folderIdOrUrl: extFolder.id,
      destPath: '/rev-imp',
      poolId: 1,
      sourceAuthPath: ext.credPath,
      homeDir: env.homeDir,
      wait: true,
    });
    try {
      await fakeDrive.waitForBarrierHit(impShareBarrier, 5_000);
      assert.ok(getPoolRevision(1) > impRevBefore, 'importDrive must bump pool revision before share revocation');
    } finally {
      fakeDrive.releaseBarrier(impShareBarrier);
    }
    await impPromise;

    const rebalFile = seedManagedFile({
      id: 'se-rev-rebal-f1',
      account: p1Dst,
      virtualPath: '/rev-rebal.txt',
      content: 'rev-rebal-data',
      poolId: 1,
    });
    const rebalRevBefore = getPoolRevision(1);
    const rebalDeleteFault = fakeDrive.addFault({
      method: 'DELETE',
      pathRegex: `^/drive/v3/files/${rebalFile.driveFileId}(?:\\?|$)`,
      account: p1Dst.email,
      status: 500,
      message: 'Post-commit source delete failure',
    });
    try {
      await rebalanceFile('se-rev-rebal-f1', p1Src.accountId);
    } finally {
      fakeDrive.removeFault(rebalDeleteFault);
    }
    assert.ok(
      getPoolRevision(1) > rebalRevBefore,
      'rebalance must bump pool revision after SQLite commit even when source delete fails'
    );
    assert.ok(p2Dst.accountId);
  });

  it('Slice E 2U-1: records drive_md5 vs not_observed honestly across crossPoolMove, accountEvacuate, importDrive, and resumableUpload', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const p1a = registerAccount('se-hash-p1a', 'se-hash-p1a@example.com', { poolId: 1 });
    const p1b = registerAccount('se-hash-p1b', 'se-hash-p1b@example.com', { poolId: 1 });
    const p2 = registerAccount('se-hash-p2', 'se-hash-p2@example.com', { poolId: 2 });

    const fObserved = seedManagedFile({ id: 'se-h-obs', account: p1a, virtualPath: '/h-obs.txt', content: 'observed-md5', poolId: 1 });
    const fOmittedMove = seedManagedFile({ id: 'se-h-omit-m', account: p1a, virtualPath: '/h-omit-m.txt', content: 'omitted-move', poolId: 1 });
    const fOmittedEvac = seedManagedFile({ id: 'se-h-omit-e', account: p1a, virtualPath: '/h-omit-e.txt', content: 'omitted-evac', poolId: 1 });

    const readItemHash = (jobId: string) =>
      env.sqlite
        .prepare(
          `SELECT verified_hash as verifiedHash, verified_hash_source as verifiedHashSource
           FROM transfer_job_items WHERE job_id = ? LIMIT 1`
        )
        .get(jobId) as { verifiedHash: string | null; verifiedHashSource: string | null };

    const obsMove = await startCrossPoolMove({
      sourcePoolId: 1,
      destPoolId: 2,
      items: [{ kind: 'file', id: 'se-h-obs' }],
      destDir: '/',
      wait: true,
    });
    assert.equal(obsMove.status, 'completed');
    assert.deepEqual(readItemHash(obsMove.jobId), {
      verifiedHash: fObserved.hash,
      verifiedHashSource: 'drive_md5',
    });

    const omitCopyFault = fakeDrive.addFault({
      method: 'POST',
      pathRegex: '^/drive/v3/files/[^/]+/copy(?:\\?|$)',
      omitMd5: true,
    });
    try {
      const omitMove = await startCrossPoolMove({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'se-h-omit-m' }],
        destDir: '/',
        wait: true,
      });
      assert.equal(omitMove.status, 'completed');
      assert.deepEqual(readItemHash(omitMove.jobId), {
        verifiedHash: null,
        verifiedHashSource: 'not_observed',
      });
      const movedFileRow = env.sqlite.prepare('SELECT hash FROM files WHERE id = ?').get('se-h-omit-m') as { hash: string | null };
      assert.equal(movedFileRow.hash, fOmittedMove.hash, 'files.hash fallback must stay intact on crossPoolMove');

      const omitEvac = await startAccountEvacuation(p1a.accountId, { keepEnabled: true, wait: true });
      assert.equal(omitEvac.status, 'completed');
      assert.ok(omitEvac.jobId);
      assert.deepEqual(readItemHash(omitEvac.jobId), {
        verifiedHash: null,
        verifiedHashSource: 'not_observed',
      });
      const evacFileRow = env.sqlite.prepare('SELECT hash FROM files WHERE id = ?').get('se-h-omit-e') as { hash: string | null };
      assert.equal(evacFileRow.hash, fOmittedEvac.hash, 'files.hash fallback must stay intact on accountEvacuate');

      const ext = registerExternalSourceAccount('se-hash-ext@example.com');
      const zeroFolder = fakeDrive.seedFolder(ext.handle.email, { name: 'zero-imp', parents: [ext.handle.rootFolderId] });
      fakeDrive.seedFile(ext.handle.email, { name: 'empty.bin', parents: [zeroFolder.id], content: Buffer.alloc(0) });
      const zeroImport = await startImportDrive({
        folderIdOrUrl: zeroFolder.id,
        destPath: '/zero-imp',
        poolId: 1,
        sourceAuthPath: ext.credPath,
        homeDir: env.homeDir,
        wait: true,
      });
      assert.equal(zeroImport.status, 'completed');
      assert.deepEqual(readItemHash(zeroImport.jobId), {
        verifiedHash: null,
        verifiedHashSource: 'not_observed',
      });
      const zeroFileRow = env.sqlite
        .prepare("SELECT hash FROM files WHERE pool_id = 1 AND virtual_path = '/zero-imp/empty.bin'")
        .get() as { hash: string | null };
      assert.equal(zeroFileRow.hash, md5Hex(Buffer.alloc(0)), 'files.hash fallback must stay intact on importDrive');

      const nonEmptyFolder = fakeDrive.seedFolder(ext.handle.email, { name: 'strict-imp', parents: [ext.handle.rootFolderId] });
      fakeDrive.seedFile(ext.handle.email, { name: 'strict.bin', parents: [nonEmptyFolder.id], content: 'strict-bytes' });
      const strictImport = await startImportDrive({
        folderIdOrUrl: nonEmptyFolder.id,
        destPath: '/strict-imp',
        poolId: 1,
        sourceAuthPath: ext.credPath,
        homeDir: env.homeDir,
        wait: true,
      });
      assert.equal(
        strictImport.status,
        'failed',
        'importDrive must preserve requireObservedMetadata: true for non-empty files'
      );
    } finally {
      fakeDrive.removeFault(omitCopyFault);
    }

    const payload = Buffer.from('chunked-upload-hash-test');
    const payloadMd5 = md5Hex(payload);

    const initObs = await initChunkedResumableUpload({
      virtualPath: '/up-obs.bin',
      sizeBytes: payload.length,
      poolId: 2,
      targetAccountId: p2.accountId,
      expectedMd5: payloadMd5,
    });
    assert.equal(initObs.skipped, false);
    const upObs = await uploadResumableChunk({
      jobId: initObs.jobId,
      contentRangeHeader: `bytes 0-${payload.length - 1}/${payload.length}`,
      bodyStream: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(payload);
          c.close();
        },
      }),
    });
    assert.equal(upObs.completed, true);
    assert.deepEqual(readItemHash(initObs.jobId), {
      verifiedHash: payloadMd5,
      verifiedHashSource: 'drive_md5',
    });

    const omitUploadFault = fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      omitMd5: true,
    });
    try {
      const initOmit = await initChunkedResumableUpload({
        virtualPath: '/up-omit.bin',
        sizeBytes: payload.length,
        poolId: 2,
        targetAccountId: p2.accountId,
        expectedMd5: payloadMd5,
      });
      assert.equal(initOmit.skipped, false);
      const upOmit = await uploadResumableChunk({
        jobId: initOmit.jobId,
        contentRangeHeader: `bytes 0-${payload.length - 1}/${payload.length}`,
        bodyStream: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(payload);
            c.close();
          },
        }),
      });
      assert.equal(upOmit.completed, true);
      assert.equal(upOmit.file?.hash, payloadMd5, 'files.hash fallback must stay intact on resumableUpload');
      assert.deepEqual(readItemHash(initOmit.jobId), {
        verifiedHash: null,
        verifiedHashSource: 'not_observed',
      });
    } finally {
      fakeDrive.removeFault(omitUploadFault);
    }
    assert.ok(p1b.accountId);
  });

  it('Remediation Wave A #1: cancellation arriving after an item failure preserves failed status and resumability in crossPoolMove and accountEvacuate', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('rwa1-src', 'rwa1-src@example.com', { poolId: 1 });
    registerAccount('rwa1-peer', 'rwa1-peer@example.com', { poolId: 1 });
    registerAccount('rwa1-dst', 'rwa1-dst@example.com', { poolId: 2 });

    const moveFail = seedManagedFile({ id: 'rwa1-m1', account: src, virtualPath: '/a-fail.txt', content: 'm1', poolId: 1 });
    const moveWait = seedManagedFile({ id: 'rwa1-m2', account: src, virtualPath: '/b-wait.txt', content: 'm2', poolId: 1 });

    const moveFailFault = fakeDrive.addFault({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${moveFail.driveFileId}/copy(?:\\?|$)`,
      status: 403,
      reason: 'cannotCopyFile',
      message: 'Move failure preserved across cancel',
    });
    const moveBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${moveWait.driveFileId}/copy(?:\\?|$)`,
      once: true,
    });

    let moveJobId: string;
    try {
      const started = await startCrossPoolMove({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [
          { kind: 'file', id: 'rwa1-m1' },
          { kind: 'file', id: 'rwa1-m2' },
        ],
        destDir: '/',
        wait: false,
      });
      moveJobId = started.jobId;
      const worker = resumeCrossPoolMoveJob(moveJobId, true);
      await fakeDrive.waitForBarrierHit(moveBarrier, 5_000);
      await waitUntil(() => {
        const row = env.sqlite
          .prepare("SELECT status FROM transfer_job_items WHERE job_id = ? AND source_file_id = 'rwa1-m1'")
          .get(moveJobId) as { status: string } | undefined;
        return row?.status === 'failed';
      });
      await cancelCrossPoolMoveJob(moveJobId);
      fakeDrive.releaseBarrier(moveBarrier);
      const outcome = await worker;
      assert.equal(outcome.status, 'failed');
      assert.equal(outcome.failedItems, 1);
      assert.equal(outcome.errorCode, null);
      assert.equal(outcome.phase, null);
      assert.match(outcome.lastError ?? '', /Move failure preserved across cancel/i);
    } finally {
      fakeDrive.releaseBarrier(moveBarrier);
      fakeDrive.removeFault(moveFailFault);
    }

    const resumedMove = await resumeCrossPoolMoveJob(moveJobId, true);
    assert.equal(resumedMove.status, 'completed');
    assert.equal(resumedMove.failedItems, 0);

    const evacFail = seedManagedFile({ id: 'rwa1-e1', account: src, virtualPath: '/e-fail.txt', content: 'e1-bigger', poolId: 1 });
    const evacWait = seedManagedFile({ id: 'rwa1-e2', account: src, virtualPath: '/e-wait.txt', content: 'e2', poolId: 1 });

    const evacFailFault = fakeDrive.addFault({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${evacFail.driveFileId}/copy(?:\\?|$)`,
      status: 403,
      reason: 'cannotCopyFile',
      message: 'Evac failure preserved across cancel',
    });
    const evacBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${evacWait.driveFileId}/copy(?:\\?|$)`,
      once: true,
    });

    let evacJobId: string;
    try {
      const started = await startAccountEvacuation(src.accountId, { keepEnabled: true, wait: false });
      assert.ok(started.jobId);
      evacJobId = started.jobId;
      const worker = resumeAccountEvacuationJob(evacJobId, true);
      await fakeDrive.waitForBarrierHit(evacBarrier, 5_000);
      await waitUntil(() => {
        const row = env.sqlite
          .prepare("SELECT status FROM transfer_job_items WHERE job_id = ? AND source_file_id = 'rwa1-e1'")
          .get(evacJobId) as { status: string } | undefined;
        return row?.status === 'failed';
      });
      await cancelAccountEvacuationJob(evacJobId);
      fakeDrive.releaseBarrier(evacBarrier);
      const outcome = await worker;
      assert.equal(outcome.status, 'failed');
      assert.equal(outcome.failedItems, 1);
      assert.equal(outcome.errorCode, null);
      assert.equal(outcome.phase, null);
      assert.match(outcome.lastError ?? '', /Evac failure preserved across cancel/i);
    } finally {
      fakeDrive.releaseBarrier(evacBarrier);
      fakeDrive.removeFault(evacFailFault);
    }

    const resumedEvac = await resumeAccountEvacuationJob(evacJobId, true);
    assert.equal(resumedEvac.status, 'completed');
    assert.equal(resumedEvac.failedItems, 0);
  });

  it('Remediation Wave A #2/#3: absent-account credential removal throws AccountHasActiveSharesError when unrevoked shares exist', async () => {
    const src = registerAccount('rwa2-src', 'rwa2-src@example.com', { poolId: 1 });
    const dst = registerAccount('rwa2-dst', 'rwa2-dst@example.com', { poolId: 1 });

    env.sqlite
      .prepare("INSERT INTO transfer_jobs (id, kind, status, pool_id) VALUES ('rwa2-job', 'account_evacuate', 'completed', 1)")
      .run();
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES ('rwa2-job', ?, ?, 'perm-orphan-1', ?)`
      )
      .run(src.tsubasaRootFolderId, dst.accountId, src.accountId);

    env.sqlite.prepare('DELETE FROM accounts WHERE id = ?').run(src.accountId);

    await assert.rejects(
      () => startAccountEvacuation(src.accountId, { removeAfterEvacuate: true, wait: true }),
      (err: unknown) =>
        err instanceof AccountHasActiveSharesError &&
        err.code === 'SHARES_NOT_REVOKED' &&
        err.activeShareCount === 1
    );
    assert.ok(authPool.getRecord(src.accountId), 'absent-account credentials must remain in authPool while shares are open');

    const tokenFile = path.join(env.homeDir, '.oauths', `${src.accountId}.tokens.json`);
    fs.rmSync(tokenFile, { force: true });
    authPool.scan();
    assert.equal(authPool.getRecord(src.accountId)?.authorized, false);

    await assert.rejects(
      () =>
        startAccountEvacuation(src.accountId, {
          removeAfterEvacuate: true,
          credentialOnlyPoolId: 1,
          wait: true,
        }),
      (err: unknown) =>
        err instanceof AccountHasActiveSharesError &&
        err.code === 'SHARES_NOT_REVOKED' &&
        err.activeShareCount === 1
    );
    assert.ok(authPool.getRecord(src.accountId), 'credential-only removal must not delete authPool credentials while shares are open');
  });

  it('Remediation Wave A #4: importDrive clears verified_hash and verified_hash_source on early conflict skip and pre-commit exceptions', async () => {
    const acc = registerAccount('rwa4-acc', 'rwa4-acc@example.com', { poolId: 1 });
    const ext = registerExternalSourceAccount('rwa4-ext@example.com');
    const folder = fakeDrive.seedFolder(ext.handle.email, { name: 'rwa4', parents: [ext.handle.rootFolderId] });
    const skipSrc = fakeDrive.seedFile(ext.handle.email, {
      name: 'skip.txt',
      parents: [folder.id],
      content: 'skip-src',
    });
    const failSrc = fakeDrive.seedFile(ext.handle.email, {
      name: 'fail-commit.txt',
      parents: [folder.id],
      content: 'fail-commit-src',
    });

    seedManagedFile({ id: 'rwa4-existing', account: acc, virtualPath: '/rwa4/skip.txt', content: 'existing', poolId: 1 });

    const jobId = 'rwa4-job';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES (?, 'import_drive', 'paused', 1, 'skip', 'copy', 2, ?, ?)`
      )
      .run(
        jobId,
        skipSrc.content.length + failSrc.content.length,
        JSON.stringify({
          sourceFolderId: folder.id,
          isRootTarget: false,
          destPath: '/rwa4',
          sourceAuthPath: ext.credPath,
          sourceScopeMode: 'drive',
          sourceEmail: ext.handle.email,
          sourcePermissionId: ext.handle.permissionId,
          mode: 'copy',
          conflictMode: 'skip',
          homeDir: env.homeDir,
          phase: 'paused',
          scanCompleted: true,
        })
      );

    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (
           id, job_id, status, target_account_id, source_drive_file_id, source_parent_id,
           dest_drive_file_id, virtual_path, file_name, mime_type, size_bytes,
           expected_hash, verified_hash, verified_hash_source, transfer_mode
         ) VALUES
           ('rwa4-item-skip', ?, 'pending', ?, ?, ?, 'stale-drv-id', '/rwa4/skip.txt', 'skip.txt', 'text/plain', ?, ?, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'drive_md5', 'copy'),
           ('rwa4-item-fail', ?, 'pending', ?, ?, ?, NULL, '/rwa4/fail-commit.txt', 'fail-commit.txt', 'text/plain', ?, ?, NULL, NULL, 'copy')`
      )
      .run(
        jobId,
        acc.accountId,
        skipSrc.id,
        folder.id,
        skipSrc.content.length,
        md5Hex(skipSrc.content),
        jobId,
        acc.accountId,
        failSrc.id,
        folder.id,
        failSrc.content.length,
        md5Hex(failSrc.content)
      );

    const copyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${failSrc.id}/copy(?:\\?|$)`,
      once: true,
    });
    try {
      const resumePromise = resumeImportDriveJob(jobId, { wait: true });
      await fakeDrive.waitForBarrierHit(copyBarrier, 5_000);
      env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(acc.accountId);
      fakeDrive.releaseBarrier(copyBarrier);
      const result = await resumePromise;
      assert.equal(result.status, 'failed');
    } finally {
      fakeDrive.releaseBarrier(copyBarrier);
    }

    const skipRow = env.sqlite
      .prepare(
        `SELECT status, dest_drive_file_id as destDriveFileId, verified_hash as verifiedHash,
                verified_hash_source as verifiedHashSource
         FROM transfer_job_items WHERE id = 'rwa4-item-skip'`
      )
      .get();
    assert.deepEqual(skipRow, {
      status: 'skipped',
      destDriveFileId: null,
      verifiedHash: null,
      verifiedHashSource: null,
    });

    const failRow = env.sqlite
      .prepare(
        `SELECT status, verified_hash as verifiedHash, verified_hash_source as verifiedHashSource
         FROM transfer_job_items WHERE id = 'rwa4-item-fail'`
      )
      .get();
    assert.deepEqual(failRow, {
      status: 'failed',
      verifiedHash: null,
      verifiedHashSource: null,
    });
  });

  it('Remediation Wave A #5: concurrent jobs sharing a folder permission keep Drive access live until the last job revokes', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('rwa5-src', 'rwa5-src@example.com', { poolId: 1 });
    const dst = registerAccount('rwa5-dst', 'rwa5-dst@example.com', { poolId: 2 });

    seedManagedFile({ id: 'rwa5-f1', account: src, virtualPath: '/f1.txt', content: 'job-a-data', poolId: 1 });
    const f2 = seedManagedFile({ id: 'rwa5-f2', account: src, virtualPath: '/f2.txt', content: 'job-b-data', poolId: 1 });

    const jobBBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${f2.driveFileId}/copy(?:\\?|$)`,
      once: true,
    });

    let jobBWorker: Promise<Awaited<ReturnType<typeof startCrossPoolCopy>>> | undefined;
    try {
      const jobBStart = await startCrossPoolCopy({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'rwa5-f2' }],
        destDir: '/',
        wait: false,
      });
      jobBWorker = resumeCrossPoolMoveJob(jobBStart.jobId, true);
      await fakeDrive.waitForBarrierHit(jobBBarrier, 5_000);

      const jobAOutcome = await startCrossPoolCopy({
        sourcePoolId: 1,
        destPoolId: 2,
        items: [{ kind: 'file', id: 'rwa5-f1' }],
        destDir: '/',
        wait: true,
      });
      assert.equal(jobAOutcome.status, 'completed');
      assert.equal(jobAOutcome.activeShareCount, 0);

      const rootAfterJobA = fakeDrive.getState().files.find((f) => f.id === src.tsubasaRootFolderId);
      assert.ok(
        rootAfterJobA?.permissions.some((p) => p.emailAddress === dst.email),
        'sibling Job B Drive permission must stay live when Job A finishes first'
      );

      fakeDrive.releaseBarrier(jobBBarrier);
      const jobBOutcome = await jobBWorker;
      assert.equal(jobBOutcome.status, 'completed');
      assert.equal(jobBOutcome.activeShareCount, 0);

      const rootAfterJobB = fakeDrive.getState().files.find((f) => f.id === src.tsubasaRootFolderId);
      assert.equal(
        rootAfterJobB?.permissions.some((p) => p.emailAddress === dst.email),
        false,
        'shared Drive permission must be deleted once the last active job revokes'
      );
    } finally {
      fakeDrive.releaseBarrier(jobBBarrier);
      await jobBWorker?.catch(() => {});
    }
  });

  it('Remediation Wave A #6: unavailable source credentials during cleanup-only resume do not throw or leak phase revoking_shares', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('rwa6-src', 'rwa6-src@example.com', { poolId: 1 });
    const dst = registerAccount('rwa6-dst', 'rwa6-dst@example.com', { poolId: 2 });

    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, metadata_json)
         VALUES ('rwa6-copy', 'cross_pool_copy', 'completed', 2, 1, ?)`
      )
      .run(JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: null, errorCode: 'SHARES_NOT_REVOKED' }));
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, metadata_json)
         VALUES ('rwa6-evac', 'account_evacuate', 'completed', 1, ?, ?)`
      )
      .run(src.accountId, JSON.stringify({ sourceAccountId: src.accountId, removeAfterEvacuate: false, phase: null, errorCode: 'SHARES_NOT_REVOKED' }));

    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
         VALUES
           ('rwa6-copy', ?, ?, ?, ?),
           ('rwa6-evac', ?, ?, ?, ?)`
      )
      .run(
        src.tsubasaRootFolderId,
        dst.accountId,
        `pending:${dst.email}`,
        src.accountId,
        src.tsubasaRootFolderId,
        dst.accountId,
        `pending:${dst.email}`,
        src.accountId
      );

    authPool.removeAccount(src.accountId);

    const copyRes = await resumeCrossPoolMoveJob('rwa6-copy', true);
    assert.equal(copyRes.status, 'completed');
    assert.equal(copyRes.phase, null);
    assert.equal(copyRes.errorCode, 'SHARES_NOT_REVOKED');
    assert.equal(copyRes.activeShareCount, 1);

    const evacRes = await resumeAccountEvacuationJob('rwa6-evac', true);
    assert.equal(evacRes.status, 'completed');
    assert.equal(evacRes.phase, null);
    assert.equal(evacRes.errorCode, 'SHARES_NOT_REVOKED');
    assert.equal(evacRes.activeShareCount, 1);
  });

  it('Reverify micro-fix #1: clears stale verified_hash and verified_hash_source on running transition in crossPoolMove and accountEvacuate', async () => {
    createPool(2, 'Pool 2', 'pool-2');
    const src = registerAccount('rv1-src', 'rv1-src@example.com', { poolId: 1 });
    const peer = registerAccount('rv1-peer', 'rv1-peer@example.com', { poolId: 1 });
    const dst = registerAccount('rv1-dst', 'rv1-dst@example.com', { poolId: 2 });

    const moveSeed = seedManagedFile({
      id: 'rv1-move-f1',
      account: src,
      virtualPath: '/rv1-move.txt',
      content: 'rv1-move-bytes',
      poolId: 1,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES ('rv1-move-job', 'cross_pool_move', 'paused', 2, 1, 'reject', 'copy', 1, ?, ?)`
      )
      .run(
        moveSeed.sizeBytes,
        JSON.stringify({ sourceFolderPaths: [], destFolderPaths: [], conflictMode: 'reject', phase: null, errorCode: null })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (
           id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id,
           virtual_path, file_name, mime_type, size_bytes, expected_hash, verified_hash, verified_hash_source, transfer_mode
         ) VALUES (
           'rv1-move-item', 'rv1-move-job', 'pending', ?, ?, 'rv1-move-f1', ?, '/rv1-move.txt', 'rv1-move.txt',
           'application/octet-stream', ?, ?, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'drive_md5', 'copy'
         )`
      )
      .run(src.accountId, dst.accountId, moveSeed.driveFileId, moveSeed.sizeBytes, moveSeed.hash);

    const moveBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${moveSeed.driveFileId}/copy(?:\\?|$)`,
      once: true,
    });
    try {
      const movePromise = resumeCrossPoolMoveJob('rv1-move-job', true);
      await fakeDrive.waitForBarrierHit(moveBarrier, 5_000);
      const runningRow = env.sqlite
        .prepare(
          `SELECT status, verified_hash as verifiedHash, verified_hash_source as verifiedHashSource
           FROM transfer_job_items WHERE id = 'rv1-move-item'`
        )
        .get();
      assert.deepEqual(runningRow, {
        status: 'running',
        verifiedHash: null,
        verifiedHashSource: null,
      });
      fakeDrive.releaseBarrier(moveBarrier);
      const completed = await movePromise;
      assert.equal(completed.status, 'completed');
    } finally {
      fakeDrive.releaseBarrier(moveBarrier);
    }

    const evacSeed = seedManagedFile({
      id: 'rv1-evac-f1',
      account: peer,
      virtualPath: '/rv1-evac.txt',
      content: 'already-moved-elsewhere',
      poolId: 1,
    });
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, conflict_policy, mode, total_items, total_bytes, metadata_json)
         VALUES ('rv1-evac-job', 'account_evacuate', 'paused', 1, ?, 'replace', 'copy', 1, ?, ?)`
      )
      .run(
        src.accountId,
        evacSeed.sizeBytes,
        JSON.stringify({ sourceAccountId: src.accountId, removeAfterEvacuate: false, phase: null, errorCode: null })
      );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (
           id, job_id, status, source_account_id, target_account_id, source_file_id, source_drive_file_id,
           virtual_path, file_name, mime_type, size_bytes, expected_hash, verified_hash, verified_hash_source, transfer_mode
         ) VALUES (
           'rv1-evac-item', 'rv1-evac-job', 'pending', ?, ?, 'rv1-evac-f1', ?, '/rv1-evac.txt', 'rv1-evac.txt',
           'application/octet-stream', ?, ?, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'drive_md5', 'copy'
         )`
      )
      .run(src.accountId, peer.accountId, evacSeed.driveFileId, evacSeed.sizeBytes, evacSeed.hash);

    const evacDone = await resumeAccountEvacuationJob('rv1-evac-job', true);
    assert.equal(evacDone.status, 'completed');
    const evacRow = env.sqlite
      .prepare(
        `SELECT status, verified_hash as verifiedHash, verified_hash_source as verifiedHashSource
         FROM transfer_job_items WHERE id = 'rv1-evac-item'`
      )
      .get();
    assert.deepEqual(evacRow, {
      status: 'completed',
      verifiedHash: null,
      verifiedHashSource: null,
    });
  });

  it('Reverify micro-fix #2: tracks ownership when reusing another job unrevoked temporary share so cleanup-only resume preserves live access', async () => {
    const acc = registerAccount('rv2-acc', 'rv2-acc@example.com', { poolId: 1, quotaLimitBytes: 2 * GIB });
    const ext = registerExternalSourceAccount('rv2-ext@example.com');
    const folder = fakeDrive.seedFolder(ext.handle.email, { name: 'rv2-shared', parents: [ext.handle.rootFolderId] });
    const srcFile = fakeDrive.seedFile(ext.handle.email, {
      name: 'shared.bin',
      parents: [folder.id],
      content: 'reused-temp-share-content',
    });

    const revokeFault = fakeDrive.addFault({
      method: 'DELETE',
      pathPrefix: `/drive/v3/files/${folder.id}/permissions`,
      account: ext.handle.email,
      status: 500,
      message: 'Job 1 share revoke failed',
    });

    let job1: Awaited<ReturnType<typeof startImportDrive>>;
    try {
      job1 = await startImportDrive({
        folderIdOrUrl: folder.id,
        destPath: '/rv2-a',
        poolId: 1,
        sourceAuthPath: ext.credPath,
        homeDir: env.homeDir,
        wait: true,
      });
      assert.equal(job1.status, 'completed');
      assert.equal(job1.errorCode, 'SHARES_NOT_REVOKED');
      assert.equal(job1.activeShareCount, 1);
    } finally {
      fakeDrive.removeFault(revokeFault);
    }

    const copyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathRegex: `^/drive/v3/files/${srcFile.id}/copy(?:\\?|$)`,
      once: true,
    });

    let job2Promise: Promise<Awaited<ReturnType<typeof startImportDrive>>> | undefined;
    try {
      const job2Start = await startImportDrive({
        folderIdOrUrl: folder.id,
        destPath: '/rv2-b',
        poolId: 1,
        sourceAuthPath: ext.credPath,
        homeDir: env.homeDir,
        wait: false,
      });
      job2Promise = resumeImportDriveJob(job2Start.jobId, { wait: true });
      await fakeDrive.waitForBarrierHit(copyBarrier, 5_000);

      const job2ShareCnt = (
        env.sqlite
          .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
          .get(job2Start.jobId) as { cnt: number }
      ).cnt;
      assert.equal(
        job2ShareCnt,
        1,
        'Job 2 must register its own transfer_job_shares row when reusing Job 1 unrevoked temporary share'
      );

      const job1Cleaned = await resumeImportDriveJob(job1.jobId, { wait: true });
      assert.equal(job1Cleaned.status, 'completed');
      assert.equal(job1Cleaned.errorCode, null);
      assert.equal(job1Cleaned.activeShareCount, 0);

      const folderDuringJob2 = fakeDrive.getState().files.find((f) => f.id === folder.id);
      assert.ok(
        folderDuringJob2?.permissions.some((p) => p.emailAddress === acc.email),
        'Job 1 cleanup-only resume must NOT delete the live Drive permission while Job 2 is running'
      );

      fakeDrive.releaseBarrier(copyBarrier);
      const job2Done = await job2Promise;
      assert.equal(job2Done.status, 'completed');
      assert.equal(job2Done.activeShareCount, 0);

      const folderAfterJob2 = fakeDrive.getState().files.find((f) => f.id === folder.id);
      assert.equal(
        folderAfterJob2?.permissions.some((p) => p.emailAddress === acc.email),
        false,
        'temporary Drive permission must be revoked once Job 2 finishes'
      );
    } finally {
      fakeDrive.releaseBarrier(copyBarrier);
      await job2Promise?.catch(() => {});
    }
  });
});
