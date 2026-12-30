import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startFakeDriveServer } from '../helpers/fakeDriveServer.js';
import { createServerTestEnv, type ServerTestEnv, withTempEnv } from '../helpers/serverTestEnv.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const BASE_NOW_MS = 1_750_000_000_000;

describe('storage, quota, placement, uploadPlan, and export snapshot (S1-4)', () => {
  let env: ServerTestEnv;
  let normalizeVirtualPath: typeof import('../../src/server/virtualPath.js').normalizeVirtualPath;
  let quota: typeof import('../../src/server/storage/quota.js');
  let placement: typeof import('../../src/server/storage/placement.js');
  let uploadPlan: typeof import('../../src/server/storage/uploadPlan.js');
  let exportMod: typeof import('../../src/server/storage/export.js');

  function seedAccount(opts: {
    id: string;
    quotaLimitBytes?: number;
    quotaUsedBytes?: number;
  }): void {
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state, is_disabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        `${opts.id}@example.com`,
        opts.id,
        1,
        opts.quotaLimitBytes ?? 15 * GIB,
        opts.quotaUsedBytes ?? 0,
        'idle',
        0
      );
  }

  function seedFile(opts: {
    id: string;
    virtualPath: string;
    sizeBytes: number;
    accountId: string;
    isTrashed?: boolean;
  }): void {
    const name = opts.virtualPath.split('/').filter(Boolean).at(-1) ?? 'file.bin';
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, is_trashed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        1,
        opts.virtualPath,
        name,
        opts.sizeBytes,
        opts.accountId,
        `drive-${opts.id}`,
        opts.isTrashed ? 1 : 0
      );
  }

  function seedFolder(opts: {
    id: string;
    virtualPath: string;
    name: string;
  }): void {
    env.sqlite
      .prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(opts.id, 1, opts.virtualPath, opts.name, null);
  }

  before(async () => {
    env = await createServerTestEnv({ debug: true });

    const [vpMod, quotaMod, placementMod, uploadPlanMod, expMod] = await Promise.all([
      import('../../src/server/virtualPath.js'),
      import('../../src/server/storage/quota.js'),
      import('../../src/server/storage/placement.js'),
      import('../../src/server/storage/uploadPlan.js'),
      import('../../src/server/storage/export.js'),
    ]);

    normalizeVirtualPath = vpMod.normalizeVirtualPath;
    quota = quotaMod;
    placement = placementMod;
    uploadPlan = uploadPlanMod;
    exportMod = expMod;
  });

  after(async () => {
    await env?.cleanup();
  });

  describe('normalizeVirtualPath', () => {
    it('strips trailing slashes, normalizes backslashes, collapses separators, and clamps traversal at root', () => {
      const cases: Array<[string, string]> = [
        ['', '/'],
        ['/', '/'],
        ['///', '/'],
        ['\\', '/'],
        ['.', '/'],
        ['./', '/'],
        ['..', '/'],
        ['../..', '/'],
        ['../../etc', '/etc'],
        ['../../etc/passwd/', '/etc/passwd'],
        ['/a/b/../../..', '/'],
        ['/docs/', '/docs'],
        ['/docs///', '/docs'],
        ['docs/', '/docs'],
        ['a\\b\\c\\', '/a/b/c'],
        ['\\a\\\\b\\c\\', '/a/b/c'],
        ['/a//b/./c/../d/', '/a/b/d'],
      ];

      for (const [input, expected] of cases) {
        assert.equal(normalizeVirtualPath(input), expected, `normalizeVirtualPath(${JSON.stringify(input)})`);
      }
    });
  });

  describe('512 MiB reserve, 14.5 GiB ceiling, and isOverCeiling boundary', () => {
    it('enforces reserve headroom, MAX_SINGLE_FILE_BYTES boundary, and isOverCeiling parity', async () => {
      env.reset();
      const limit = 15 * GIB;
      const usableLimit = quota.calculateUsableLimit(limit);

      assert.equal(usableLimit, limit - quota.SAFETY_BUFFER_BYTES);
      assert.equal(quota.calculateUsableLimit(quota.SAFETY_BUFFER_BYTES - 1), 0);
      assert.equal(quota.calculateHeadroom(limit, usableLimit), 0);
      assert.equal(quota.calculateHeadroom(limit, usableLimit - 1024), 1024);
      assert.equal(quota.calculateHeadroom(limit, usableLimit + 1024), 0);

      assert.equal(quota.isOverCeiling(limit, usableLimit), false);
      assert.equal(quota.isOverCeiling(limit, usableLimit + 1), true);
      assert.equal(quota.isOverCeiling(limit, limit), true);
      assert.equal(quota.isOverCeiling(0, 0), false);

      assert.doesNotThrow(() => placement.assertValidFileSize(quota.MAX_SINGLE_FILE_BYTES));
      assert.throws(
        () => placement.assertValidFileSize(quota.MAX_SINGLE_FILE_BYTES + 1),
        placement.FileExceedsCeilingError
      );
      assert.throws(() => placement.assertValidFileSize(-1), /Invalid file size/);

      seedAccount({ id: 'acc-at-usable', quotaLimitBytes: limit, quotaUsedBytes: usableLimit });
      seedAccount({ id: 'acc-over-by-1', quotaLimitBytes: limit, quotaUsedBytes: usableLimit + 1 });
      seedAccount({ id: 'acc-at-limit', quotaLimitBytes: limit, quotaUsedBytes: limit });

      const eligible = await placement.getEligibleAccounts(1, BASE_NOW_MS);
      const byId = new Map(eligible.map((acc) => [acc.id, acc]));

      assert.equal(byId.get('acc-at-usable')?.isOverCeiling, false);
      assert.equal(byId.get('acc-at-usable')?.headroomBytes, 0);
      assert.equal(byId.get('acc-over-by-1')?.isOverCeiling, true);
      assert.equal(byId.get('acc-at-limit')?.isOverCeiling, true);

      const zeroByteOk = await placement.validateTargetPlacement('acc-at-usable', 0, BASE_NOW_MS, 1);
      assert.equal(zeroByteOk.id, 'acc-at-usable');

      await assert.rejects(
        () => placement.validateTargetPlacement('acc-at-usable', 1, BASE_NOW_MS, 1),
        placement.InsufficientStorageError
      );
      await assert.rejects(
        () => placement.validateTargetPlacement('acc-over-by-1', 0, BASE_NOW_MS, 1),
        placement.InsufficientStorageError
      );
      await assert.rejects(
        () => placement.validateTargetPlacement('acc-at-limit', 0, BASE_NOW_MS, 1),
        placement.InsufficientStorageError
      );
    });
  });

  describe('rolling 24-hour transfer window and overviewCache', () => {
    it('matches exact boundary at oldestTs + ROLLING_WINDOW_MS - 1, exact, and + 1', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 1 * GIB });

      const oldestTs = BASE_NOW_MS;
      const latestTs = BASE_NOW_MS + 10_000;

      quota.recordTransferSync('acc-1', 'upload', 100 * MIB, oldestTs, 1);
      quota.recordTransferSync('acc-1', 'upload', 50 * MIB, oldestTs, 1);
      quota.recordTransferSync('acc-1', 'upload', 200 * MIB, latestTs, 1);
      quota.recordTransferSync('acc-1', 'download', 75 * MIB, oldestTs, 1);

      const beforeExpiryMs = oldestTs + quota.ROLLING_WINDOW_MS - 1;
      const statsBefore = await quota.getAccountTransferStats('acc-1', beforeExpiryMs);
      assert.equal(statsBefore.uploadedBytes24h, 350 * MIB);
      assert.equal(statsBefore.remainingUploadBytes24h, quota.DAILY_UPLOAD_LIMIT_BYTES - 350 * MIB);
      assert.equal(statsBefore.downloadedBytes24h, 75 * MIB);
      assert.equal(statsBefore.activeTransferCount24h, 3);
      assert.equal(statsBefore.nextExpiringBytes, 150 * MIB);
      assert.equal(statsBefore.nextResetMs, 1);
      assert.equal(statsBefore.fullResetMs, 10_001);

      const exactExpiryMs = oldestTs + quota.ROLLING_WINDOW_MS;
      const statsExact = await quota.getAccountTransferStats('acc-1', exactExpiryMs);
      assert.equal(statsExact.uploadedBytes24h, 200 * MIB);
      assert.equal(statsExact.remainingUploadBytes24h, quota.DAILY_UPLOAD_LIMIT_BYTES - 200 * MIB);
      assert.equal(statsExact.downloadedBytes24h, 0);
      assert.equal(statsExact.activeTransferCount24h, 1);
      assert.equal(statsExact.nextExpiringBytes, 200 * MIB);
      assert.equal(statsExact.nextResetMs, 10_000);
      assert.equal(statsExact.fullResetMs, 10_000);

      const afterExpiryMs = exactExpiryMs + 1;
      const statsAfter = await quota.getAccountTransferStats('acc-1', afterExpiryMs);
      assert.equal(statsAfter.uploadedBytes24h, 200 * MIB);
      assert.equal(statsAfter.nextResetMs, 9_999);
      assert.equal(statsAfter.fullResetMs, 9_999);

      const allExpired = await quota.getAccountTransferStats('acc-1', latestTs + quota.ROLLING_WINDOW_MS);
      assert.equal(allExpired.uploadedBytes24h, 0);
      assert.equal(allExpired.remainingUploadBytes24h, quota.DAILY_UPLOAD_LIMIT_BYTES);
      assert.equal(allExpired.activeTransferCount24h, 0);
      assert.equal(allExpired.nextExpiringBytes, null);
      assert.equal(allExpired.nextResetMs, null);
      assert.equal(allExpired.fullResetMs, null);
    });

    it('expires cached downloads at exactly 24 hours without starting upload countdowns', () => {
      env.reset();
      seedAccount({ id: 'acc-1' });
      quota.recordTransferSync('acc-1', 'download', 42, BASE_NOW_MS, 1);
      const expiry = BASE_NOW_MS + quota.ROLLING_WINDOW_MS;
      const before = quota.getPooledStorageOverviewSync(1, expiry - 1).accounts[0].transferStats;
      assert.equal(before.downloadedBytes24h, 42);
      assert.equal(before.nextResetMs, null);
      assert.equal(before.fullResetMs, null);
      assert.equal(before.oldestTransferTimestamp, null);
      const atExpiry = quota.getPooledStorageOverviewSync(1, expiry).accounts[0].transferStats;
      assert.equal(atExpiry.downloadedBytes24h, 0);
    });

    it('keeps overviewCache countdowns fresh during TTL, invalidates on recordTransferSync, and reflects in-flight reservations', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 2 * GIB });

      const t0 = BASE_NOW_MS;
      quota.recordTransferSync('acc-1', 'upload', 100 * MIB, t0, 1);

      const t1 = t0 + 1_000;
      const overview1 = await quota.getPooledStorageOverview(1, t1);
      assert.equal(overview1.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 1_000);
      assert.equal(overview1.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS - 1_000);

      const cacheBefore = quota.getOverviewCacheDebugSnapshot();
      assert.equal(cacheBefore.length, 1);
      assert.equal(cacheBefore[0].cachedAtMs, t1);

      const t2 = t1 + 5_000;
      const overview2 = await quota.getPooledStorageOverview(1, t2);
      assert.equal(overview2.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(overview2.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(quota.getOverviewCacheDebugSnapshot()[0].cachedAtMs, t1);

      const baseHeadroom = overview2.accounts[0].headroomBytes;
      const baseRemaining24h = overview2.accounts[0].transferStats.remainingUploadBytes24h;
      const release = placement.reserveAccountCapacity('acc-1', 500 * MIB);
      try {
        const overviewReserved = await quota.getPooledStorageOverview(1, t2);
        assert.equal(overviewReserved.accounts[0].headroomBytes, baseHeadroom - 500 * MIB);
        assert.equal(overviewReserved.totalHeadroomBytes, baseHeadroom - 500 * MIB);
        assert.equal(
          overviewReserved.accounts[0].transferStats.remainingUploadBytes24h,
          baseRemaining24h - 500 * MIB
        );
        assert.equal(
          overviewReserved.clusterTransfer?.totalRemainingUploadBytes24h,
          baseRemaining24h - 500 * MIB
        );
      } finally {
        release();
      }

      const overviewAfterRelease = await quota.getPooledStorageOverview(1, t2);
      assert.equal(overviewAfterRelease.accounts[0].headroomBytes, baseHeadroom);
      assert.equal(overviewAfterRelease.accounts[0].transferStats.remainingUploadBytes24h, baseRemaining24h);

      quota.recordTransferSync('acc-1', 'upload', 250 * MIB, t2, 1);
      assert.equal(quota.getOverviewCacheDebugSnapshot().length, 0);

      const overview3 = await quota.getPooledStorageOverview(1, t2);
      assert.equal(overview3.accounts[0].transferStats.uploadedBytes24h, 350 * MIB);
      assert.equal(overview3.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(overview3.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS);

      const overviewAtExpiry = await quota.getPooledStorageOverview(1, t0 + quota.ROLLING_WINDOW_MS);
      assert.equal(overviewAtExpiry.accounts[0].transferStats.uploadedBytes24h, 250 * MIB);
      assert.equal(overviewAtExpiry.accounts[0].transferStats.nextResetMs, 6_000);
    });
  });

  describe('/.tsubasa system storage breakdown', () => {
    it('counts only active files under /.tsubasa/ and excludes trashed files and sibling prefixes', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });

      seedFile({ id: 'sys-1', virtualPath: '/.tsubasa/manifest.json', sizeBytes: 4 * MIB, accountId: 'acc-1' });
      seedFile({ id: 'sys-2', virtualPath: '/.tsubasa/snapshots/db.bak', sizeBytes: 12 * MIB, accountId: 'acc-1' });
      seedFile({
        id: 'sys-trashed',
        virtualPath: '/.tsubasa/old.bak',
        sizeBytes: 50 * MIB,
        accountId: 'acc-1',
        isTrashed: true,
      });
      seedFile({ id: 'sibling-prefix', virtualPath: '/.tsubasa2/other.bin', sizeBytes: 20 * MIB, accountId: 'acc-1' });
      seedFile({ id: 'user-file', virtualPath: '/docs/readme.md', sizeBytes: 10 * MIB, accountId: 'acc-1' });
      seedFile({
        id: 'user-trashed',
        virtualPath: '/docs/deleted.bin',
        sizeBytes: 30 * MIB,
        accountId: 'acc-1',
        isTrashed: true,
      });

      const breakdown = await quota.getSystemStorageBreakdown(1);
      assert.deepEqual(breakdown, {
        systemFilesCount: 2,
        systemBytesTotal: 16 * MIB,
      });

      const overview = await quota.getPooledStorageOverview(1, BASE_NOW_MS);
      assert.deepEqual(overview.systemStorage, {
        systemFilesCount: 2,
        systemBytesTotal: 16 * MIB,
      });
      assert.equal(overview.totalTsubasaUsedBytes, 46 * MIB);
      assert.equal(overview.accounts[0].tsubasaUsedBytes, 46 * MIB);
    });
  });

  describe('placement: affinity, branch splitting, best-fit, deterministic ties, and atomic reservations', () => {
    it('walks ancestor affinity up to top-level folder and stops before root /', async () => {
      env.reset();
      seedAccount({ id: 'acc-big', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 4.5 * GIB });
      seedAccount({ id: 'acc-tight', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 10.5 * GIB });

      seedFile({
        id: 'f-existing',
        virtualPath: '/projects/alpha/design.pdf',
        sizeBytes: 10 * MIB,
        accountId: 'acc-big',
      });

      const nestedDecision = await placement.selectPlacementForFile(
        { virtualPath: '/projects/alpha/sub/deep/spec.pdf', sizeBytes: 100 * MIB },
        undefined,
        BASE_NOW_MS,
        undefined,
        1
      );
      assert.equal(nestedDecision.accountId, 'acc-big');
      assert.equal(nestedDecision.reason, 'folder_affinity');

      const rootDecision = await placement.selectPlacementForFile(
        { virtualPath: '/top-level.bin', sizeBytes: 100 * MIB },
        undefined,
        BASE_NOW_MS,
        undefined,
        1
      );
      assert.equal(rootDecision.accountId, 'acc-tight');
      assert.equal(rootDecision.reason, 'best_fit');

      const newTopFolderDecision = await placement.selectPlacementForFile(
        { virtualPath: '/brand-new/file.bin', sizeBytes: 100 * MIB },
        undefined,
        BASE_NOW_MS,
        undefined,
        1
      );
      assert.equal(newTopFolderDecision.accountId, 'acc-tight');
      assert.equal(newTopFolderDecision.reason, 'best_fit');
    });

    it('keeps fitting branches cohesive and splits oversized branches at subfolder boundaries', async () => {
      env.reset();
      seedAccount({ id: 'acc-a', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 11.5 * GIB });
      seedAccount({ id: 'acc-b', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 9.5 * GIB });

      const plan = await placement.planBatchPlacement(
        [
          { virtualPath: '/archive/part1/a.bin', sizeBytes: 1.5 * GIB },
          { virtualPath: '/archive/part1/b.bin', sizeBytes: 1 * GIB },
          { virtualPath: '/archive/part2/c.bin', sizeBytes: 2 * GIB },
          { virtualPath: '/archive/part2/d.bin', sizeBytes: 1.5 * GIB },
        ],
        BASE_NOW_MS,
        1
      );

      assert.equal(plan.totalFiles, 4);
      assert.equal(plan.totalBytes, 6 * GIB);

      const byPath = new Map(plan.decisions.map((d) => [d.virtualPath, d]));
      assert.equal(byPath.get('/archive/part1/a.bin')?.accountId, 'acc-a');
      assert.equal(byPath.get('/archive/part1/b.bin')?.accountId, 'acc-a');
      assert.equal(byPath.get('/archive/part2/c.bin')?.accountId, 'acc-b');
      assert.equal(byPath.get('/archive/part2/d.bin')?.accountId, 'acc-b');
    });

    it('breaks equal-headroom and equal-affinity ties deterministically by account ID ascending', async () => {
      env.reset();
      seedAccount({ id: 'acc-c', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });
      seedAccount({ id: 'acc-a', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });
      seedAccount({ id: 'acc-b', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });

      const eligible = await placement.getEligibleAccounts(1, BASE_NOW_MS);
      assert.deepEqual(
        eligible.map((c) => c.id),
        ['acc-a', 'acc-b', 'acc-c']
      );

      const reversed = [...eligible].reverse();
      const simPlan = await placement.simulateBatchPlacement(
        [{ virtualPath: '/tie/file.bin', sizeBytes: 100 * MIB }],
        reversed
      );
      assert.equal(simPlan.decisions[0].accountId, 'acc-a');

      seedFile({ id: 's1', virtualPath: '/shared/c1.txt', sizeBytes: 100, accountId: 'acc-c' });
      seedFile({ id: 's2', virtualPath: '/shared/c2.txt', sizeBytes: 100, accountId: 'acc-c' });
      seedFile({ id: 's3', virtualPath: '/shared/b1.txt', sizeBytes: 100, accountId: 'acc-b' });
      seedFile({ id: 's4', virtualPath: '/shared/b2.txt', sizeBytes: 100, accountId: 'acc-b' });

      const dbAffinity = await placement.findFolderAffinityAccounts('/shared/new.txt', 1);
      assert.deepEqual(dbAffinity, ['acc-b', 'acc-c']);

      const mapAffinity = await placement.buildPoolFolderAffinityMap(1);
      assert.deepEqual(mapAffinity.getAffinityAccounts('/shared/new.txt'), ['acc-b', 'acc-c']);

      const affDecision = await placement.selectPlacementForFile(
        { virtualPath: '/shared/new.txt', sizeBytes: 100 * MIB },
        undefined,
        BASE_NOW_MS,
        undefined,
        1
      );
      assert.equal(affDecision.accountId, 'acc-b');
      assert.equal(affDecision.reason, 'folder_affinity');
    });

    it('reserves batch totals atomically across targets and releases individual files in input order', () => {
      env.reset();
      seedAccount({ id: 'large', quotaLimitBytes: 32 * GIB });
      seedAccount({ id: 'limited', quotaLimitBytes: quota.SAFETY_BUFFER_BYTES + GIB });
      const items = [
        { accountId: 'large', sizeBytes: 8 * GIB },
        { accountId: 'limited', sizeBytes: GIB },
        { accountId: 'large', sizeBytes: 9 * GIB },
      ];
      const reserve = (batch: typeof items) =>
        placement.validateAndReserveBatchPlacement(batch, 1, BASE_NOW_MS);
      assert.throws(
        () => reserve([...items, { accountId: 'limited', sizeBytes: 1 }]),
        placement.InsufficientStorageError
      );
      assert.throws(
        () => reserve([{ accountId: 'large', sizeBytes: quota.MAX_SINGLE_FILE_BYTES + 1 }]),
        placement.FileExceedsCeilingError
      );
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});
      quota.recordTransferSync('large', 'upload', quota.DAILY_UPLOAD_LIMIT_BYTES - 17 * GIB, BASE_NOW_MS, 1);
      const releases = reserve(items);
      try {
        assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), { large: 17 * GIB, limited: GIB });
        assert.throws(() => reserve([{ accountId: 'large', sizeBytes: 1 }]), placement.InsufficientStorageError);
        releases[0]();
        releases[0]();
        releases[1]();
        assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), { large: 9 * GIB });
      } finally {
        for (const release of releases) release();
      }
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});
    });

    it('prevents concurrent overshoot of 512 MiB reserve and 750 GiB daily cap with atomic reservation', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 13.5 * GIB });

      const results = await Promise.allSettled([
        Promise.resolve().then(() =>
          placement.selectAndReservePlacementForFile({ virtualPath: '/concurrent/1.bin', sizeBytes: 700 * MIB }, BASE_NOW_MS, 1)
        ),
        Promise.resolve().then(() =>
          placement.selectAndReservePlacementForFile({ virtualPath: '/concurrent/2.bin', sizeBytes: 700 * MIB }, BASE_NOW_MS, 1)
        ),
      ]);

      const succeeded = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r) => r.status === 'rejected');
      assert.equal(succeeded.length, 1);
      assert.equal(failed.length, 1);
      assert.ok(failed[0].reason instanceof placement.InsufficientStorageError);
      assert.equal(placement.getInFlightAccountReservationsSnapshot()['acc-1'], 700 * MIB);

      const firstRelease = succeeded[0].value.release;
      firstRelease();
      firstRelease();
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});

      env.reset();
      seedAccount({ id: 'acc-cap', quotaLimitBytes: 1000 * GIB, quotaUsedBytes: 0 });
      quota.recordTransferSync('acc-cap', 'upload', quota.DAILY_UPLOAD_LIMIT_BYTES - 1 * GIB, BASE_NOW_MS, 1);

      const capResults = await Promise.allSettled([
        Promise.resolve().then(() =>
          placement.validateAndReserveTargetPlacement('acc-cap', 700 * MIB, BASE_NOW_MS, 1)
        ),
        Promise.resolve().then(() =>
          placement.validateAndReserveTargetPlacement('acc-cap', 700 * MIB, BASE_NOW_MS, 1)
        ),
      ]);

      const capOk = capResults.filter((r) => r.status === 'fulfilled');
      const capErr = capResults.filter((r) => r.status === 'rejected');
      assert.equal(capOk.length, 1);
      assert.equal(capErr.length, 1);
      assert.ok(capErr[0].reason instanceof placement.InsufficientStorageError);

      capOk[0].value.release();
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});
    });
  });

  describe('external Drive import planning and recovery', () => {
    it('packs 936 GiB on 72 accounts despite small files arriving first', async () => {
      env.reset();
      for (let i = 0; i < 72; i++) seedAccount({ id: `target-${i}`, quotaUsedBytes: 2 * MIB });
      const candidates = placement.getEligibleAccountsSync();
      const items = [5, 8].flatMap((size) => candidates.map(({ id }) => ({
        virtualPath: `/archive/${size}-${id}`, sizeBytes: size * GIB,
      })));
      const plan = await placement.planImportPlacement(items, candidates, 1);
      assert.equal(plan.canPack, true);
      assert.equal(plan.failureReason, null);
      assert.equal(plan.strategyUsed, 'branch');
      assert.deepEqual(plan.decisionByInputIndex.map((d) => d?.virtualPath), items.map((item) => item.virtualPath));
      assert.equal(Object.keys(plan.accountAllocations).length, 72);
      for (const account of candidates) {
        assert.deepEqual(plan.accountAllocations[account.id], {
          filesCount: 2, bytesAllocated: 13 * GIB, projectedHeadroomAfterBytes: account.headroomBytes - 13 * GIB,
        });
      }
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});
    });

    it('falls back to best-fit decreasing and distinguishes rolling quota from fragmentation', async () => {
      env.reset();
      for (const id of ['a', 'b']) seedAccount({ id, quotaUsedBytes: 4.5 * GIB });
      const items = ['/pair/a', '/pair/b', '/large/b', '/other/a'].map((virtualPath, i) => ({
        virtualPath, sizeBytes: (i < 2 ? 4 : 6) * GIB,
      }));
      const plan = await placement.planImportPlacement(items, placement.getEligibleAccountsSync(), 1);
      assert.equal(plan.strategyUsed, 'bfd');
      assert.deepEqual(plan.decisionByInputIndex.map((d) => d?.accountId), ['a', 'b', 'a', 'b']);
      assert.equal(plan.accountAllocations.a.projectedHeadroomAfterBytes, 0);

      quota.recordTransferSync('a', 'upload', quota.DAILY_UPLOAD_LIMIT_BYTES, BASE_NOW_MS, 1);
      const accounts = placement.getEligibleAccountsSync(1, BASE_NOW_MS);
      const capped = await placement.planImportPlacement(items, accounts, 1);
      assert.equal(capped.failureReason, 'DAILY_TRANSFER_CAP');
      assert.equal(capped.unplaceableCount, 2);
      assert.equal(capped.unplaceableBytes, 10 * GIB);
      assert.deepEqual(capped.decisionByInputIndex.map((d) => d?.accountId ?? null), ['b', null, 'b', null]);
      const blocked = await placement.planImportPlacement([...items, { virtualPath: '/x', sizeBytes: 1 }], accounts, 1);
      assert.equal(blocked.canPack, false);
      assert.equal(blocked.failureReason, 'INSUFFICIENT_STORAGE');
      assert.equal(blocked.strategyUsed, 'none');
      assert.throws(() => placement.selectAndReservePlacementForFile(items[0], BASE_NOW_MS, 1, new Set(['b'])),
        { reason: 'DAILY_TRANSFER_CAP' });
      assert.throws(() => placement.validateAndReserveTargetPlacement('b', 1, BASE_NOW_MS, 5),
        { reason: 'TARGET_UNAVAILABLE' });
      assert.throws(() => placement.selectAndReservePlacementForFile({ virtualPath: '/big', sizeBytes: 11 * GIB }, BASE_NOW_MS),
        (err) => err instanceof placement.InsufficientStorageError && err.reason === 'INSUFFICIENT_STORAGE' &&
          !err.message.includes('daily transfer quota'));
    });

    it('returns job counters and active shares without disclosing source identity or transfer credentials', async () => {
      env.reset();
      const jobs = await import('../../src/server/storage/transferJobs.js');
      const metadata = {
        phase: 'copying', errorCode: 'SHARE_RATE_LIMITED', sourcePermissionId: 'private-id',
        sourceAuthPath: '/private/client.json', driveSessionUri: 'private-session', homeDir: '/private',
      };
      env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, metadata_json, total_items)
        VALUES ('import', 'import_drive', 'paused', ?, 1)`).run(JSON.stringify(metadata));
      env.sqlite.prepare(`INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id)
        VALUES ('import', 'dir', 'a', 'permission')`).run();
      env.sqlite.prepare(`INSERT INTO transfer_job_items (id, job_id, virtual_path, file_name)
        VALUES ('item', 'import', '/x', 'x')`).run();
      env.sqlite.prepare("UPDATE transfer_jobs SET last_error = ? WHERE id = 'import'").run(
        [metadata.sourceAuthPath, metadata.driveSessionUri, metadata.sourcePermissionId].join(' ')
      );
      const progress = jobs.getPersistedTransferJobProgress('import', { redactLocalPaths: true });
      assert.ok(progress);
      assert.equal(progress.activeShareCount, 1);
      assert.doesNotMatch(JSON.stringify(progress), /private/);
      assert.equal(progress.job.phase, 'copying');
      assert.equal(progress.job.errorCode, 'SHARE_RATE_LIMITED');
      assert.deepEqual(progress.job.metadata, { phase: 'copying', errorCode: 'SHARE_RATE_LIMITED' });
      assert.equal(jobs.getPersistedTransferJobProgress('missing'), null);
      const summary = jobs.getPersistedTransferJobDetails('import', { itemsLimit: 0, itemsOffset: 0 });
      assert.ok(summary);
      assert.deepEqual(summary.items, []);
      assert.equal(summary.itemSummary.pending, 1);
      assert.equal(summary.itemsPagination.total, 1);
    });

    it('redacts warning paths on remote lists, details and progress while preserving loopback warnings', async () => {
      env.reset();
      const jobs = await import('../../src/server/storage/transferJobs.js');
      const paths = {
        sourceAuthPath: '/vault/team (A)/source.json',
        homeDir: '/custom-home',
        localPath: 'archive/part[1].zip',
        credPath: 'keys/client+id.json',
      };
      const warnings = [
        `Retry ${paths.sourceAuthPath} from ${paths.homeDir}`,
        `Check ${paths.localPath} with ${paths.credPath}`,
        'Failed to open "/tmp/other.json"',
        'One temporary share remains open.',
      ];
      env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, metadata_json)
        VALUES ('warnings', 'import_drive', 'paused', ?)`).run(JSON.stringify({ ...paths, warnings }));
      const readJobs = (redactLocalPaths: boolean) => [
        jobs.listPersistedTransferJobs({ limit: 1, redactLocalPaths })[0],
        jobs.getPersistedTransferJobDetails('warnings', { itemsLimit: 1, itemsOffset: 0, redactLocalPaths })?.job,
        jobs.getPersistedTransferJobProgress('warnings', { redactLocalPaths })?.job,
      ];
      for (const job of readJobs(true)) {
        assert.deepEqual(job?.metadata, {
          warnings: [
            'Retry [redacted local path] from [redacted local path]',
            'Check [redacted local path] with [redacted local path]',
            'Failed to open "[redacted local path]"',
            'One temporary share remains open.',
          ],
        });
      }
      for (const job of readJobs(false)) {
        assert.deepEqual(job?.metadata?.warnings, warnings);
      }
    });

    it('classifies a missing Drive client as an unavailable import target', async () => {
      env.reset();
      const { getDriveClient, AccountAuthUnavailableError, classifyImportDriveError } =
        await import('../../src/server/drive/index.js');
      seedAccount({ id: 'missing-client' });
      assert.throws(() => getDriveClient('missing-client'), (err) => {
        assert.ok(err instanceof AccountAuthUnavailableError);
        assert.equal(err.accountId, 'missing-client');
        assert.equal(classifyImportDriveError(err, 'target'), 'TARGET_AUTH_UNAVAILABLE');
        return true;
      });
    });

    it('retries sharing throttles only when requested and requires observed binary metadata', async () => {
      const errors = await import('../../src/server/drive/core/errors.js');
      const throttle = { response: { status: 403, data: { error: { errors: [{ reason: 'sharingRateLimitExceeded' }] } } } };
      assert.equal(errors.classifyImportDriveError(throttle, 'share'), 'SHARING_RATE_LIMIT_EXCEEDED');
      assert.equal(errors.classifyImportDriveError({ status: 401 }, 'target'), 'TARGET_AUTH_UNAVAILABLE');
      assert.equal(errors.classifyImportDriveError({ status: 403, message: 'downloadQuotaExceeded' }, 'source'), 'SOURCE_QUOTA_EXCEEDED');
      assert.equal(errors.classifyImportDriveError({ status: 403, message: 'storageQuotaExceeded' }, 'target'), 'TARGET_STORAGE_EXCEEDED');
      assert.equal(errors.classifyImportDriveError({ status: 403, message: 'cannotShare' }, 'share'), 'STREAM_FALLBACK_REQUIRED');
      assert.equal(errors.classifyImportDriveError({ status: 403 }, 'share'), null);
      let attempts = 0;
      const attempt = async () => {
        attempts++;
        throw throttle;
      };
      await assert.rejects(errors.withDriveRetry(attempt, { baseDelayMs: 0 }), (err) => err === throttle);
      assert.equal(attempts, 1);
      await assert.rejects(errors.withDriveRetry(attempt, { maxRetries: 2, baseDelayMs: 0, retrySharingRateLimit: true }),
        (err) => err === throttle);
      assert.equal(attempts, 4);
      const data = { expectedSizeBytes: 1, expectedHash: 'a'.repeat(32), actualSize: null, actualMd5: null };
      assert.equal(errors.isCopiedFileIntegrityValid(data), true);
      const strict = { ...data, requireObservedMetadata: true };
      assert.equal(errors.isCopiedFileIntegrityValid({ ...strict, actualSize: 1 }), false);
      assert.equal(errors.isCopiedFileIntegrityValid({ ...strict, actualMd5: data.expectedHash }), false);
      assert.equal(errors.isCopiedFileIntegrityValid({ ...strict, expectedSizeBytes: 0 }), true);
    });

    it('binds single-use loopback grants to the source client, state, scope and verified identity', async () => {
      env.reset();
      const auth = await import('../../src/server/drive/core/sourceAuth.js');
      const server = await startFakeDriveServer();
      try {
        await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: server.url }, async () => {
          const handle = server.addAccount({ email: 'external@example.com' });
          const credPath = path.join(env.homeDir, 'external-client.json');
          fs.writeFileSync(credPath, JSON.stringify({
            installed: { client_id: handle.clientId, client_secret: handle.clientSecret },
          }));
          const options = { credPath, scopeMode: 'drive' as const, homeDir: env.homeDir, interactive: false };
          await assert.rejects(auth.acquireSourceOAuthClient(options), { code: 'SOURCE_AUTH_REQUIRED', httpStatus: 401 });
          const session = await auth.startSourceAuthSession(options);
          assert.equal(session.status, 'pending');
          const query = new URL(session.authUrl).searchParams;
          const redirect = new URL(query.get('redirect_uri') ?? '');
          assert.equal(redirect.hostname, '127.0.0.1');
          const state = query.get('state');
          const codeChallenge = query.get('code_challenge');
          assert.ok(state && codeChallenge);
          server.issueAuthCode('grant', { clientId: handle.clientId, email: handle.email, codeChallenge });
          redirect.searchParams.set('code', 'grant');
          assert.equal((await fetch(redirect)).status, 400);
          redirect.searchParams.set('state', 'wrong');
          await assert.rejects(auth.completeSourceAuthSession(session.sessionId, redirect.href), /Invalid source/);
          assert.equal(auth.getSourceAuthSessionStatus(session.sessionId)?.status, 'pending');
          redirect.searchParams.set('state', state);
          const completed = await auth.completeSourceAuthSession(session.sessionId, redirect.href);
          assert.equal(completed.status, 'authorized');
          assert.equal(completed.email, handle.email);
          assert.doesNotMatch(JSON.stringify(completed), /access_token|refresh_token|client_secret|authUrl/);
          await assert.rejects(auth.completeSourceAuthSession(session.sessionId, 'grant'), /no longer pending/);
          const reuse = await auth.startSourceAuthSession(options);
          assert.equal(reuse.status, 'authorized');
          assert.equal(reuse.reused, true);
          assert.equal(reuse.sessionId, '');
          await assert.rejects(auth.acquireSourceOAuthClient({ ...options, scopeMode: 'drive.readonly' }),
            { code: 'SOURCE_AUTH_REQUIRED' });
          const acquired = await auth.acquireSourceOAuthClient({ ...options, expectedEmail: handle.email.toUpperCase() });
          await assert.rejects(auth.verifySourceDriveIdentity(acquired.drive, 'wrong', handle.email),
            { code: 'SOURCE_IDENTITY_MISMATCH', httpStatus: 409 });
          await assert.rejects(auth.acquireSourceOAuthClient({ ...options, expectedEmail: 'wrong@example.com' }),
            { code: 'SOURCE_IDENTITY_MISMATCH' });
          const record = JSON.parse(fs.readFileSync(acquired.tokenPath, 'utf8'));
          delete record.sourcePermissionId;
          record.tokens.expiry_date = 1;
          fs.writeFileSync(acquired.tokenPath, JSON.stringify(record));
          assert.equal((await auth.acquireSourceOAuthClient(options)).email, handle.email);
          server.revokeAccountTokens(handle.email);
          record.tokens.expiry_date = 1;
          fs.writeFileSync(acquired.tokenPath, JSON.stringify(record));
          await assert.rejects(auth.acquireSourceOAuthClient(options), { code: 'SOURCE_AUTH_REQUIRED' });
          const invalid = await auth.startSourceAuthSession(options);
          assert.equal(invalid.status, 'pending');
          const denied = await auth.completeSourceAuthSession(invalid.sessionId, 'invalid-grant');
          assert.equal(denied.status, 'failed');
          assert.equal(denied.errorCode, 'SOURCE_AUTH_REQUIRED');
          const pending = await auth.startSourceAuthSession(options);
          assert.equal(pending.status, 'pending');
          auth.closeAllSourceAuthSessions();
          assert.equal(auth.getSourceAuthSessionStatus(pending.sessionId), null);
          const callback = Promise.withResolvers<string>();
          const login = auth.acquireSourceOAuthClient({
            ...options, interactive: true, noBrowser: true, onAuthUrl: callback.resolve,
          });
          const consent = new URL(await callback.promise).searchParams;
          const url = new URL(consent.get('redirect_uri') ?? '');
          server.issueAuthCode('callback-grant', {
            clientId: handle.clientId, email: handle.email, codeChallenge: consent.get('code_challenge') ?? '',
          });
          url.searchParams.set('state', consent.get('state') ?? '');
          url.searchParams.set('code', 'callback-grant');
          const [response, signedIn] = await Promise.all([fetch(url), login]);
          assert.equal(response.status, 200);
          assert.equal(signedIn.email, handle.email);
        });
      } finally {
        auth.closeAllSourceAuthSessions();
        await server.close();
      }
    });

    it('holds the recovery usage floor without changing normal quota refresh', async () => {
      env.reset();
      const { authPool, refreshAccountLiveQuota } = await import('../../src/server/drive/index.js');
      const server = await startFakeDriveServer();
      try {
        await withTempEnv({ TSUBASA_DRIVE_ENDPOINT: server.url }, async () => {
          const account = server.addAccount({ accountId: 'floor', email: 'floor@example.com', quotaUsedBytes: 100 });
          seedAccount({ id: account.accountId, quotaUsedBytes: 500 });
          const dir = path.join(env.homeDir, '.oauths');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'floor.json'), JSON.stringify({
            installed: {
              client_id: account.clientId, client_secret: account.clientSecret,
              access_token: account.accessToken, refresh_token: account.refreshToken, expiry_date: Date.now() + 3_600_000,
            },
          }));
          authPool.scan();
          assert.equal(await refreshAccountLiveQuota('floor', { minimumUsageBytes: 500 }), 500);
          assert.equal(env.sqlite.prepare("SELECT quota_used_bytes FROM accounts WHERE id = 'floor'").pluck().get(), 500);
          assert.equal(await refreshAccountLiveQuota('floor'), 100);
        });
      } finally {
        await server.close();
      }
    });
  });

  describe('planDryRunUpload', () => {
    it('only counts successfully placed aliases as duplicates during partial placement', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: quota.SAFETY_BUFFER_BYTES + 100 });
      for (const defaultConflict of ['skip', 'reject'] as const) {
        const plan = await uploadPlan.planDryRunUpload(
          1,
          [
            { relativePath: 'large.bin', virtualPath: '/same.bin/', sizeBytes: 101 },
            { relativePath: 'small.bin', virtualPath: '/same.bin', sizeBytes: 1 },
            { relativePath: 'duplicate.bin', virtualPath: '/same.bin/', sizeBytes: 2 },
          ],
          { defaultConflict, nowMs: BASE_NOW_MS }
        );
        assert.deepEqual(plan.items.map((item) => item.status), [
          'reject_headroom', 'ok', defaultConflict === 'skip' ? 'skip' : 'conflict',
        ]);
        assert.equal(plan.items[2].existingSizeBytes, 1);
        assert.equal(plan.rejectedFiles, 1);
        assert.equal(plan.plannedFiles, 1);
        assert.equal(plan.plannedBytes, 1);
        assert.equal(plan.skippedFiles, defaultConflict === 'skip' ? 1 : 0);
        assert.equal(plan.conflictFiles, defaultConflict === 'reject' ? 1 : 0);
      }
    });

    it('handles conflict policies, partial-failure diagnostics, accurate replacedBytes, and duplicate paths', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 12.5 * GIB });
      seedFile({ id: 'ex-1', virtualPath: '/docs/a.bin', sizeBytes: 500 * MIB, accountId: 'acc-1' });
      seedFile({ id: 'ex-2', virtualPath: '/docs/b.bin', sizeBytes: 1 * GIB, accountId: 'acc-1' });

      const policyPlan = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'a-reject.bin', virtualPath: '/docs/a.bin', sizeBytes: 200 * MIB, conflict: 'reject' },
          { relativePath: 'b-skip.bin', virtualPath: '/docs/b.bin', sizeBytes: 200 * MIB, conflict: 'skip' },
        ],
        { nowMs: BASE_NOW_MS }
      );
      assert.equal(policyPlan.canProceed, false);
      assert.equal(policyPlan.conflictFiles, 1);
      assert.equal(policyPlan.skippedFiles, 1);
      assert.equal(policyPlan.plannedFiles, 0);
      assert.equal(policyPlan.replacedBytes, 0);
      assert.equal(policyPlan.items[0].status, 'conflict');
      assert.equal(policyPlan.items[1].status, 'skip');

      const partialPlan = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'ceiling.bin', virtualPath: '/docs/too-big.bin', sizeBytes: quota.MAX_SINGLE_FILE_BYTES + 1 },
          { relativePath: 'a-replace.bin', virtualPath: '/docs/a.bin', sizeBytes: 1 * GIB, conflict: 'replace' },
          { relativePath: 'b-replace-fail.bin', virtualPath: '/docs/b.bin', sizeBytes: 1.5 * GIB, conflict: 'replace' },
        ],
        { nowMs: BASE_NOW_MS }
      );
      assert.equal(partialPlan.canProceed, false);
      assert.equal(partialPlan.plannedFiles, 1);
      assert.equal(partialPlan.rejectedFiles, 2);
      assert.equal(partialPlan.items[0].status, 'reject_ceiling');
      assert.equal(partialPlan.items[1].status, 'ok');
      assert.equal(partialPlan.items[2].status, 'reject_headroom');
      assert.equal(partialPlan.plannedBytes, 1 * GIB);
      assert.equal(partialPlan.replacedBytes, 500 * MIB);
      assert.equal(partialPlan.netStorageDeltaBytes, 1 * GIB - 500 * MIB);

      quota.recordTransferSync('acc-1', 'upload', quota.DAILY_UPLOAD_LIMIT_BYTES - 100 * MIB, BASE_NOW_MS, 1);
      const quotaPlan = await uploadPlan.planDryRunUpload(
        1,
        [{ relativePath: 'q.bin', virtualPath: '/new/q.bin', sizeBytes: 200 * MIB }],
        { nowMs: BASE_NOW_MS }
      );
      assert.equal(quotaPlan.canProceed, false);
      assert.equal(quotaPlan.rejectedFiles, 1);
      assert.equal(quotaPlan.items[0].status, 'reject_quota_24h');
    });

    it('handles duplicate virtualPath entries in a single batch without mispairing sizes or double-counting replacedBytes', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 1 * GIB });
      seedFile({ id: 'ex-1', virtualPath: '/dup/file.bin', sizeBytes: 300 * MIB, accountId: 'acc-1' });

      const dupReject = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'first.bin', virtualPath: '/fresh/item.bin', sizeBytes: 100 * MIB },
          { relativePath: 'second.bin', virtualPath: '\\fresh\\item.bin\\', sizeBytes: 200 * MIB },
        ],
        { defaultConflict: 'reject', nowMs: BASE_NOW_MS }
      );
      assert.equal(dupReject.canProceed, false);
      assert.equal(dupReject.plannedFiles, 1);
      assert.equal(dupReject.conflictFiles, 1);
      assert.equal(dupReject.items[0].status, 'ok');
      assert.equal(dupReject.items[1].status, 'conflict');

      const dupSkip = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'first.bin', virtualPath: '/fresh/item.bin', sizeBytes: 100 * MIB },
          { relativePath: 'second.bin', virtualPath: '/fresh/item.bin/', sizeBytes: 200 * MIB },
        ],
        { defaultConflict: 'skip', nowMs: BASE_NOW_MS }
      );
      assert.equal(dupSkip.canProceed, true);
      assert.equal(dupSkip.plannedFiles, 1);
      assert.equal(dupSkip.skippedFiles, 1);
      assert.equal(dupSkip.items[0].status, 'ok');
      assert.equal(dupSkip.items[1].status, 'skip');

      const dupKeepBoth = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'small.bin', virtualPath: '/fresh/same.bin', sizeBytes: 100 * MIB, conflict: 'keep_both' },
          { relativePath: 'large.bin', virtualPath: '/fresh/same.bin', sizeBytes: 500 * MIB, conflict: 'keep_both' },
        ],
        { nowMs: BASE_NOW_MS }
      );
      assert.equal(dupKeepBoth.canProceed, true);
      assert.equal(dupKeepBoth.plannedFiles, 2);
      assert.equal(dupKeepBoth.plannedBytes, 600 * MIB);
      assert.equal(dupKeepBoth.replacedBytes, 0);
      assert.equal(dupKeepBoth.netStorageDeltaBytes, 600 * MIB);
      assert.equal(dupKeepBoth.items[0].relativePath, 'small.bin');
      assert.equal(dupKeepBoth.items[0].sizeBytes, 100 * MIB);
      assert.equal(
        (dupKeepBoth.items[0].headroomBeforeBytes ?? 0) - (dupKeepBoth.items[0].headroomAfterBytes ?? 0),
        100 * MIB
      );
      assert.equal(dupKeepBoth.items[1].relativePath, 'large.bin');
      assert.equal(dupKeepBoth.items[1].sizeBytes, 500 * MIB);
      assert.equal(
        (dupKeepBoth.items[1].headroomBeforeBytes ?? 0) - (dupKeepBoth.items[1].headroomAfterBytes ?? 0),
        500 * MIB
      );

      const dupReplace = await uploadPlan.planDryRunUpload(
        1,
        [
          { relativePath: 'r1.bin', virtualPath: '/dup/file.bin', sizeBytes: 100 * MIB, conflict: 'replace' },
          { relativePath: 'r2.bin', virtualPath: '/dup/file.bin/', sizeBytes: 200 * MIB, conflict: 'replace' },
        ],
        { nowMs: BASE_NOW_MS }
      );
      assert.equal(dupReplace.canProceed, true);
      assert.equal(dupReplace.plannedFiles, 2);
      assert.equal(dupReplace.plannedBytes, 300 * MIB);
      assert.equal(dupReplace.replacedBytes, 400 * MIB);
      assert.equal(dupReplace.netStorageDeltaBytes, -100 * MIB);
    });
  });

  describe('export.ts snapshot isolation and normalized path filtering', () => {
    it('matches normalized virtual paths with trailing slashes and prevents mid-stream write tearing', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 1 * GIB });
      seedFolder({ id: '1:/docs', virtualPath: '/docs', name: 'docs' });
      seedFile({ id: 'f-1', virtualPath: '/docs/a.txt', sizeBytes: 1024, accountId: 'acc-1' });

      const filtered = await exportMod.buildCanonicalExport({ path: ' \\docs\\ ' });
      assert.equal((filtered.filters as { path: string }).path, '/docs');
      assert.equal((filtered.folders as Array<{ virtualPath: string }>).length, 1);
      assert.equal((filtered.folders as Array<{ virtualPath: string }>)[0].virtualPath, '/docs');
      assert.equal((filtered.files as Array<{ virtualPath: string }>).length, 1);
      assert.equal((filtered.files as Array<{ virtualPath: string }>)[0].virtualPath, '/docs/a.txt');

      const gen = exportMod.iterateExportJsonl({ preset: 'full' });
      const first = await gen.next();
      assert.equal(first.done, false);
      const meta = JSON.parse(first.value) as { _type: string };
      assert.equal(meta._type, 'meta');

      seedFolder({ id: '1:/late', virtualPath: '/late', name: 'late' });
      seedFile({ id: 'f-late', virtualPath: '/late/new.txt', sizeBytes: 2048, accountId: 'acc-1' });

      const streamedRecords: Array<{ _type: string; virtualPath?: string }> = [];
      for await (const line of gen) {
        streamedRecords.push(JSON.parse(line) as { _type: string; virtualPath?: string });
      }

      const exportedFolders = streamedRecords.filter((r) => r._type === 'folders').map((r) => r.virtualPath);
      const exportedFiles = streamedRecords.filter((r) => r._type === 'files').map((r) => r.virtualPath);
      assert.deepEqual(exportedFolders, ['/docs']);
      assert.deepEqual(exportedFiles, ['/docs/a.txt']);

      const cancelledGen = exportMod.iterateExportJsonl({ preset: 'full' });
      const cancelledFirst = await cancelledGen.next();
      assert.equal(cancelledFirst.done, false);
      await cancelledGen.return(undefined);

      const afterExport = await exportMod.buildCanonicalExport({});
      assert.equal((afterExport.files as unknown[]).length, 2);
    });
  });
});
