import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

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
    email?: string;
    poolId?: number;
    quotaLimitBytes?: number;
    quotaUsedBytes?: number;
    syncState?: 'idle' | 'syncing' | 'error';
    isDisabled?: boolean;
  }): void {
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state, is_disabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        opts.email ?? `${opts.id}@example.com`,
        opts.id,
        opts.poolId ?? 1,
        opts.quotaLimitBytes ?? 15 * GIB,
        opts.quotaUsedBytes ?? 0,
        opts.syncState ?? 'idle',
        opts.isDisabled ? 1 : 0
      );
  }

  function seedFile(opts: {
    id: string;
    poolId?: number;
    virtualPath: string;
    name?: string;
    sizeBytes: number;
    accountId: string;
    driveFileId?: string;
    isTrashed?: boolean;
  }): void {
    const name = opts.name ?? opts.virtualPath.split('/').filter(Boolean).at(-1) ?? 'file.bin';
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, is_trashed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        opts.poolId ?? 1,
        opts.virtualPath,
        name,
        opts.sizeBytes,
        opts.accountId,
        opts.driveFileId ?? `drive-${opts.id}`,
        opts.isTrashed ? 1 : 0
      );
  }

  function seedFolder(opts: {
    id: string;
    poolId?: number;
    virtualPath: string;
    name?: string;
    parentFolderId?: string | null;
  }): void {
    const name = opts.name ?? opts.virtualPath.split('/').filter(Boolean).at(-1) ?? 'folder';
    env.sqlite
      .prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(opts.id, opts.poolId ?? 1, opts.virtualPath, name, opts.parentFolderId ?? null);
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

      // Exact boundary checks for isOverCeiling
      assert.equal(quota.isOverCeiling(limit, usableLimit), false);
      assert.equal(quota.isOverCeiling(limit, usableLimit + 1), true);
      assert.equal(quota.isOverCeiling(limit, limit), true);
      assert.equal(quota.isOverCeiling(0, 0), false);

      // Single-file ceiling boundary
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

      // 0-byte upload succeeds at exact usableLimit, but rejects at usableLimit + 1 and limit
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

      // Two uploads at identical oldestTs + one later upload + one download at oldestTs
      quota.recordTransferSync('acc-1', 'upload', 100 * MIB, oldestTs, 1);
      quota.recordTransferSync('acc-1', 'upload', 50 * MIB, oldestTs, 1);
      quota.recordTransferSync('acc-1', 'upload', 200 * MIB, latestTs, 1);
      quota.recordTransferSync('acc-1', 'download', 75 * MIB, oldestTs, 1);

      // 1ms before oldestTs expires: all 3 uploads and the download are active
      const beforeExpiryMs = oldestTs + quota.ROLLING_WINDOW_MS - 1;
      const statsBefore = await quota.getAccountTransferStats('acc-1', beforeExpiryMs);
      assert.equal(statsBefore.uploadedBytes24h, 350 * MIB);
      assert.equal(statsBefore.remainingUploadBytes24h, quota.DAILY_UPLOAD_LIMIT_BYTES - 350 * MIB);
      assert.equal(statsBefore.downloadedBytes24h, 75 * MIB);
      assert.equal(statsBefore.activeTransferCount24h, 3);
      assert.equal(statsBefore.nextExpiringBytes, 150 * MIB);
      assert.equal(statsBefore.nextResetMs, 1);
      assert.equal(statsBefore.fullResetMs, 10_001);

      // Exact boundary oldestTs + ROLLING_WINDOW_MS: oldestTs rows have expired
      const exactExpiryMs = oldestTs + quota.ROLLING_WINDOW_MS;
      const statsExact = await quota.getAccountTransferStats('acc-1', exactExpiryMs);
      assert.equal(statsExact.uploadedBytes24h, 200 * MIB);
      assert.equal(statsExact.remainingUploadBytes24h, quota.DAILY_UPLOAD_LIMIT_BYTES - 200 * MIB);
      assert.equal(statsExact.downloadedBytes24h, 0);
      assert.equal(statsExact.activeTransferCount24h, 1);
      assert.equal(statsExact.nextExpiringBytes, 200 * MIB);
      assert.equal(statsExact.nextResetMs, 10_000);
      assert.equal(statsExact.fullResetMs, 10_000);

      // 1ms after oldestTs expiry: countdown decrements by 1ms
      const afterExpiryMs = exactExpiryMs + 1;
      const statsAfter = await quota.getAccountTransferStats('acc-1', afterExpiryMs);
      assert.equal(statsAfter.uploadedBytes24h, 200 * MIB);
      assert.equal(statsAfter.nextResetMs, 9_999);
      assert.equal(statsAfter.fullResetMs, 9_999);

      // Exact expiry of latestTs: rolling window is completely clear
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
      assert.equal(quota.getOverviewCacheDebugSnapshot()[0].earliestExpiryMs, expiry);
      const atExpiry = quota.getPooledStorageOverviewSync(1, expiry).accounts[0].transferStats;
      assert.equal(atExpiry.downloadedBytes24h, 0);
    });

    it('keeps overviewCache countdowns fresh during TTL, invalidates on recordTransferSync, and reflects in-flight reservations', async () => {
      env.reset();
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 2 * GIB });

      const t0 = BASE_NOW_MS;
      quota.recordTransferSync('acc-1', 'upload', 100 * MIB, t0, 1);

      // Populate cache at t1
      const t1 = t0 + 1_000;
      const overview1 = await quota.getPooledStorageOverview(1, t1);
      assert.equal(overview1.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 1_000);
      assert.equal(overview1.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS - 1_000);

      const cacheBefore = quota.getOverviewCacheDebugSnapshot();
      assert.equal(cacheBefore.length, 1);
      assert.equal(cacheBefore[0].cachedAtMs, t1);

      // Advance 5s inside the 30s TTL: cache stays warm (same cachedAtMs), countdowns advance by 5s
      const t2 = t1 + 5_000;
      const overview2 = await quota.getPooledStorageOverview(1, t2);
      assert.equal(overview2.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(overview2.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(quota.getOverviewCacheDebugSnapshot()[0].cachedAtMs, t1);

      // Active in-flight reservation reflects immediately on warm cache hit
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

      // recordTransferSync invalidates cache immediately
      quota.recordTransferSync('acc-1', 'upload', 250 * MIB, t2, 1);
      assert.equal(quota.getOverviewCacheDebugSnapshot().length, 0);

      const overview3 = await quota.getPooledStorageOverview(1, t2);
      assert.equal(overview3.accounts[0].transferStats.uploadedBytes24h, 350 * MIB);
      assert.equal(overview3.accounts[0].transferStats.nextResetMs, quota.ROLLING_WINDOW_MS - 6_000);
      assert.equal(overview3.accounts[0].transferStats.fullResetMs, quota.ROLLING_WINDOW_MS);

      // Cache expires cleanly at exact earliestExpiryMs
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
      // Active files total: 4 + 12 + 20 + 10 = 46 MiB (excludes 50 + 30 MiB trashed)
      assert.equal(overview.totalTsubasaUsedBytes, 46 * MIB);
      assert.equal(overview.accounts[0].tsubasaUsedBytes, 46 * MIB);
    });
  });

  describe('placement: affinity, branch splitting, best-fit, deterministic ties, and atomic reservations', () => {
    it('walks ancestor affinity up to top-level folder and stops before root /', async () => {
      env.reset();
      // acc-big has 10 GiB headroom; acc-tight has 4 GiB headroom (best-fit for small files)
      seedAccount({ id: 'acc-big', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 4.5 * GIB });
      seedAccount({ id: 'acc-tight', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 10.5 * GIB });

      // Existing file under /projects/alpha lives on acc-big
      seedFile({
        id: 'f-existing',
        virtualPath: '/projects/alpha/design.pdf',
        sizeBytes: 10 * MIB,
        accountId: 'acc-big',
      });

      // Nested descendant inherits ancestor affinity -> picks acc-big despite acc-tight being tighter best-fit
      const nestedDecision = await placement.selectPlacementForFile(
        { virtualPath: '/projects/alpha/sub/deep/spec.pdf', sizeBytes: 100 * MIB },
        undefined,
        BASE_NOW_MS,
        undefined,
        1
      );
      assert.equal(nestedDecision.accountId, 'acc-big');
      assert.equal(nestedDecision.reason, 'folder_affinity');

      // Root-level file and unrelated top-level folder stop before '/' -> fall back to best-fit (acc-tight)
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
      // acc-a: 3 GiB headroom, acc-b: 5 GiB headroom
      seedAccount({ id: 'acc-a', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 11.5 * GIB });
      seedAccount({ id: 'acc-b', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 9.5 * GIB });

      // Total under /archive is 6 GiB (> 5 GiB max account), so /archive splits into /archive/part1 (2.5 GiB) and /archive/part2 (3.5 GiB)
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
      // part1 (2.5 GiB) best-fits acc-a (3 GiB headroom) as a cohesive branch
      assert.equal(byPath.get('/archive/part1/a.bin')?.accountId, 'acc-a');
      assert.equal(byPath.get('/archive/part1/b.bin')?.accountId, 'acc-a');
      // part2 (3.5 GiB) fits acc-b (5 GiB headroom) as a cohesive branch
      assert.equal(byPath.get('/archive/part2/c.bin')?.accountId, 'acc-b');
      assert.equal(byPath.get('/archive/part2/d.bin')?.accountId, 'acc-b');
    });

    it('breaks equal-headroom and equal-affinity ties deterministically by account ID ascending', async () => {
      env.reset();
      // Insert in non-alphabetical order
      seedAccount({ id: 'acc-c', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });
      seedAccount({ id: 'acc-a', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });
      seedAccount({ id: 'acc-b', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 5 * GIB });

      const eligible = await placement.getEligibleAccounts(1, BASE_NOW_MS);
      assert.deepEqual(
        eligible.map((c) => c.id),
        ['acc-a', 'acc-b', 'acc-c']
      );

      // Even if candidates are passed unsorted into simulateBatchPlacement, best-fit tie breaks by id ascending
      const reversed = [...eligible].reverse();
      const simPlan = await placement.simulateBatchPlacement(
        [{ virtualPath: '/tie/file.bin', sizeBytes: 100 * MIB }],
        reversed
      );
      assert.equal(simPlan.decisions[0].accountId, 'acc-a');

      // Equal affinity file count (2 files each on acc-c and acc-b under /shared) -> deterministic acc-b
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
      // Single account with exactly 1 GiB headroom above 512 MiB reserve
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 13.5 * GIB });

      // Two concurrent 700 MiB uploads cannot both reserve against 1 GiB headroom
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

      // Releasing twice is idempotent and does not corrupt subsequent reservations
      const firstRelease = succeeded[0].value.release;
      firstRelease();
      firstRelease();
      assert.deepEqual(placement.getInFlightAccountReservationsSnapshot(), {});

      // Now test 750 GiB 24h cap concurrency via validateAndReserveTargetPlacement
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
      // acc-1: 2 GiB headroom
      seedAccount({ id: 'acc-1', quotaLimitBytes: 15 * GIB, quotaUsedBytes: 12.5 * GIB });
      seedFile({ id: 'ex-1', virtualPath: '/docs/a.bin', sizeBytes: 500 * MIB, accountId: 'acc-1' });
      seedFile({ id: 'ex-2', virtualPath: '/docs/b.bin', sizeBytes: 1 * GIB, accountId: 'acc-1' });

      // 1. reject / skip / replace / keep_both against existing files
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

      // 2. Partial failure: replace item A succeeds (replaces 500 MiB), replace item B fails reject_headroom (must NOT count its 1 GiB existing size!)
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

      // 3. reject_quota_24h diagnostic when headroom is sufficient but 750 GiB 24h cap is reached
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

      // Duplicate new path under defaultConflict: 'reject' -> second is conflict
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

      // Duplicate new path under 'skip' -> second is skipped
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

      // Duplicate path under 'keep_both' with distinct sizes -> exact size pairing per item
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

      // Duplicate 'replace' against existing 300 MiB DB file:
      // first replaces 300 MiB DB file (with 100 MiB), second replaces first's 100 MiB (with 200 MiB)
      // net delta = final 200 MiB - initial 300 MiB = -100 MiB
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

      // Path filter with trailing slash and backslashes normalizes to '/docs' and includes folder + file
      const filtered = await exportMod.buildCanonicalExport({ path: ' \\docs\\ ' });
      assert.equal((filtered.filters as { path: string }).path, '/docs');
      assert.equal((filtered.folders as Array<{ virtualPath: string }>).length, 1);
      assert.equal((filtered.folders as Array<{ virtualPath: string }>)[0].virtualPath, '/docs');
      assert.equal((filtered.files as Array<{ virtualPath: string }>).length, 1);
      assert.equal((filtered.files as Array<{ virtualPath: string }>)[0].virtualPath, '/docs/a.txt');

      // Snapshot isolation across yields in iterateExportJsonl
      const gen = exportMod.iterateExportJsonl({ preset: 'full' });
      const first = await gen.next();
      assert.equal(first.done, false);
      const meta = JSON.parse(first.value) as { _type: string };
      assert.equal(meta._type, 'meta');

      // Perform a concurrent write on main sqlite connection while export generator is mid-stream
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

      // Early cancellation closes snapshot connection cleanly (no locked handle on Windows)
      const cancelledGen = exportMod.iterateExportJsonl({ preset: 'full' });
      const cancelledFirst = await cancelledGen.next();
      assert.equal(cancelledFirst.done, false);
      await cancelledGen.return(undefined);

      // A subsequent canonical export sees the post-write state cleanly
      const afterExport = await exportMod.buildCanonicalExport({});
      assert.equal((afterExport.files as unknown[]).length, 2);
    });
  });
});
