import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ViewerStreamEvent } from '../../src/shared/folderViewerShare.js';
import {
  createServerTestEnv,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import { LanAccess } from '../../src/server/lan.js';
import { MAX_SINGLE_FILE_BYTES } from '../../src/shared/storageLimits.js';
import type { StatCatalogResult } from '../../src/server/storage/catalogQuery.js';
import {
  buildLanControlUrl, INSTANCE_LEASE_TTL_MS, isLanControlUrl, LAN_SESSION_TTL_MS,
  MAX_OAUTH_IMPORT_BYTES, PAIRING_CODE_TTL_MS,
} from '../../src/shared/lanAccess.js';

const SHARE_POOL_ID = 1_000_000;
const QUOTA_15GB = 15 * 1024 * 1024 * 1024;

describe('S1-5: Tier 1 routes, virtual paths, ETag, instance lease, pools, export, sync/jobs', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let resetDriveRuntimeStateForTests: () => void;
  let bumpPoolRevision: (poolId?: number) => number;
  let recordAuthCompleted: typeof import('../../src/server/routes/instance.js').recordAuthCompleted;
  let calculateUsableLimit: (limit: number) => number;
  let toAccountRef: (accountId: string) => string;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [dbMod, driveMod, driveDebugMod, instanceMod, storageMod, redactMod] = await Promise.all([
      import('../../src/server/db/index.js'),
      import('../../src/server/drive/index.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/routes/instance.js'),
      import('../../src/server/storage/index.js'),
      import('../../src/shared/redact.js'),
    ]);

    bumpPoolRevision = dbMod.bumpPoolRevision;
    resetDriveRuntimeStateForTests = driveDebugMod.resetDriveRuntimeStateForTests;
    authPool = driveMod.authPool;
    recordAuthCompleted = instanceMod.recordAuthCompleted;
    calculateUsableLimit = storageMod.calculateUsableLimit;
    toAccountRef = redactMod.toAccountRef;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function seedAccount(
    id: string,
    email: string,
    poolId = 1,
    quotaLimitBytes = QUOTA_15GB,
    quotaUsedBytes = 0
  ) {
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'idle')`
      )
      .run(id, email, email.split('@')[0], poolId, quotaLimitBytes, quotaUsedBytes, `root-${id}`);
  }

  function seedSharePool() {
    env.sqlite
      .prepare(
        `INSERT OR IGNORE INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (?, 'Share Pool', 'share', 1000000, 'Tsubasa_Share_Pool', 1)`
      )
      .run(SHARE_POOL_ID);
  }

  function seedFolder(poolId: number, virtualPath: string, parentFolderId: string | null = null) {
    const id = `${poolId}:${virtualPath}`;
    const name = virtualPath.split('/').filter(Boolean).at(-1) ?? '';
    env.sqlite
      .prepare(
        `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, poolId, virtualPath, name, parentFolderId);
    return id;
  }

  function seedFile(opts: {
    id: string;
    poolId?: number;
    virtualPath: string;
    sizeBytes?: number;
    accountId: string;
    driveFileId?: string;
    folderId?: string | null;
    isTrashed?: boolean;
    hash?: string | null;
  }) {
    const poolId = opts.poolId ?? 1;
    const name = opts.virtualPath.split('/').filter(Boolean).at(-1) ?? 'file';
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, trashed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.id,
        poolId,
        opts.virtualPath,
        name,
        opts.sizeBytes ?? 100,
        'text/plain',
        opts.hash ?? null,
        opts.accountId,
        opts.driveFileId ?? `drv-${opts.id}`,
        opts.folderId ?? null,
        opts.isTrashed ? 1 : 0,
        opts.isTrashed ? Math.floor(Date.now() / 1000) : null
      );
  }

  describe('virtual path normalization and glob search', () => {
    it('keeps stat enrichment opt-in and summarizes only active descendants with current physical mappings', async () => {
      seedAccount('summary-a', 'summary-a@example.com');
      seedAccount('summary-b', 'summary-b@example.com');
      env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Other', 'other', '_Other')").run();
      seedAccount('summary-other', 'summary-other@example.com', 2);
      const docs = seedFolder(1, '/docs');
      const sub = seedFolder(1, '/docs/sub', docs);
      seedFolder(1, '/docs/sub/deeper', sub);
      seedFolder(1, '/empty');
      seedFolder(1, '/docs2');
      seedFile({ id: 'at-ceiling', virtualPath: '/docs/exact', accountId: 'summary-a', folderId: docs, sizeBytes: MAX_SINGLE_FILE_BYTES });
      seedFile({ id: 'over-ceiling', virtualPath: '/docs/sub/large', accountId: 'summary-b', folderId: sub, sizeBytes: MAX_SINGLE_FILE_BYTES + 1 });
      seedFile({ id: 'zero', virtualPath: '/docs/zero', accountId: 'summary-a', folderId: docs, sizeBytes: 0 });
      seedFile({ id: 'trash', virtualPath: '/docs/trash', accountId: 'summary-a', folderId: docs, sizeBytes: MAX_SINGLE_FILE_BYTES * 3, isTrashed: true });
      seedFile({ id: 'neighbor', virtualPath: '/docs2/neighbor', accountId: 'summary-a', sizeBytes: 7 });
      seedFile({ id: 'other-pool', virtualPath: '/docs/other', poolId: 2, accountId: 'summary-other', sizeBytes: 900 });
      const insertMapping = env.sqlite.prepare('INSERT INTO drive_folder_paths VALUES (?, ?, ?, ?)');
      insertMapping.run('summary-a', 'root-summary-a', 'physical-a', '/docs');
      insertMapping.run('summary-a', 'root-summary-a', 'physical-a-duplicate', '/docs');
      insertMapping.run('summary-a', 'old-root', 'stale', '/docs');
      insertMapping.run('summary-b', 'root-summary-b', 'physical-b', '/docs');
      insertMapping.run('summary-other', 'root-summary-other', 'other', '/docs');
      const app = env.createApp({ enableHttpLogger: false });
      const get = async (query: string) => {
        const response = await app.request(`/api/items/stat?poolId=1&${query}`);
        assert.equal(response.status, 200);
        return await response.json() as StatCatalogResult;
      };
      for (const suffix of ['', '&summary=false&includeDriveFolders=false']) {
        const plain = await get(`path=/docs${suffix}`);
        assert.equal(plain.kind, 'folder');
        assert.equal('summary' in plain.item, false);
        assert.equal('driveFolders' in plain.item, false);
      }
      const enriched = await get('path=/docs&summary=true&includeDriveFolders=true');
      assert.equal(enriched.kind, 'folder');
      if (enriched.kind !== 'folder') assert.fail('Expected folder stat');
      assert.deepEqual(enriched.item.summary, {
        fileCount: 3, folderCount: 2, directSubfolderCount: 1,
        totalBytes: MAX_SINGLE_FILE_BYTES * 2 + 1, largestFileSizeBytes: MAX_SINGLE_FILE_BYTES + 1,
        ceilingSizeBytes: MAX_SINGLE_FILE_BYTES, exceedsCeilingCount: 1,
        accounts: [
          { accountId: 'summary-b', fileCount: 1, totalBytes: MAX_SINGLE_FILE_BYTES + 1 },
          { accountId: 'summary-a', fileCount: 2, totalBytes: MAX_SINGLE_FILE_BYTES },
        ],
      });
      assert.deepEqual(enriched.item.driveFolders?.map((row) => row.driveFolderId), ['physical-a', 'physical-a-duplicate', 'physical-b']);
      const empty = await get('path=/empty&summary=true&includeDriveFolders=true');
      if (empty.kind !== 'folder') assert.fail('Expected empty folder stat');
      assert.deepEqual(empty.item.summary, {
        fileCount: 0, folderCount: 0, directSubfolderCount: 0, totalBytes: 0,
        largestFileSizeBytes: null, ceilingSizeBytes: MAX_SINGLE_FILE_BYTES, exceedsCeilingCount: 0, accounts: [],
      });
      assert.deepEqual(empty.item.driveFolders, []);
      const root = await get('path=/&summary=true&includeDriveFolders=true');
      if (root.kind !== 'folder') assert.fail('Expected root folder stat');
      assert.equal(root.item.id, null);
      assert.equal(root.item.summary?.fileCount, 4);
      assert.equal(root.item.summary?.folderCount, 5);
      assert.equal(root.item.summary?.directSubfolderCount, 3);
      assert.deepEqual(root.item.driveFolders?.map((row) => row.driveFolderId), ['root-summary-a', 'root-summary-b']);
      const file = await get('path=/docs/zero&summary=true&includeDriveFolders=true');
      assert.equal(file.kind, 'file');
      assert.equal('summary' in file.item, false);
      assert.equal('driveFolders' in file.item, false);
      for (const query of ['summary=1', 'summary=', 'includeDriveFolders=yes']) {
        const invalid = await app.request(`/api/items/stat?path=/docs&${query}`);
        assert.equal(invalid.status, 400);
        assert.equal((await invalid.json() as { code: string }).code, 'VALIDATION_ERROR');
      }
      assert.equal((await app.request('/api/items/stat?path=/missing&summary=true')).status, 404);
      assert.equal(fakeDrive.getRequests().length, 0);
    });

    it('returns stored hashes for every catalog listing path and null for folders', async () => {
      seedAccount('hash-account', 'hash@example.com');
      const folderId = seedFolder(1, '/docs');
      const hash = 'd41d8cd98f00b204e9800998ecf8427e';
      seedFile({ id: 'hash-root', virtualPath: '/root.txt', accountId: 'hash-account', hash });
      seedFile({ id: 'hash-nested', virtualPath: '/docs/nested.txt', accountId: 'hash-account', folderId, hash });
      seedFile({ id: 'hash-missing', virtualPath: '/docs/no-hash.txt', accountId: 'hash-account', folderId });
      const app = env.createApp({ enableHttpLogger: false });

      for (const query of [
        'path=/&recursive=false',
        'path=/docs&recursive=false',
        'path=/&recursive=true',
        'path=/docs&recursive=true',
        'path=/&recursive=true&accountId=hash-account',
      ]) {
        const response = await app.request(`/api/items/find?${query}`);
        assert.equal(response.status, 200);
        const body = await response.json() as {
          items: Array<{ kind: string; id: string; hash: string | null }>;
        };
        assert.ok(body.items.length > 0, query);
        for (const item of body.items) {
          assert.equal(item.hash, item.kind === 'folder' || item.id === 'hash-missing' ? null : hash, query);
        }
      }
    });

    it('classifies an unavailable download auth client without requesting Drive media', async () => {
      seedAccount('unavailable@example.com', 'unavailable@example.com');
      seedFile({ id: 'auth-missing', virtualPath: '/auth-missing.txt', accountId: 'unavailable@example.com' });
      const app = env.createApp({ enableHttpLogger: false });
      const response = await app.request('/api/files/auth-missing/download?poolId=1');
      assert.equal(response.status, 401);
      const body = await response.json() as { error: string; code: string; hint: string; details: unknown };
      assert.equal(body.code, 'AUTH_ERROR');
      assert.deepEqual(body.details, { accountId: 'unavailable@example.com', reason: 'auth_client_unavailable' });
      assert.ok(body.error.includes('unavailable@example.com'));
      assert.ok(body.hint.includes('tsubasa auth check <account>'));
      assert.equal(fakeDrive.getRequests().length, 0);
    });

    it('normalizes trailing slashes, backslashes, repeated slashes, dot segments, and traversal across dir, stat, find, folders, export, and zero-byte download', async () => {
      seedAccount('acc-1', 'alpha@example.com');
      const docsId = seedFolder(1, '/docs', null);
      const subId = seedFolder(1, '/docs/sub', docsId);
      seedFile({
        id: 'f-note',
        virtualPath: '/docs/sub/notes.md',
        sizeBytes: 42,
        accountId: 'acc-1',
        folderId: subId,
      });
      seedFile({
        id: 'f-zero',
        virtualPath: '/docs/empty.txt',
        sizeBytes: 0,
        accountId: 'acc-1',
        folderId: docsId,
        hash: 'd41d8cd98f00b204e9800998ecf8427e',
      });
      seedFile({
        id: 'f-top',
        virtualPath: '/docs/readme.txt',
        sizeBytes: 10,
        accountId: 'acc-1',
        folderId: docsId,
      });

      const app = env.createApp({ enableHttpLogger: false });

      for (const rawPath of ['docs\\', '/docs/./sub/..']) {
        const res = await app.request(`/api/files?mode=dir&path=${encodeURIComponent(rawPath)}`);
        assert.equal(res.status, 200, `dir failed for ${rawPath}`);
        const body = (await res.json()) as {
          currentPath: string;
          folders: Array<{ virtualPath: string }>;
          files: Array<{ virtualPath: string }>;
        };
        assert.equal(body.currentPath, '/docs');
        assert.deepEqual(
          body.folders.map((f) => f.virtualPath),
          ['/docs/sub']
        );
        assert.equal(body.files.length, 2);

        const findRes = await app.request(`/api/items/find?recursive=false&path=${encodeURIComponent(rawPath)}`);
        assert.equal(findRes.status, 200);
        const found = (await findRes.json()) as { path: string; items: Array<{ virtualPath: string }> };
        assert.equal(found.path, '/docs');
        assert.deepEqual(found.items.map((item) => item.virtualPath), [
          '/docs/empty.txt',
          '/docs/readme.txt',
          '/docs/sub',
        ]);
      }

      const rootFindRes = await app.request('/api/items/find?recursive=false');
      assert.equal(rootFindRes.status, 200);
      const rootFound = (await rootFindRes.json()) as { items: Array<{ virtualPath: string }> };
      assert.deepEqual(rootFound.items.map((item) => item.virtualPath), ['/docs']);

      const fileStatRes = await app.request(`/api/items/stat?path=${encodeURIComponent('../../docs/sub/./notes.md/')}`);
      assert.equal(fileStatRes.status, 200);
      const fileStatBody = (await fileStatRes.json()) as { kind: string; item: { id: string } };
      assert.equal(fileStatBody.kind, 'file');
      assert.equal(fileStatBody.item.id, 'f-note');

      const folderStatRes = await app.request(`/api/items/stat?path=${encodeURIComponent('/docs/sub/')}`);
      assert.equal(folderStatRes.status, 200);
      const folderStatBody = (await folderStatRes.json()) as { kind: string; item: { virtualPath: string } };
      assert.equal(folderStatBody.kind, 'folder');
      assert.equal(folderStatBody.item.virtualPath, '/docs/sub');

      const globDeepRes = await app.request(
        `/api/items/find?path=${encodeURIComponent('/docs/')}&glob=${encodeURIComponent('/docs/**/*.md')}`
      );
      assert.equal(globDeepRes.status, 200);
      const globDeep = (await globDeepRes.json()) as {
        path: string;
        items: Array<{ virtualPath: string }>;
      };
      assert.equal(globDeep.path, '/docs');
      assert.deepEqual(
        globDeep.items.map((i) => i.virtualPath),
        ['/docs/sub/notes.md']
      );

      const globStarRes = await app.request(
        `/api/items/find?glob=${encodeURIComponent('/docs/*.txt')}`
      );
      assert.equal(globStarRes.status, 200);
      const globStar = (await globStarRes.json()) as { items: Array<{ virtualPath: string }> };
      assert.deepEqual(
        globStar.items.map((i) => i.virtualPath),
        ['/docs/empty.txt', '/docs/readme.txt']
      );

      const globQuestionRes = await app.request(
        `/api/items/find?glob=${encodeURIComponent('empt?.txt')}`
      );
      assert.equal(globQuestionRes.status, 200);
      const globQuestion = (await globQuestionRes.json()) as { items: Array<{ virtualPath: string }> };
      assert.deepEqual(
        globQuestion.items.map((i) => i.virtualPath),
        ['/docs/empty.txt']
      );

      const page1Res = await app.request('/api/items/find?path=/docs&limit=2');
      assert.equal(page1Res.status, 200);
      const page1 = (await page1Res.json()) as {
        items: Array<{ virtualPath: string }>;
        nextCursor: string | null;
        hasMore: boolean;
      };
      assert.equal(page1.items.length, 2);
      assert.equal(page1.hasMore, true);
      assert.ok(page1.nextCursor);

      const page2Res = await app.request(
        `/api/items/find?path=/docs&limit=2&afterPath=${encodeURIComponent(page1.nextCursor!)}`
      );
      assert.equal(page2Res.status, 200);
      const page2 = (await page2Res.json()) as { items: Array<{ virtualPath: string }> };
      assert.ok(page2.items.length >= 1);
      assert.ok(page2.items.every((item) => item.virtualPath > page1.nextCursor!));

      const createFolderRes = await app.request('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ virtualPath: '/projects/alpha/', name: 'alpha' }),
      });
      assert.equal(createFolderRes.status, 201);
      const createdFolder = (await createFolderRes.json()) as { virtualPath: string };
      assert.equal(createdFolder.virtualPath, '/projects/alpha');

      const dupFolderRes = await app.request('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ virtualPath: '/projects/alpha', name: 'alpha' }),
      });
      assert.equal(dupFolderRes.status, 409);
      assert.equal(((await dupFolderRes.json()) as { code: string }).code, 'FOLDER_EXISTS');

      const fileCollisionRes = await app.request('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ virtualPath: '/docs/readme.txt', name: 'readme.txt' }),
      });
      assert.equal(fileCollisionRes.status, 409);
      assert.equal(((await fileCollisionRes.json()) as { code: string }).code, 'ITEM_EXISTS');

      const exportRes = await app.request(`/api/export?path=${encodeURIComponent('/docs/')}&include=files`);
      assert.equal(exportRes.status, 200);
      const exportBody = (await exportRes.json()) as {
        filters: { path: string };
        files: Array<{ virtualPath: string }>;
      };
      assert.equal(exportBody.filters.path, '/docs');
      assert.equal(exportBody.files.length, 3);

      const zeroRes = await app.request(
        `/api/files/${encodeURIComponent('//docs/empty.txt/')}/download`
      );
      assert.equal(zeroRes.status, 200);
      assert.equal(zeroRes.headers.get('content-length'), '0');
      assert.equal(zeroRes.headers.get('x-tsubasa-file-id'), 'f-zero');
      assert.equal(await zeroRes.text(), '');
    });
  });

  describe('Share Pool 403 guards across mutating routers', () => {
    it('rejects mutations against Share Pool across folders, files, items, pools, sync, rebalance, discrepancies, transfers, and share', async () => {
      seedSharePool();
      seedAccount('share-acc', 'share@example.com', SHARE_POOL_ID);
      seedFile({
        id: 'share-file-1',
        poolId: SHARE_POOL_ID,
        virtualPath: '/shared.bin',
        accountId: 'share-acc',
      });

      const app = env.createApp({ enableHttpLogger: false });

      const cases: Array<{ label: string; req: RequestInit & { url: string }; expectedCode: string }> = [
        {
          label: 'POST /api/folders',
          req: {
            url: '/api/folders',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ virtualPath: '/nope', name: 'nope', poolId: SHARE_POOL_ID }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/files/upload',
          req: {
            url: `/api/files/upload?poolId=${SHARE_POOL_ID}&virtualPath=/a.bin&sizeBytes=0`,
            method: 'POST',
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/items/move/plan',
          req: {
            url: '/api/items/move/plan',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              items: [{ kind: 'file', id: 'share-file-1' }],
              targetFolderPath: '/dest',
              poolId: SHARE_POOL_ID,
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/items/move',
          req: {
            url: '/api/items/move',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              items: [{ kind: 'file', id: 'share-file-1' }],
              targetFolderPath: '/dest',
              poolId: SHARE_POOL_ID,
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/items/copy',
          req: {
            url: '/api/items/copy',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              items: [{ kind: 'file', id: 'share-file-1' }],
              targetFolderPath: '/dest',
              poolId: SHARE_POOL_ID,
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/items/rename',
          req: {
            url: '/api/items/rename',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'file',
              id: 'share-file-1',
              name: 'renamed.bin',
              poolId: SHARE_POOL_ID,
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'PATCH /api/pools/:shareId',
          req: {
            url: `/api/pools/${SHARE_POOL_ID}`,
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Renamed' }),
          },
          expectedCode: 'SHARE_POOL_PROTECTED',
        },
        {
          label: 'DELETE /api/pools/:shareId',
          req: { url: `/api/pools/${SHARE_POOL_ID}`, method: 'DELETE' },
          expectedCode: 'SHARE_POOL_PROTECTED',
        },
        {
          label: 'POST /api/pools/reorder with Share Pool',
          req: {
            url: '/api/pools/reorder',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order: [1, SHARE_POOL_ID] }),
          },
          expectedCode: 'SHARE_POOL_PROTECTED',
        },
        {
          label: 'POST /api/pools/:shareId/rebalance',
          req: { url: `/api/pools/${SHARE_POOL_ID}/rebalance`, method: 'POST' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/all',
          req: { url: `/api/sync/all?poolId=${SHARE_POOL_ID}`, method: 'POST' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/:shareAccId',
          req: { url: '/api/sync/share-acc', method: 'POST' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/:shareAccId/cold',
          req: { url: '/api/sync/share-acc/cold', method: 'POST' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/rebalance/file',
          req: {
            url: '/api/sync/rebalance/file',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: 'share-file-1', targetAccountId: 'share-acc' }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/rebalance/batch',
          req: {
            url: '/api/sync/rebalance/batch',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileIds: ['share-file-1'], targetAccountId: 'share-acc' }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/rebalance/batch/stream',
          req: {
            url: '/api/sync/rebalance/batch/stream',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileIds: ['share-file-1'], targetAccountId: 'share-acc' }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/rebalance/auto/:shareAccId',
          req: { url: '/api/sync/rebalance/auto/share-acc', method: 'POST' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'GET /api/sync/external-changes/:shareAccId',
          req: { url: '/api/sync/external-changes/share-acc', method: 'GET' },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/sync/resolve/accept',
          req: {
            url: '/api/sync/resolve/accept',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accountId: 'share-acc', driveFileId: 'drv-1' }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/transfers/upload/plan',
          req: {
            url: '/api/transfers/upload/plan',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              poolId: SHARE_POOL_ID,
              items: [{ virtualPath: '/a.bin', sizeBytes: 10 }],
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/share/inspect',
          req: {
            url: '/api/share/inspect',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: SHARE_POOL_ID,
              items: [{ kind: 'file', id: 'share-file-1' }],
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/share/validate',
          req: {
            url: '/api/share/validate',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: SHARE_POOL_ID,
              items: [{ kind: 'file', id: 'share-file-1' }],
              selectedAccountIds: [],
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
        {
          label: 'POST /api/share/execute',
          req: {
            url: '/api/share/execute',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: SHARE_POOL_ID,
              items: [{ kind: 'file', id: 'share-file-1' }],
              selectedAccountIds: [],
            }),
          },
          expectedCode: 'SHARE_POOL_READ_ONLY',
        },
      ];

      for (const tc of cases) {
        const { url, ...init } = tc.req;
        const res = await app.request(url, init);
        assert.equal(res.status, 403, `Expected 403 for ${tc.label}, got ${res.status}`);
        const body = (await res.json()) as { code?: string };
        assert.equal(body.code, tc.expectedCode, `Wrong error code for ${tc.label}`);
      }
    });
  });

  describe('ETag / 304 and If-None-Match list and wildcard', () => {
    it('checks If-None-Match on files and invalidates files, folders and trash ETags on pool revision bumps', async () => {
      const app = env.createApp({ enableHttpLogger: false });

      const checkWeakEtag = async (endpoint: string) => {
        const first = await app.request(endpoint);
        assert.equal(first.status, 200);
        const etag = first.headers.get('etag');
        assert.ok(etag && etag.startsWith('W/"'), `Missing weak ETag on ${endpoint}`);

        const exact304 = await app.request(endpoint, { headers: { 'If-None-Match': etag } });
        assert.equal(exact304.status, 304);
        return etag;
      };

      const filesTag = await checkWeakEtag('/api/files');
      for (const validator of [filesTag.slice(2), `W/"stale,1", ${filesTag}, "stale-2"`, ' * ']) {
        const res = await app.request('/api/files', { headers: { 'If-None-Match': validator } });
        assert.equal(res.status, 304, validator);
      }
      for (const nonMatching of ['"foo,*,bar"', 'W/"foo,*,bar"', '"stale", *']) {
        const res = await app.request('/api/files', { headers: { 'If-None-Match': nonMatching } });
        assert.equal(res.status, 200, `Unexpected match for ${nonMatching}`);
      }

      const tags = [
        ['/api/files', filesTag],
        ['/api/folders', await checkWeakEtag('/api/folders')],
        ['/api/trash', await checkWeakEtag('/api/trash')],
      ];
      bumpPoolRevision(1);
      for (const [endpoint, etag] of tags) {
        const afterBump = await app.request(endpoint, { headers: { 'If-None-Match': etag } });
        assert.equal(afterBump.status, 200);
        assert.notEqual(afterBump.headers.get('etag'), etag);
      }
    });
  });

  describe('LAN pairing and desktop ownership', () => {
    function post(body: unknown = {}, headers: Record<string, string> = {}): RequestInit {
      return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
    }

    function pairedApp() {
      const lan = new LanAccess(async () => ({ port: 8000, close: () => {} }));
      const app = env.createApp({ enableHttpLogger: false, lan });
      const remote = (route: string, init?: RequestInit, remoteAddress = '192.0.2.5') =>
        app.request('http://192.0.2.1:8000' + route, init, {
          incoming: { socket: { remoteAddress, localAddress: '192.0.2.1', localPort: 8000 } },
        });
      const issue = async () => {
        const res = await app.request('/api/lan/pairing-code', post());
        assert.equal(res.status, 200);
        const data = await res.json() as { code: string; expiresAt: number };
        assert.match(data.code, /^\d{8}$/);
        assert.equal(typeof data.expiresAt, 'number');
        assert.equal('links' in data, false);
        return data.code;
      };
      return { app, remote, issue };
    }

    it('resolves the control view without carrying workspace query parameters or fragments', () => {
      const url = buildLanControlUrl('http://127.0.0.1:9000/folder?auth=success#section');
      assert.equal(url, 'http://127.0.0.1:9000/lan');
      assert.equal(isLanControlUrl(url), true);
      assert.equal(isLanControlUrl(url + '/?foo=bar'), true);
      assert.equal(isLanControlUrl(url + '/extra'), false);
      assert.equal(isLanControlUrl('/lan'), false);
    });

    it('drops broken desktop streams without skipping later subscribers or claiming failed delivery', () => {
      const lan = new LanAccess();
      let attempts = 0;
      let received = 0;
      const subscribeBroken = () => lan.subscribeDesktop({
        key: 'broken',
        send(event) {
          if (event.type !== 'open-lan-window') return;
          attempts++;
          throw new Error('Disconnected');
        },
        close() { throw new Error('Already closed'); },
      });
      try {
        subscribeBroken();
        const unsubscribe = lan.subscribeDesktop({
          key: 'healthy',
          send(event) { if (event.type === 'open-lan-window') received++; },
          close() {},
        });
        assert.equal(lan.openWindow(), true);
        assert.equal(received, 1);
        unsubscribe();
        assert.equal(lan.openWindow(), false);
        assert.equal(attempts, 1);
        subscribeBroken();
        assert.equal(lan.openWindow(), false);
        assert.equal(attempts, 2);
      } finally {
        lan.stop();
      }
    });

    it('closes a listener that finishes binding during shutdown', async () => {
      let closed = false;
      const lan = new LanAccess(async () => {
        lan.stop();
        return { port: 8000, close: () => { closed = true; } };
      });
      await assert.rejects(lan.configure(true, async () => {}), /Server closing/);
      assert.equal(closed, true);
      assert.equal(lan.enabled, false);
    });

    it('enables LAN explicitly without creating a settings file', async () => {
      const staticDir = path.join(env.homeDir, 'opt-in-web');
      fs.mkdirSync(staticDir);
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');
      const config = path.join(env.homeDir, 'data', 'lan-access.json');
      const server = await env.startServer({ staticDir, enableLan: true });
      try {
        const status = await fetch(server.url + '/api/lan/status');
        assert.equal((await status.json()).enabled, true);
        assert.equal((await (await fetch(server.url + '/api/health')).json()).lanFrontend, 'static');
        assert.equal((await fetch(server.url + '/api/lan/config', post({ enabled: false }))).status, 200);
        assert.equal(fs.existsSync(config), false);
      } finally {
        await server.close();
      }
    });

    it('ignores a legacy enabled preference and resets LAN on restart', async () => {
      const staticDir = path.join(env.homeDir, 'web');
      fs.mkdirSync(staticDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');
      const config = path.join(env.homeDir, 'data', 'lan-access.json');
      const legacy = '{"enabled":true,"legacy":true}';
      fs.writeFileSync(config, legacy);
      let server = await env.startServer({ staticDir });
      try {
        assert.equal(server.hostname, '127.0.0.1');
        const status = async () => (await fetch(server.url + '/api/lan/status')).json() as Promise<{enabled: boolean; port: number | null}>;
        assert.equal((await status()).enabled, false);
        const toggle = (enabled: boolean) => fetch(server.url + '/api/lan/config', post({ enabled }));
        assert.equal((await toggle(true)).status, 200);
        const { port } = await status();
        assert.ok(port && port !== server.port);
        assert.equal((await fetch('http://127.0.0.1:' + port + '/')).status, 200);
        assert.equal(fs.readFileSync(config, 'utf8'), legacy);
        await server.close();
        server = await env.startServer({ staticDir });
        assert.equal((await status()).enabled, false);
        assert.equal((await status()).port, null);
        assert.equal((await toggle(true)).status, 200);
        assert.equal((await toggle(false)).status, 200);
        assert.equal(fs.readFileSync(config, 'utf8'), legacy);
        assert.equal((await status()).port, null);
        assert.equal((await fetch(server.url + '/api/health')).status, 200);
      } finally {
        await server.close();
        fs.rmSync(config, { force: true });
      }
    });

    it('serves only compiled assets and the pairing entry remotely and keeps native controls local', async () => {
      const lanStaticDir = path.join(env.homeDir, 'lan-only');
      fs.mkdirSync(path.join(lanStaticDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(lanStaticDir, 'index.html'), 'pairing');
      fs.writeFileSync(path.join(lanStaticDir, 'assets', 'stylex.css'), 'body {}');
      const lan = new LanAccess(async () => ({ port: 8000, close() {} }));
      const app = env.createApp({ enableHttpLogger: false, lan, lanStaticDir });
      const remote = (route: string, method = 'GET') => app.request('http://192.0.2.1:8000' + route, { method }, {
        incoming: { socket: { remoteAddress: '192.0.2.5', localAddress: '192.0.2.1', localPort: 8000 } },
      });
      try {
        await lan.configure(true, async () => {});
        assert.equal(await (await remote('/')).text(), 'pairing');
        const css = await remote('/assets/stylex.css');
        assert.equal(css.headers.get('cache-control'), 'no-cache');
        assert.equal(await css.text(), 'body {}');
        for (const route of ['/lan', '/lan/', '/@vite/client', '/src/client/main.tsx', '/server/index.js']) {
          assert.equal((await remote(route)).status, 404);
        }
        for (const res of [
          await remote('/api/lan/desktop-session/events'),
          await remote('/api/lan/open-window', 'POST'),
        ]) {
          assert.equal(res.status, 403);
          assert.equal((await res.json()).code, 'LOOPBACK_ONLY');
        }
      } finally {
        lan.stop();
      }
    });

    it('binds mobile leases to the cookie and accepts only visible native desktop proofs', async () => {
      const { app, remote, issue } = pairedApp();
      const claim = '/api/instance/claim';
      const session = '/api/lan/desktop-session';
      assert.equal((await remote('/api/accounts')).status, 403);
      assert.equal((await app.request('/api/lan/config', post({ enabled: true }))).status, 200);
      assert.equal((await remote('/api/accounts', { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 401);
      assert.equal((await remote('/api/lan/config', post({ enabled: false }))).status, 403);
      assert.equal((await remote('/api/health')).status, 403);
      assert.equal((await remote('/api/debug/state')).status, 403);
      for (const route of ['/api/accounts/auth-url/a', '/api/auth/callback']) {
        const blocked = await remote(route);
        assert.equal(blocked.status, 403);
        assert.equal((await blocked.json() as { code: string }).code, 'OAUTH_DESKTOP_ONLY');
      }
      assert.equal((await remote('/api/transfers/source-tokens')).status, 403);
      assert.equal((await remote('/api/transfers/source-tokens', { method: 'DELETE' })).status, 403);
      assert.equal((await remote('/api/transfers/import-drive/plan', post())).status, 403);
      assert.equal((await remote('/api/transfers/import-drive', post())).status, 403);
      for (const [route, init] of [
        ['/api/transfers/source-auth', undefined],
        ['/api/transfers/source-auth/start', post()],
        ['/api/transfers/source-auth/session', undefined],
        ['/api/transfers/source-auth/session/complete', post({ codeOrUrl: 'code' })],
        ['/api/share/folder-editors', post({})],
        ['/api/share/folder-viewers', post({
          serviceAccountEmail: 'bot@example-proj.iam.gserviceaccount.com',
          dryRun: true,
          targets: [{ poolId: 1, path: '/Music' }],
        })],
      ] as const) {
        const response = await remote(route, init);
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'LOOPBACK_ONLY');
      }
      assert.equal((await remote('/api/lan/status', undefined, '')).status, 403);
      const code = await issue();
      const pair = await remote('/api/lan/pair', post({ code }));
      assert.equal(pair.status, 200);
      const cookie = pair.headers.get('set-cookie')!;
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Lax/);
      assert.match(cookie, /Max-Age=86400/);
      assert.equal((await remote('/api/lan/pair', post({ code }))).status, 401);
      const headers = { Cookie: cookie.split(';')[0] };
      const status = await remote('/api/lan/status', { headers });
      assert.deepEqual(await status.json(), {
        paired: true, enabled: true, lanAvailable: true, port: null, isLoopback: false, addresses: [], sessionCount: 0,
      });
      assert.equal((await remote('/api/accounts', { headers })).status, 409);
      const mobile = post({ instanceId: 'phone', ownerKind: 'browser' }, headers);
      const granted = await remote(claim, mobile);
      assert.equal((await granted.json() as { ownerTier: string }).ownerTier, 'mobile');
      const filename = 'mobile.json';
      const content = JSON.stringify({ installed: { client_id: 'mobile', client_secret: 'test' } });
      const imported = await remote('/api/accounts/oauth/import', post({ filename, content }, headers));
      assert.equal(imported.status, 201);
      const { accountId } = await imported.json() as { accountId: string };
      const sourceFile = async (response: Response) => {
        assert.equal(response.status, 200);
        const { accounts } = await response.json() as { accounts: { accountId: string; sourceFile: string }[] };
        return accounts.find((account) => account.accountId === accountId)?.sourceFile;
      };
      for (const route of ['/api/accounts', '/api/accounts/pool?poolId=1']) {
        assert.equal(await sourceFile(await remote(route, { headers })), '');
        assert.equal(await sourceFile(await app.request(route)), path.join(env.homeDir, '.oauths', filename));
      }
      assert.equal((await remote('/api/transfers/upload', post({}, headers))).status, 409);
      assert.equal((await remote('/api/transfers/upload', post({}, { ...headers, 'x-tsubasa-instance-id': 'phone' }))).status, 400);
      assert.equal((await app.request(claim, post({ instanceId: 'local' }))).status, 200);
      assert.equal((await remote(claim, post({ instanceId: 'local', replaceInstanceId: 'local' }, headers))).status, 409);
      const native = { 'sec-tsubasa-electron': '1' };
      assert.equal((await app.request(session, post({ visible: true }, { ...native, 'sec-fetch-mode': 'cors' }))).status, 403);
      const issued = await app.request(session, post({ visible: true }, native));
      const { proof } = await issued.json() as { proof: string };
      const proofHeader = { 'x-tsubasa-electron-proof': proof };
      const desktop = { instanceId: 'desktop', ownerKind: 'electron' };
      assert.equal((await remote(claim, post(desktop, { ...headers, ...proofHeader }))).status, 403);
      assert.equal((await app.request(claim, post(desktop))).status, 403);
      assert.equal((await app.request(claim, post(desktop, proofHeader))).status, 200);
      assert.equal((await remote(claim, mobile)).status, 409);
      const setVisible = (visible: boolean) => app.request(session, { ...post({ visible }, proofHeader), method: 'PATCH' });
      assert.equal((await setVisible(false)).status, 200);
      assert.equal((await app.request(claim, post(desktop, proofHeader))).status, 403);
      assert.equal((await remote(claim, mobile)).status, 200);
      assert.equal((await setVisible(true)).status, 200);
      assert.equal((await app.request(claim, post(desktop, proofHeader))).status, 200);
      const { registerActiveDirectUpload } = await import('../../src/server/drive/index.js');
      const desktopUpload = registerActiveDirectUpload('desktop');
      desktopUpload.signal.addEventListener('abort', () => desktopUpload.unregister(), { once: true });
      try {
        assert.equal((await app.request('/api/lan/revoke', post())).status, 200);
        assert.equal(desktopUpload.signal.aborted, false);
      } finally {
        desktopUpload.unregister();
      }
      assert.equal((await remote(claim, mobile)).status, 401);
      assert.equal(env.buildDebugState().serverCore.activeInstanceLease?.instanceId, 'desktop');
      assert.equal((await app.request(session, { method: 'DELETE', headers: proofHeader })).status, 200);
      assert.equal(env.buildDebugState().serverCore.activeInstanceLease, null);
      assert.equal((await app.request(claim, post(desktop, proofHeader))).status, 403);
    });

    it('restricts replacements to the same paired browser and releases uploads on logout and disable', async () => {
      const { app, remote, issue } = pairedApp();
      const { registerActiveDirectUpload } = await import('../../src/server/drive/index.js');
      const toggle = (enabled: boolean) => app.request('/api/lan/config', post({ enabled }));
      assert.equal((await toggle(true)).status, 200);
      const pair = async () => {
        const res = await remote('/api/lan/pair', post({ code: await issue() }));
        assert.equal(res.status, 200);
        return { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
      };
      const first = await pair();
      const second = await pair();
      const claim = (headers: typeof first, instanceId: string, replaceInstanceId?: string) =>
        remote('/api/instance/claim', post({ instanceId, replaceInstanceId }, headers));
      assert.equal((await claim(first, 'phone-a')).status, 200);
      assert.equal((await claim(second, 'phone-b', 'phone-a')).status, 409);
      assert.equal((await claim(first, 'phone-c', 'phone-a')).status, 200);
      const firstUpload = registerActiveDirectUpload('phone-c');
      const secondUpload = registerActiveDirectUpload('phone-b');
      const cliUpload = registerActiveDirectUpload(null);
      for (const upload of [firstUpload, secondUpload, cliUpload]) {
        upload.signal.addEventListener('abort', () => upload.unregister(), { once: true });
      }
      try {
        const logout = await remote('/api/lan/logout', post({}, first));
        assert.equal(logout.status, 200);
        assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
        assert.equal(firstUpload.signal.aborted, true);
        assert.equal((await claim(first, 'phone-c')).status, 401);
        assert.equal((await claim(second, 'phone-b')).status, 200);
        assert.equal(secondUpload.signal.aborted, false);
        const oldCode = await issue();
        assert.equal((await toggle(false)).status, 200);
        assert.equal(secondUpload.signal.aborted, true);
        assert.equal(cliUpload.signal.aborted, false);
        assert.equal((await toggle(true)).status, 200);
        assert.equal((await claim(second, 'phone-b')).status, 401);
        assert.equal((await remote('/api/lan/pair', post({ code: oldCode }))).status, 401);
      } finally {
        firstUpload.unregister();
        secondUpload.unregister();
        cliUpload.unregister();
      }
    });

    it('expires a renewed lease and aborts owned transfers without another HTTP request', async (t) => {
      const { app } = pairedApp();
      const { registerActiveDirectUpload } = await import('../../src/server/drive/index.js');
      const upload = registerActiveDirectUpload('expiry');
      upload.signal.addEventListener('abort', () => upload.unregister(), { once: true });
      const payload = post({ instanceId: 'expiry' });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        assert.equal((await app.request('/api/instance/claim', payload)).status, 200);
        t.mock.timers.tick(1000);
        assert.equal((await app.request('/api/instance/heartbeat', payload)).status, 200);
        t.mock.timers.tick(INSTANCE_LEASE_TTL_MS - 1);
        await Promise.resolve();
        assert.equal(upload.signal.aborted, false);
        t.mock.timers.tick(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(upload.signal.aborted, true);
      } finally {
        t.mock.timers.reset();
        upload.unregister();
      }
    });

    it('limits pairing attempts and expires both codes and sessions', async () => {
      const { app, remote, issue } = pairedApp();
      await app.request('/api/lan/config', post({ enabled: true }));
      const now = Date.now();
      const clock = Date.now;
      try {
        const expired = await issue();
        Date.now = () => now + PAIRING_CODE_TTL_MS + 1000;
        const pair = (code: string, ip?: string) => remote('/api/lan/pair', post({ code }), ip);
        assert.equal((await pair(expired)).status, 401);
        for (let i = 0; i < 4; i++) assert.equal((await pair('bad')).status, 401);
        const valid = await issue();
        const limited = await pair(valid);
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('retry-after'), '300');
        const success = await pair(valid, '192.0.2.7');
        assert.equal(success.status, 200);
        for (let i = 0; i < 25; i++) {
          assert.equal((await pair('bad', '192.0.2.' + (10 + i))).status, 401);
        }
        assert.equal((await pair(await issue(), '192.0.2.90')).status, 429);
        Date.now = () => now + PAIRING_CODE_TTL_MS + LAN_SESSION_TTL_MS + 1001;
        const headers = { Cookie: success.headers.get('set-cookie')!.split(';')[0] };
        assert.equal((await remote('/api/accounts', { headers })).status, 401);
      } finally {
        Date.now = clock;
      }
    });

    it('enforces trusted origins for mutations, dev preflight and actual socket addresses', async () => {
      const { app } = pairedApp();
      for (const Origin of ['null', 'https://example.org', 'http://localhost:28302']) {
        assert.equal((await app.request('/api/lan/config', post({ enabled: true }, { Origin }))).status, 403);
      }
      const origin = 'http://localhost:28301';
      const preflight = await app.request('/api/files/upload', { method: 'OPTIONS', headers: { Origin: origin } });
      assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
      assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /x-tsubasa-instance-id/i);
      const devAllowed = await app.request('/api/health', { headers: { Origin: origin } });
      assert.equal(devAllowed.status, 200);
      const socketEnv = { incoming: { socket: { remoteAddress: '::ffff:127.0.0.1', localPort: 28300 } } };
      assert.equal((await app.request('http://localhost:28300/api/health', {}, socketEnv)).status, 200);
      assert.equal((await app.request('http://untrusted.example:28300/api/health', {}, socketEnv)).status, 403);

      const staticDir = path.join(env.homeDir, 'origin-static');
      fs.mkdirSync(staticDir, { recursive: true });
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');
      const staticApp = env.createApp({ enableHttpLogger: false, staticDir });
      for (const devOrigin of ['http://localhost:28301', 'http://127.0.0.1:28301']) {
        const blocked = await staticApp.request('/api/health', { headers: { Origin: devOrigin } });
        assert.equal(blocked.status, 403);
        assert.equal((await blocked.json() as { code: string }).code, 'ORIGIN_DENIED');
        const blockedPreflight = await staticApp.request('/api/files/upload', {
          method: 'OPTIONS',
          headers: { Origin: devOrigin },
        });
        assert.equal(blockedPreflight.status, 403);
      }
      const sameOrigin = await staticApp.request('http://localhost:28300/api/health', {
        headers: { Origin: 'http://localhost:28300' },
      });
      assert.equal(sameOrigin.status, 200);
    });

    it('rejects loopback browser upload requests without an active instance lease while allowing CLI fetch', async () => {
      const { app } = pairedApp();
      const origin = { Origin: 'http://localhost' };
      const cases: Array<[string, Record<string, string>]> = [
        ['/api/files/upload', origin],
        ['/api/transfers/upload', origin],
        ['/api/transfers/job-1/probe', origin],
        ['/api/transfers/job-1/chunk', origin],
        ['/api/transfers/upload', { 'Sec-Fetch-Site': 'same-origin' }],
        ['/api/transfers/upload', { 'Sec-Fetch-Dest': 'empty' }],
      ];
      for (const [route, headers] of cases) {
        const res = await app.request(route, post({}, headers));
        assert.equal(res.status, 409, `Expected 409 for ${route} with ${JSON.stringify(headers)}`);
        assert.equal((await res.json() as { code: string }).code, 'INSTANCE_NOT_ACTIVE');
      }

      assert.equal((await app.request('/api/instance/claim', post({ instanceId: 'browser-owner' }))).status, 200);
      const activeBrowserUpload = await app.request('/api/transfers/upload', post({}, {
        Origin: 'http://localhost',
        'x-tsubasa-instance-id': 'browser-owner',
      }));
      assert.equal(activeBrowserUpload.status, 400);

      const server = await env.startServer();
      try {
        const cliRes = await fetch(`${server.url}/api/transfers/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(cliRes.status, 400);
      } finally {
        await server.close();
      }
    });

    it('limits raw OAuth JSON bytes and verifies a single-use PKCE exchange with concurrent links', async () => {
      const { app } = pairedApp();
      const account = fakeDrive.addAccount({ email: 'pkce@example.com' });
      const input = {
        filename: 'pkce@example.com.json',
        content: JSON.stringify({ installed: { client_id: account.clientId, client_secret: account.clientSecret } }),
      };
      const text = JSON.stringify(input);
      const exact = text.padEnd(MAX_OAUTH_IMPORT_BYTES);
      const upload = (body: string, headers = {}) =>
        app.request('/api/accounts/oauth/import', { ...post({}, headers), body });
      const imported = await upload(exact);
      assert.equal(imported.status, 201);
      const { accountId } = await imported.json() as { accountId: string };
      assert.equal((await upload(exact + 'é')).status, 413);
      assert.equal((await upload(text, { 'Content-Length': String(MAX_OAUTH_IMPORT_BYTES + 1) })).status, 413);
      const getLink = async () => {
        const res = await app.request('/api/accounts/auth-url/' + encodeURIComponent(accountId));
        assert.equal(res.status, 200);
        const data = await res.json() as { url: string; expiresAt: number };
        const query = new URL(data.url).searchParams;
        assert.equal(query.get('code_challenge_method'), 'S256');
        const state = query.get('state')!;
        const challenge = query.get('code_challenge')!;
        assert.match(state, /^[A-Za-z0-9_-]{43}$/);
        assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
        return { state, challenge, expiresAt: data.expiresAt };
      };
      const evicted = await getLink();
      for (let i = 0; i < 8; i++) await getLink();
      assert.equal(authPool.getPendingAccountId(evicted.state), undefined);
      const mismatch = await getLink();
      await assert.rejects(authPool.handleCallback(accountId, 'wrong', 'http://localhost:1234/api/auth/callback', mismatch.state),
        /Invalid or expired OAuth state/);
      assert.equal(authPool.getPendingAccountId(mismatch.state), undefined);
      const wrongAccount = await getLink();
      await assert.rejects(authPool.handleCallback('different-account', 'wrong', 'http://localhost/api/auth/callback', wrongAccount.state),
        /Invalid or expired OAuth state/);
      const first = await getLink();
      const second = await getLink();
      assert.notEqual(first.state, second.state);
      assert.notEqual(first.challenge, second.challenge);
      fakeDrive.issueAuthCode('pkce-code', { email: account.email, clientId: account.clientId, codeChallenge: first.challenge });
      const callback = (state: string) => app.request('/api/auth/callback?code=pkce-code&state=' + state);
      assert.equal((await callback(account.email)).status, 400);
      const clock = Date.now;
      try {
        Date.now = () => second.expiresAt;
        assert.equal((await callback(second.state)).status, 400);
      } finally {
        Date.now = clock;
      }
      const result = await authPool.handleCallback(accountId, 'pkce-code', 'http://localhost/api/auth/callback', first.state);
      assert.equal(result.accountId, account.email);
      assert.equal((await callback(first.state)).status, 400);
    });
  });

  describe('/api/instance lease and lastAuthCompleted monotonic seq', () => {
    it('enforces 409 conflicts, electron preemption, replaceInstanceId, TTL expiry, release ownership, and lastAuthCompleted seq', async () => {
      const app = env.createApp({ enableHttpLogger: false });

      const claim1 = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-a', ownerKind: 'browser' }),
      });
      assert.equal(claim1.status, 200);
      const claim1Body = (await claim1.json()) as {
        acquired: boolean;
        ownerKind: string;
        authGeneration: string;
        lastAuthCompleted: unknown;
      };
      assert.equal(claim1Body.acquired, true);
      assert.equal(claim1Body.ownerKind, 'browser');
      assert.ok(claim1Body.authGeneration.length > 0);
      assert.equal(claim1Body.lastAuthCompleted, null);

      const conflictClaim = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-b', ownerKind: 'browser' }),
      });
      assert.equal(conflictClaim.status, 409);

      const conflictHb = await app.request('/api/instance/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-b', ownerKind: 'browser' }),
      });
      assert.equal(conflictHb.status, 409);

      const replaceRes = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instanceId: 'tab-b',
          ownerKind: 'browser',
          replaceInstanceId: 'tab-a',
        }),
      });
      assert.equal(replaceRes.status, 200);

      const ev1 = recordAuthCompleted({ account: 'acc-1', poolId: 1, conflicts: 0 });
      assert.equal(ev1.seq, 1);
      assert.equal(ev1.authGeneration, claim1Body.authGeneration);

      const hbWithAuth1 = await app.request('/api/instance/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-b', ownerKind: 'browser' }),
      });
      assert.equal(hbWithAuth1.status, 200);
      const firstHeartbeat = (await hbWithAuth1.json()) as typeof claim1Body;
      assert.equal(firstHeartbeat.authGeneration, claim1Body.authGeneration);
      assert.deepEqual(firstHeartbeat.lastAuthCompleted, ev1);

      const native = await app.request('/api/lan/desktop-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'sec-tsubasa-electron': '1' },
        body: JSON.stringify({ visible: true }),
      });
      assert.equal(native.status, 200);
      const { proof } = await native.json() as { proof: string };
      const desktopHeaders = { 'Content-Type': 'application/json', 'x-tsubasa-electron-proof': proof };
      const electronClaim = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({ instanceId: 'desktop-1', ownerKind: 'electron' }),
      });
      assert.equal(electronClaim.status, 200);
      const electronClaimBody = (await electronClaim.json()) as {
        ownerKind: string;
        lastAuthCompleted: { seq: number; account: string };
      };
      assert.equal(electronClaimBody.ownerKind, 'electron');
      assert.equal(electronClaimBody.lastAuthCompleted.seq, 1);

      const blockedBrowserHb = await app.request('/api/instance/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-b', ownerKind: 'browser' }),
      });
      assert.equal(blockedBrowserHb.status, 409);
      assert.equal(((await blockedBrowserHb.json()) as { ownerKind: string }).ownerKind, 'electron');

      const wrongRelease = await app.request('/api/instance/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-b' }),
      });
      assert.equal(((await wrongRelease.json()) as { released: boolean }).released, false);

      const rightRelease = await app.request('/api/instance/release', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({ instanceId: 'desktop-1' }),
      });
      assert.equal(((await rightRelease.json()) as { released: boolean }).released, true);

      const browserAgain = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-c', ownerKind: 'browser' }),
      });
      assert.equal(browserAgain.status, 200);

      const ev2 = recordAuthCompleted({ account: 'acc-2', poolId: 2, conflicts: 3 });
      assert.equal(ev2.seq, 2);

      const electronHbPreempt = await app.request('/api/instance/heartbeat', {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({ instanceId: 'desktop-2', ownerKind: 'electron' }),
      });
      assert.equal(electronHbPreempt.status, 200);
      assert.deepEqual(
        ((await electronHbPreempt.json()) as { lastAuthCompleted: unknown }).lastAuthCompleted,
        { authGeneration: claim1Body.authGeneration, seq: 2, account: 'acc-2', poolId: 2, conflicts: 3 }
      );

      const realNow = Date.now;
      Date.now = () => realNow() + 20_000;
      try {
        const afterTtl = await app.request('/api/instance/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: 'tab-d', ownerKind: 'browser' }),
        });
        assert.equal(afterTtl.status, 200);
      } finally {
        Date.now = realNow;
      }

      env.resetServerCoreStateForTests();
      const postResetClaim = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'tab-e', ownerKind: 'browser' }),
      });
      assert.equal(postResetClaim.status, 200);
      const resetClaim = (await postResetClaim.json()) as typeof claim1Body;
      assert.equal(resetClaim.lastAuthCompleted, null);
      assert.notEqual(resetClaim.authGeneration, claim1Body.authGeneration);
      assert.equal(recordAuthCompleted({ account: 'acc-3', poolId: 1, conflicts: 0 }).seq, 1);
    });

    it('rejects uploads after TTL expiry until the old owner renews via heartbeat', async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const { getActiveInstanceLeaseSnapshot } = await import('../../src/server/routes/instance.js');
      const ownerId = 'ttl-renew-owner';
      const headers = { 'Content-Type': 'application/json' };
      const claimRes = await app.request('/api/instance/claim', {
        method: 'POST',
        headers,
        body: JSON.stringify({ instanceId: ownerId, ownerKind: 'browser' }),
      });
      assert.equal(claimRes.status, 200);

      const realNow = Date.now;
      Date.now = () => realNow() + INSTANCE_LEASE_TTL_MS + 1000;
      try {
        assert.equal(getActiveInstanceLeaseSnapshot(), null);
        const expiredUpload = await app.request('/api/files/upload', {
          method: 'POST',
          headers: {
            'x-tsubasa-instance-id': ownerId,
            'x-virtual-path': '/test.txt',
            'x-file-size': '1',
          },
          body: 'x',
        });
        assert.equal(expiredUpload.status, 409);
        assert.equal(((await expiredUpload.json()) as { code: string }).code, 'INSTANCE_NOT_ACTIVE');

        const renewedHb = await app.request('/api/instance/heartbeat', {
          method: 'POST',
          headers,
          body: JSON.stringify({ instanceId: ownerId, ownerKind: 'browser' }),
        });
        assert.equal(renewedHb.status, 200);
        const hbBody = (await renewedHb.json()) as { active: boolean; leaseTtlMs: number };
        assert.equal(hbBody.active, true);
        const snap = getActiveInstanceLeaseSnapshot();
        assert.equal(snap?.instanceId, ownerId);
        assert.ok(snap && snap.expiresAtMs > Date.now());
      } finally {
        Date.now = realNow;
      }
    });

    it('returns 499 REQUEST_ABORTED for queued claim/heartbeat aborted during handoff settlement', async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const { getActiveInstanceLeaseSnapshot } = await import('../../src/server/routes/instance.js');
      const { registerActiveDirectUpload } = await import('../../src/server/drive/index.js');

      const native = await app.request('/api/lan/desktop-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'sec-tsubasa-electron': '1' },
        body: JSON.stringify({ visible: true }),
      });
      assert.equal(native.status, 200);
      const { proof } = (await native.json()) as { proof: string };
      const desktopHeaders = { 'Content-Type': 'application/json', 'x-tsubasa-electron-proof': proof };
      const browserHeaders = { 'Content-Type': 'application/json' };

      const claimOwner = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: browserHeaders,
        body: JSON.stringify({ instanceId: 'handoff-browser', ownerKind: 'browser' }),
      });
      assert.equal(claimOwner.status, 200);

      let releaseSettlement!: () => void;
      const settled = new Promise<void>((resolve) => {
        releaseSettlement = resolve;
      });
      const upload = registerActiveDirectUpload('handoff-browser', undefined, settled);
      try {
        const queuedAbort = new AbortController();
        const preemptPromise = app.request('/api/instance/claim', {
          method: 'POST',
          headers: desktopHeaders,
          body: JSON.stringify({ instanceId: 'handoff-electron', ownerKind: 'electron' }),
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(upload.signal.aborted, true);
        const queuedPromise = app.request('/api/instance/heartbeat', {
          method: 'POST',
          headers: browserHeaders,
          signal: queuedAbort.signal,
          body: JSON.stringify({ instanceId: 'handoff-browser', ownerKind: 'browser' }),
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        queuedAbort.abort();
        releaseSettlement();
        const [preemptRes, queuedRes] = await Promise.all([preemptPromise, queuedPromise]);
        assert.equal(preemptRes.status, 200);
        assert.equal(queuedRes.status, 499);
        assert.equal(((await queuedRes.json()) as { code: string }).code, 'REQUEST_ABORTED');
        assert.equal(getActiveInstanceLeaseSnapshot()?.instanceId, 'handoff-electron');
      } finally {
        releaseSettlement();
        upload.unregister();
      }
    });

    it('does not install an abandoned lease when a preempting claim aborts during cleanup', async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const { getActiveInstanceLeaseSnapshot } = await import('../../src/server/routes/instance.js');
      const { registerActiveDirectUpload } = await import('../../src/server/drive/index.js');

      const native = await app.request('/api/lan/desktop-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'sec-tsubasa-electron': '1' },
        body: JSON.stringify({ visible: true }),
      });
      assert.equal(native.status, 200);
      const { proof } = (await native.json()) as { proof: string };
      const desktopHeaders = { 'Content-Type': 'application/json', 'x-tsubasa-electron-proof': proof };
      const browserHeaders = { 'Content-Type': 'application/json' };

      const claimOwner = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: browserHeaders,
        body: JSON.stringify({ instanceId: 'abort-preempt-old', ownerKind: 'browser' }),
      });
      assert.equal(claimOwner.status, 200);

      let releaseSettlement!: () => void;
      const settled = new Promise<void>((resolve) => {
        releaseSettlement = resolve;
      });
      const upload = registerActiveDirectUpload('abort-preempt-old', undefined, settled);
      const preemptAbort = new AbortController();
      const preemptPromise = app.request('/api/instance/claim', {
        method: 'POST',
        headers: desktopHeaders,
        signal: preemptAbort.signal,
        body: JSON.stringify({ instanceId: 'abort-preempt-electron', ownerKind: 'electron' }),
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      preemptAbort.abort();
      try {
        releaseSettlement();
        const preemptRes = await preemptPromise;
        assert.equal(preemptRes.status, 499);
        assert.equal(((await preemptRes.json()) as { code: string }).code, 'REQUEST_ABORTED');
        assert.equal(getActiveInstanceLeaseSnapshot(), null);

        const nextClaim = await app.request('/api/instance/claim', {
          method: 'POST',
          headers: browserHeaders,
          body: JSON.stringify({ instanceId: 'abort-preempt-next', ownerKind: 'browser' }),
        });
        assert.equal(nextClaim.status, 200);
        assert.equal(getActiveInstanceLeaseSnapshot()?.instanceId, 'abort-preempt-next');
      } finally {
        releaseSettlement();
        upload.unregister();
      }
    });
  });

  describe('/api/pools CRUD, slugs, reorder, and atomic delete guards', () => {
    it('validates slugs, deduplicates auto slugs, enforces reorder completeness, LAST_POOL, and POOL_NOT_EMPTY', async () => {
      const app = env.createApp({ enableHttpLogger: false });

      const lastPoolRes = await app.request('/api/pools/1', { method: 'DELETE' });
      assert.equal(lastPoolRes.status, 409);
      assert.equal(((await lastPoolRes.json()) as { code: string }).code, 'LAST_POOL');

      for (const badSlug of ['share', '123', 'Bad Slug!']) {
        const badRes = await app.request('/api/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Test', slug: badSlug }),
        });
        assert.equal(badRes.status, 400, `Expected 400 for slug '${badSlug}'`);
      }

      const p2Res = await app.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Media Vault' }),
      });
      assert.equal(p2Res.status, 201);
      const p2 = (await p2Res.json()) as { id: number; slug: string };
      assert.equal(p2.slug, 'media-vault');

      const p3Res = await app.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Media Vault' }),
      });
      assert.equal(p3Res.status, 201);
      const p3 = (await p3Res.json()) as { id: number; slug: string };
      assert.notEqual(p3.slug, p2.slug);

      const dupSlugRes = await app.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Other', slug: p2.slug }),
      });
      assert.equal(dupSlugRes.status, 409);

      const listPoolsRes = await app.request('/api/pools');
      assert.equal(listPoolsRes.status, 200);
      const listedPools = (await listPoolsRes.json()) as {
        pools: Array<{ id: number; name: string; slug: string }>;
      };
      assert.deepEqual(
        listedPools.pools.map((p) => p.id),
        [1, p2.id, p3.id]
      );

      const patchOkRes = await app.request(`/api/pools/${p2.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Media Archive', slug: 'media-archive' }),
      });
      assert.equal(patchOkRes.status, 200);
      const patched = (await patchOkRes.json()) as { id: number; name: string; slug: string };
      assert.equal(patched.name, 'Media Archive');
      assert.equal(patched.slug, 'media-archive');

      const patchConflictRes = await app.request(`/api/pools/${p2.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Conflict', slug: p3.slug }),
      });
      assert.equal(patchConflictRes.status, 409);
      assert.equal(((await patchConflictRes.json()) as { code: string }).code, 'ITEM_EXISTS');

      const incompleteReorder = await app.request('/api/pools/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: [p2.id, 1] }),
      });
      assert.equal(incompleteReorder.status, 400);

      const fullReorder = await app.request('/api/pools/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: [p3.slug, p2.id, 1] }),
      });
      assert.equal(fullReorder.status, 200);
      const reordered = (await fullReorder.json()) as { pools: Array<{ id: number; sortOrder: number }> };
      assert.deepEqual(
        reordered.pools.map((p) => p.id),
        [p3.id, p2.id, 1]
      );

      seedAccount('acc-p2', 'p2@example.com', p2.id);
      const nonEmptyRes = await app.request(`/api/pools/${p2.id}`, { method: 'DELETE' });
      assert.equal(nonEmptyRes.status, 409);
      assert.equal(((await nonEmptyRes.json()) as { code: string }).code, 'POOL_NOT_EMPTY');

      seedFolder(p3.id, '/empty-dir', null);
      const beforeRev = env.buildDebugState().serverCore.poolRevisions[p3.id] ?? 0;
      const delRes = await app.request(`/api/pools/${p3.id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const afterRev = env.buildDebugState().serverCore.poolRevisions[p3.id] ?? 0;
      assert.ok(afterRev > beforeRev);

      const remainingFolders = env.sqlite
        .prepare('SELECT COUNT(*) as cnt FROM folders WHERE pool_id = ?')
        .get(p3.id) as { cnt: number };
      assert.equal(remainingFolders.cnt, 0);
    });

    it('validates pool name UTF-8 byte cap and control chars, sets pool_uid/meta_updated_at, bumps revision, and enqueues coalesced pool_meta_sync', async () => {
      const app = env.createApp({ enableHttpLogger: false });

      const defaultPoolRes = await app.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(defaultPoolRes.status, 201);
      const defaultPool = (await defaultPoolRes.json()) as { id: number };
      const defaultRow = env.sqlite
        .prepare('SELECT pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(defaultPool.id) as { poolUid: string | null; metaUpdatedAt: number };
      assert.equal(defaultRow.poolUid, null);
      assert.equal(defaultRow.metaUpdatedAt, 0);

      const exact107Ascii = 'a'.repeat(107);
      const exact107Utf8 = `${'あ'.repeat(35)}ab`;
      const over108Ascii = 'a'.repeat(108);
      const over108Utf8 = 'あ'.repeat(36);

      for (const badName of [over108Ascii, over108Utf8, 'bad\nname', 'bad\x7fname', 42]) {
        const res = await app.request('/api/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: badName }),
        });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as { code: string }).code, 'INVALID_POOL_NAME');
      }

      const utf8OkRes = await app.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: exact107Utf8 }),
      });
      assert.equal(utf8OkRes.status, 201);
      const utf8Pool = (await utf8OkRes.json()) as { id: number; name: string };
      assert.equal(utf8Pool.name, exact107Utf8);
      const createdMeta = env.sqlite
        .prepare('SELECT pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(utf8Pool.id) as { poolUid: string | null; metaUpdatedAt: number };
      assert.ok(typeof createdMeta.poolUid === 'string' && createdMeta.poolUid.length > 0);
      assert.ok(createdMeta.metaUpdatedAt > 0);

      seedAccount('acc-meta', 'meta@example.com', utf8Pool.id);

      for (const badName of ['', '   ', over108Ascii, over108Utf8, 'bad\tname']) {
        const res = await app.request(`/api/pools/${utf8Pool.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: badName }),
        });
        assert.equal(res.status, 400);
        assert.equal(((await res.json()) as { code: string }).code, 'INVALID_POOL_NAME');
      }

      const revBefore = env.buildDebugState().serverCore.poolRevisions[utf8Pool.id] ?? 0;
      const patch1Res = await app.request(`/api/pools/${utf8Pool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: exact107Ascii }),
      });
      assert.equal(patch1Res.status, 200);
      const meta1 = env.sqlite
        .prepare('SELECT pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(utf8Pool.id) as { poolUid: string | null; metaUpdatedAt: number };
      assert.equal(meta1.poolUid, createdMeta.poolUid);
      assert.ok(meta1.metaUpdatedAt > createdMeta.metaUpdatedAt);
      const revAfter = env.buildDebugState().serverCore.poolRevisions[utf8Pool.id] ?? 0;
      assert.ok(revAfter > revBefore);

      const patch2Res = await app.request(`/api/pools/${utf8Pool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Final Name' }),
      });
      assert.equal(patch2Res.status, 200);
      const meta2 = env.sqlite
        .prepare('SELECT pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?')
        .get(utf8Pool.id) as { poolUid: string | null; metaUpdatedAt: number };
      assert.equal(meta2.poolUid, createdMeta.poolUid);
      assert.ok(meta2.metaUpdatedAt > meta1.metaUpdatedAt);

      const outboxRows = env.sqlite
        .prepare(
          "SELECT pool_id as poolId, drive_file_id as driveFileId FROM drive_outbox WHERE account_id = 'acc-meta' AND op_type = 'pool_meta_sync'"
        )
        .all() as Array<{ poolId: number; driveFileId: string | null }>;
      assert.equal(outboxRows.length, 1);
      assert.deepEqual(outboxRows[0], {
        poolId: utf8Pool.id,
        driveFileId: null,
      });
    });
  });

  describe('/api/accounts/:id/quota/refresh mid-flight deletion guard', () => {
    it('returns 404 instead of crashing if the account row is deleted while live quota refresh is in flight', async () => {
      const fakeAcc = fakeDrive.addAccount({
        accountId: 'midflight-acc',
        email: 'midflight@example.com',
        quotaLimitBytes: QUOTA_15GB,
        quotaUsedBytes: 1024,
      });
      const credsJson = JSON.stringify({
        installed: {
          client_id: fakeAcc.clientId,
          client_secret: fakeAcc.clientSecret,
          redirect_uris: ['http://localhost'],
          access_token: fakeAcc.accessToken,
          refresh_token: fakeAcc.refreshToken,
          expiry_date: Date.now() + 3600_000,
        },
      });
      const imported = await authPool.importCredentials('midflight-acc.json', credsJson, 1);
      assert.equal(imported.success, true);
      seedAccount(imported.accountId!, fakeAcc.email, 1, QUOTA_15GB, 0);

      const barrierId = fakeDrive.addBarrier({
        method: 'GET',
        pathPrefix: '/drive/v3/about',
        once: true,
      });

      const app = env.createApp({ enableHttpLogger: false });
      const refreshPromise = app.request(
        `/api/accounts/${encodeURIComponent(imported.accountId!)}/quota/refresh`,
        { method: 'POST' }
      );

      await fakeDrive.waitForBarrierHit(barrierId, 5000);
      env.sqlite.prepare('DELETE FROM accounts WHERE id = ?').run(imported.accountId!);
      fakeDrive.releaseBarrier(barrierId);

      const res = await refreshPromise;
      assert.equal(res.status, 404);
      assert.equal(((await res.json()) as { code: string }).code, 'NOT_FOUND');
    });
  });

  describe('/api/export JSON vs JSONL parity and redaction', () => {
    it('resolves pool IDs, slugs and unique names in order for both formats', async () => {
      const insert = env.sqlite.prepare(
        'INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (?, ?, ?, ?)'
      );
      insert.run(2, 'Été Archive', 'summer', 'summer');
      insert.run(3, 'Summer', 'other', 'other');
      insert.run(4, '999', 'number', 'number');
      insert.run(5, '2', 'duplicate-a', 'duplicate-a');
      insert.run(6, 'Repeat', 'duplicate-b', 'duplicate-b');
      insert.run(7, 'REPEAT', 'duplicate-c', 'duplicate-c');
      const app = env.createApp({ enableHttpLogger: false });

      for (const format of ['json', 'jsonl']) {
        const request = (selector: string) => app.request(
          `/api/export?include=pools&format=${format}&pool=${encodeURIComponent(selector)}`
        );
        for (const [selector, expectedId] of [
          [' 2 ', 2],
          ['SuMmEr', 2],
          [' été ARCHIVE ', 2],
          ['999', 4],
        ] as const) {
          const response = await request(selector);
          assert.equal(response.status, 200, selector);
          const text = await response.text();
          const [meta, ...rows] = format === 'json'
            ? [JSON.parse(text)]
            : text.trim().split('\n').map((line) => JSON.parse(line));
          assert.equal(meta.filters.poolId, expectedId);
          const pools = format === 'json' ? meta.pools : rows;
          assert.deepEqual(pools.map((pool: { id: number }) => pool.id), [expectedId]);
        }
        for (const [selector, status, code] of [
          ['repeat', 400, 'AMBIGUOUS_POOL_SELECTOR'],
          ['été', 404, 'POOL_NOT_FOUND'],
        ] as const) {
          const response = await request(selector);
          assert.equal(response.status, status);
          const body = await response.json() as { code: string };
          assert.equal(body.code, code);
        }
      }
    });

    it('maintains JSON/JSONL parity across all 8 entities, 3 presets, filters, and email redaction', async () => {
      seedAccount('acc-export', 'secret.user@example.com', 1, QUOTA_15GB, 5000);
      const folderId = seedFolder(1, '/work', null);
      seedFile({
        id: 'exp-file-1',
        virtualPath: '/work/doc.pdf',
        sizeBytes: 1000,
        accountId: 'acc-export',
        folderId,
      });
      seedFile({
        id: 'exp-file-trash',
        virtualPath: '/work/old.pdf',
        sizeBytes: 250,
        accountId: 'acc-export',
        folderId,
        isTrashed: true,
      });
      env.sqlite
        .prepare(
          `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
           VALUES ('tl-1', 'acc-export', 'upload', 1000, ?)`
        )
        .run(Date.now());
      env.sqlite
        .prepare(
          `INSERT INTO share_links (id, pool_id, batch_folder_name, account_id, drive_folder_id, web_view_link, files_count, bytes_allocated)
           VALUES ('sl-1', 1, 'share-batch-1', 'acc-export', 'drv-sl-1', 'https://drive.google.com/drive/folders/drv-sl-1', 1, 1000)`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status, last_error)
           VALUES ('ob-1', 'acc-export', 1, 'file_move', '{"from":"/work/doc.pdf"}', 'failed', 'Auth error for secret.user@example.com')`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, last_error)
           VALUES ('job-1', 'evacuate', 'failed', 1, 'acc-export', 'Failed moving secret.user@example.com')`
        )
        .run();

      const app = env.createApp({ enableHttpLogger: false });

      const expectedPresetEntities: Record<string, string[]> = {
        minimal: ['pools', 'accounts', 'folders', 'files'],
        standard: ['pools', 'accounts', 'folders', 'files'],
        full: ['pools', 'accounts', 'folders', 'files', 'transferLogs', 'shareLinks', 'outbox', 'transferJobs'],
      };

      for (const preset of ['minimal', 'standard', 'full'] as const) {
        const jsonRes = await app.request(`/api/export?preset=${preset}&trashed=include`);
        assert.equal(jsonRes.status, 200);
        const jsonText = await jsonRes.text();
        assert.equal(jsonText.includes('secret.user@example.com'), false, `Raw email leaked in ${preset} JSON`);
        const jsonDoc = JSON.parse(jsonText) as Record<string, unknown>;

        const jsonlRes = await app.request(`/api/export?format=jsonl&preset=${preset}&trashed=include`);
        assert.equal(jsonlRes.status, 200);
        const jsonlText = await jsonlRes.text();
        assert.equal(jsonlText.includes('secret.user@example.com'), false, `Raw email leaked in ${preset} JSONL`);

        const lines = jsonlText
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const metaLine = lines[0];
        assert.equal(metaLine._type, 'meta');
        assert.deepEqual(metaLine.entities, expectedPresetEntities[preset]);

        for (const entity of expectedPresetEntities[preset]) {
          const fromJson = jsonDoc[entity] as Array<Record<string, unknown>>;
          const fromJsonl = lines
            .filter((l) => l._type === entity)
            .map(({ _type: _ignored, ...rest }) => rest);
          assert.deepEqual(fromJsonl, fromJson, `JSON vs JSONL mismatch for ${preset}:${entity}`);
        }
      }

      const fullRedactedRes = await app.request('/api/export?preset=full');
      const fullRedacted = (await fullRedactedRes.json()) as {
        accounts: Array<{ accountRef: string; email?: string }>;
        outbox: Array<{ lastError: string }>;
        transferJobs: Array<{ lastError: string }>;
      };
      const expectedRef = toAccountRef('acc-export');
      assert.match(expectedRef, /^acc_[0-9a-f]{8}$/);
      assert.equal(fullRedacted.accounts[0].accountRef, expectedRef);
      assert.notEqual(fullRedacted.accounts[0].email, 'secret.user@example.com');
      assert.ok(fullRedacted.accounts[0].email?.includes('***'));
      assert.equal(fullRedacted.outbox[0].lastError.includes('secret.user@example.com'), false);
      assert.equal(fullRedacted.transferJobs[0].lastError.includes('secret.user@example.com'), false);

      const unredactedRes = await app.request('/api/export?preset=full&showEmails=true');
      assert.equal(unredactedRes.status, 200);
      const unredactedText = await unredactedRes.text();
      assert.equal(unredactedText.includes('secret.user@example.com'), true);

      const trashedOnlyRes = await app.request('/api/export?include=files&trashed=only');
      const trashedOnly = (await trashedOnlyRes.json()) as { files: Array<{ id: string }> };
      assert.deepEqual(
        trashedOnly.files.map((f) => f.id),
        ['exp-file-trash']
      );

      seedAccount('amb-1', 'alice.one@example.com', 1);
      seedAccount('amb-2', 'alice.two@example.com', 1);
      const ambigRes = await app.request('/api/export?account=alice');
      assert.equal(ambigRes.status, 400);
      const ambigText = await ambigRes.text();
      assert.equal(ambigText.includes('alice.one@example.com'), false);
      assert.equal(ambigText.includes('alice.two@example.com'), false);
      const ambigBody = JSON.parse(ambigText) as { code: string; error: string };
      assert.equal(ambigBody.code, 'AMBIGUOUS_ACCOUNT_SELECTOR');
      assert.ok(ambigBody.error.includes(toAccountRef('amb-1')));
      assert.ok(ambigBody.error.includes(toAccountRef('amb-2')));
      assert.ok(ambigBody.error.includes('***'));
    });
  });

  describe('/api/sync/audit/local, /api/sync/outbox, and /api/jobs', () => {
    it('maps import, placement, and upstream errors with stable codes and retry details', async () => {
      const { ImportDriveError, ServerShuttingDownError, AccountAuthUnavailableError } = await import('../../src/server/drive/index.js');
      const { InsufficientStorageError } = await import('../../src/server/storage/index.js');
      const { mapTransferError } = await import('../../src/server/routes/shared.js');
      const cases = [
        { error: new ImportDriveError('DRIVE_RATE_LIMITED', 'Slow down', {
          retryAfterMs: 1200, details: { jobId: 'known-job' }, hint: 'Retry later',
        }), status: 429, code: 'DRIVE_RATE_LIMITED' },
        { error: new InsufficientStorageError('No disk'), status: 507, code: 'INSUFFICIENT_STORAGE' },
        { error: new InsufficientStorageError('Daily cap', 'DAILY_TRANSFER_CAP'), status: 429, code: 'DAILY_TRANSFER_CAP' },
        { error: new InsufficientStorageError('Unavailable', 'TARGET_UNAVAILABLE'), status: 503, code: 'TARGET_UNAVAILABLE' },
        { error: new ServerShuttingDownError(), status: 503, code: 'SERVER_SHUTTING_DOWN' },
        { error: Object.assign(new Error('Permission denied'), { response: { status: 403 } }), status: 403, code: 'AUTH_ERROR' },
        { error: Object.assign(new Error('Invalid grant'), { response: { status: 401 } }), status: 401, code: 'AUTH_ERROR' },
        { error: new AccountAuthUnavailableError('target-account'), status: 401, code: 'AUTH_ERROR' },
        { error: Object.assign(new Error('Storage full'), { response: { status: 403 },
          errors: [{ reason: 'storageQuotaExceeded' }] }), status: 507, code: 'INSUFFICIENT_STORAGE' },
        { error: Object.assign(new Error('Unavailable'), { response: { status: 503 } }), status: 503, code: 'UPSTREAM_ERROR' },
      ];
      const app = env.createApp({ enableHttpLogger: false });
      for (const [i, entry] of cases.entries()) {
        app.get(`/api/test-error/${i}`, (c) => mapTransferError(c, entry.error));
        app.get(`/api/test-import-error/${i}`, (c) => mapTransferError(c, entry.error, { sourceImport: true }));
      }
      for (const [i, entry] of cases.entries()) {
        const response = await app.request(`/api/test-error/${i}`);
        assert.equal(response.status, entry.status);
        const body = await response.json();
        assert.equal(body.code, entry.code);
        if (i === 0) {
          assert.deepEqual(body.details, { jobId: 'known-job', retryAfterMs: 1200 });
          assert.equal(body.hint, 'Retry later');
        }
        const imported = await app.request(`/api/test-import-error/${i}`);
        const importedBody = await imported.json();
        if (entry.error instanceof AccountAuthUnavailableError) {
          assert.equal(imported.status, 401);
          assert.equal(body.hint, entry.error.hint);
          assert.equal(importedBody.code, entry.error.code);
          assert.equal(importedBody.hint, entry.error.hint);
        }
        if (entry.code === 'UPSTREAM_ERROR') assert.equal(imported.status, 503);
        if (entry.code === 'INSUFFICIENT_STORAGE' && !(entry.error instanceof InsufficientStorageError)) {
          assert.equal(imported.status, 429);
          assert.equal(importedBody.code, 'SOURCE_QUOTA_EXCEEDED');
        }
      }
    });

    it('rejects pause for inactive imports while preserving idempotent terminal checkpoints', async () => {
      const app = env.createApp({ enableHttpLogger: false });
      for (const status of ['failed', 'cancelled', 'paused', 'completed']) {
        env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, pool_id)
          VALUES (?, 'import_drive', ?, 1)`).run(`pause-${status}`, status);
        const response = await app.request(`/api/jobs/pause-${status}/pause`, { method: 'POST' });
        const body = await response.json();
        if (status === 'failed' || status === 'cancelled') {
          assert.equal(response.status, 409);
          assert.equal(body.code, 'JOB_NOT_ACTIVE');
        } else {
          assert.equal(response.status, 200);
          assert.equal(body.status, status);
        }
        assert.equal((env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?')
          .get(`pause-${status}`) as { status: string }).status, status);
      }
    });

    it('rejects new import, source auth and resume work after quiescence', async () => {
      const { quiesceActiveJobsForShutdown } = await import('../../src/server/app.js');
      await quiesceActiveJobsForShutdown(0);
      const app = env.createApp({ enableHttpLogger: false });
      for (const route of ['/api/transfers/import-drive', '/api/transfers/import-drive/plan',
        '/api/transfers/source-auth/start', '/api/transfers/source-auth/session/complete', '/api/jobs/any/resume']) {
        const response = await app.request(route, { method: 'POST', body: '{}' });
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, 'SERVER_SHUTTING_DOWN');
      }
    });

    it('serves summary-only jobs and bounds failed diagnostics including zero items', async () => {
      env.sqlite.prepare(`INSERT INTO transfer_jobs (id, kind, status, pool_id, metadata_json)
        VALUES ('summary-import', 'import_drive', 'failed', 1, ?)`)
        .run(JSON.stringify({ phase: 'transferring', errorCode: 'UPSTREAM_ERROR' }));
      const insert = env.sqlite.prepare(`INSERT INTO transfer_job_items
        (id, job_id, status, virtual_path, file_name) VALUES (?, 'summary-import', 'failed', ?, ?)`);
      for (let i = 0; i < 3; i++) insert.run(`failed-${i}`, `/file-${i}`, `file-${i}`);
      const app = env.createApp({ enableHttpLogger: false });
      for (const query of ['summary=1', 'summary=true', 'summaryOnly=1', 'summaryOnly=true']) {
        const response = await app.request(`/api/jobs/summary-import?${query}`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.deepEqual(Object.keys(body).sort(), ['activeShareCount', 'job']);
        assert.equal(body.job.phase, 'transferring');
        assert.equal(body.job.errorCode, 'UPSTREAM_ERROR');
      }
      for (const limit of [0, 1]) {
        const response = await app.request(`/api/jobs/summary-import?itemStatus=failed&itemsLimit=${limit}`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.items.length, limit);
        assert.equal(body.failedItems.length, limit);
        assert.equal(body.failedItemsTotal, 3);
      }
      assert.equal((await app.request('/api/jobs/missing?summary=1')).status, 404);
      assert.equal((await app.request('/api/jobs/summary-import?itemsLimit=-1')).status, 400);
    });

    it('authorizes source sessions without process prompts and validates import requests', async () => {
      const source = fakeDrive.addAccount({ accountId: 'source-auth', email: 'source-auth@example.com' });
      const sourceAuthPath = path.join(env.homeDir, 'source-route.json');
      fs.writeFileSync(sourceAuthPath, JSON.stringify({ installed: {
        client_id: source.clientId, client_secret: source.clientSecret,
      } }));
      const { closeAllSourceAuthSessions } = await import('../../src/server/drive/index.js');
      const app = env.createApp({ enableHttpLogger: false });
      const post = (body: unknown): RequestInit => ({ method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      try {
        for (const body of [{}, { sourceAuthPath, mode: 'bad' }, { sourceAuthPath, timeoutMs: -1 }]) {
          assert.equal((await app.request('/api/transfers/source-auth/start', post(body))).status, 400);
        }
        const response = await app.request('/api/transfers/source-auth/start', post({ sourceAuthPath }));
        assert.equal(response.status, 200);
        const started = await response.json();
        assert.equal(started.status, 'pending');
        assert.ok(started.sessionId);
        const url = new URL(started.authUrl);
        fakeDrive.issueAuthCode('source-session-code', { email: source.email, clientId: source.clientId,
          codeChallenge: url.searchParams.get('code_challenge')! });
        const sessionPath = `/api/transfers/source-auth/${started.sessionId}`;
        assert.equal((await (await app.request(sessionPath)).json()).status, 'pending');
        assert.equal((await app.request(`${sessionPath}/complete`, post({}))).status, 400);
        const completed = await app.request(`${sessionPath}/complete`, post({ codeOrUrl: 'source-session-code' }));
        assert.equal(completed.status, 200);
        assert.equal((await completed.json()).status, 'authorized');
        const reused = await app.request('/api/transfers/source-auth/start', post({ sourceAuthPath }));
        assert.equal((await reused.json()).reused, true);
        assert.equal((await app.request('/api/transfers/source-auth/missing')).status, 404);
        assert.equal((await app.request('/api/transfers/source-auth/missing/complete', post({ codeOrUrl: 'x' }))).status, 404);
        const args = { sourceAuthPath, folderIdOrUrl: 'root', poolId: 1 };
        assert.equal((await app.request('/api/transfers/import-drive/plan', post({ ...args, itemsLimit: -1 }))).status, 400);
        const plan = await app.request('/api/transfers/import-drive/plan', post({ ...args, itemsLimit: 0 }));
        assert.equal(plan.status, 200);
        assert.deepEqual((await plan.json()).items, []);
        const missing = await app.request('/api/transfers/source-auth/start', post({ sourceAuthPath: sourceAuthPath + '.missing' }));
        assert.equal(missing.status, 400);
        assert.equal((await missing.json()).code, 'VALIDATION_ERROR');
      } finally {
        closeAllSourceAuthSessions();
      }
    });

    it('returns durable detached imports, replays keys, and pauses and resumes discovery', async () => {
      const { getSourceTokenPath, getSourceTokenCacheKey, pauseImportDriveJob } = await import('../../src/server/drive/index.js');
      const source = fakeDrive.addAccount({ accountId: 'detached-source', email: 'detached-source@example.com' });
      const sourceAuthPath = path.join(env.homeDir, 'detached-source.json');
      fs.writeFileSync(sourceAuthPath, JSON.stringify({ installed: { client_id: source.clientId, client_secret: source.clientSecret } }));
      const tokenPath = getSourceTokenPath(source.clientId, 'drive', env.homeDir);
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
      fs.writeFileSync(tokenPath, JSON.stringify({ cacheKey: getSourceTokenCacheKey(source.clientId, 'drive'),
        clientId: source.clientId, scopeMode: 'drive', email: source.email,
        tokens: { access_token: source.accessToken, refresh_token: source.refreshToken, expiry_date: Date.now() + 3600_000 } }));
      const folder = fakeDrive.seedFolder(source.email, { name: 'empty', parents: [source.rootFolderId] });
      const barrier = fakeDrive.addBarrier({ method: 'GET', pathPrefix: '/drive/v3/files', account: source.email, once: true });
      const app = env.createApp({ enableHttpLogger: false });
      const args = { sourceAuthPath, folderIdOrUrl: folder.id, destPath: '/detached', wait: false };
      const post = (body: unknown): RequestInit => ({ method: 'POST', headers: {
        'Content-Type': 'application/json', 'Idempotency-Key': 'route-replay',
      }, body: JSON.stringify(body) });
      let jobId: string | undefined;
      try {
        const started = await app.request('/api/transfers/import-drive', post(args));
        assert.equal(started.status, 202);
        const body = await started.json();
        jobId = body.jobId;
        assert.ok(jobId);
        assert.equal(body.phase, 'scanning');
        await fakeDrive.waitForBarrierHit(barrier, 5_000);
        const replay = await app.request('/api/transfers/import-drive', post(args));
        assert.equal(replay.status, 202);
        assert.equal((await replay.json()).jobId, jobId);
        const mismatch = await app.request('/api/transfers/import-drive', post({ ...args, destPath: '/different' }));
        assert.equal(mismatch.status, 409);
        assert.equal((await mismatch.json()).code, 'IDEMPOTENCY_CONFLICT');
        const overlap = await app.request('/api/transfers/import-drive', post({ ...args, idempotencyKey: 'different-key' }));
        assert.equal(overlap.status, 409);
        assert.equal((await overlap.json()).code, 'IMPORT_ALREADY_ACTIVE');
        const paused = await app.request(`/api/jobs/${jobId}/pause`, { method: 'POST' });
        assert.equal(paused.status, 200);
        assert.equal((await paused.json()).status, 'paused');
        fakeDrive.releaseBarrier(barrier);
        const resumed = await app.request(`/api/jobs/${jobId}/resume`, post({ wait: true }));
        assert.equal(resumed.status, 200);
        assert.equal((await resumed.json()).status, 'completed');
      } finally {
        fakeDrive.releaseBarrier(barrier);
        if (jobId) await pauseImportDriveJob(jobId);
      }
    });
    it('returns the same live cold-sync job payload in filtered lists and detail', async () => {
      const { startBackgroundJob } = await import('../../src/server/drive/index.js');
      const result = Promise.resolve({ imported: 3 });
      const job = startBackgroundJob('oauth_cold_sync', 'cold-sync-account', () => result);
      const evacuationResult = Promise.resolve({ moved: 1 });
      const evacuation = startBackgroundJob('account_evacuate', 'evacuation-account', () => evacuationResult);
      await Promise.all([result, evacuationResult]);

      const app = env.createApp({ enableHttpLogger: false });
      const listRes = await app.request('/api/jobs?kind=oauth_cold_sync&status=completed');
      assert.equal(listRes.status, 200);
      const { jobs } = (await listRes.json()) as { jobs: Array<Record<string, unknown>> };
      assert.deepEqual(jobs, [{
        id: job.id,
        kind: 'oauth_cold_sync',
        status: 'completed',
        source: 'memory',
        poolId: null,
        sourcePoolId: null,
        accountId: 'cold-sync-account',
        conflictPolicy: null,
        mode: null,
        totalItems: 0,
        completedItems: 0,
        failedItems: 0,
        skippedItems: 0,
        totalBytes: 0,
        transferredBytes: 0,
        pauseReason: null,
        lastError: null,
        metadata: { result: { imported: 3 } },
        createdAt: job.startedAt,
        updatedAt: job.finishedAt,
        completedAt: job.finishedAt,
      }]);

      const detailRes = await app.request(`/api/jobs/${job.id}`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as { job: Record<string, unknown> };
      assert.deepEqual(detail.job, jobs[0]);

      for (const query of ['kind=oauth_cold_sync&status=running', 'kind=account_evacuate']) {
        const filteredRes = await app.request(`/api/jobs?${query}`);
        assert.equal(filteredRes.status, 200);
        assert.deepEqual((await filteredRes.json()) as { jobs: unknown[] }, { jobs: [] });
      }

      const evacuationDetailRes = await app.request(`/api/jobs/${evacuation.id}`);
      assert.equal(evacuationDetailRes.status, 200);
      const evacuationDetail = (await evacuationDetailRes.json()) as { job: { kind: string; accountId: string } };
      assert.equal(evacuationDetail.job.kind, 'account_evacuate');
      assert.equal(evacuationDetail.job.accountId, 'evacuation-account');
    });

    it('aligns isOverCeiling boundary, preserves driftBytes including trash, and manages outbox & jobs', async () => {
      const usableLimit = calculateUsableLimit(QUOTA_15GB);
      seedAccount('acc-ok', 'ok@example.com', 1, QUOTA_15GB, usableLimit);
      seedAccount('acc-over', 'over@example.com', 1, QUOTA_15GB, usableLimit + 1);

      seedFile({ id: 'f-act', virtualPath: '/a.bin', sizeBytes: 300, accountId: 'acc-ok', isTrashed: false });
      seedFile({ id: 'f-tr', virtualPath: '/b.bin', sizeBytes: 200, accountId: 'acc-ok', isTrashed: true });

      env.sqlite
        .prepare(
          `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status)
           VALUES ('ob-pend', 'acc-ok', 1, 'file_move', '{}', 'pending'),
                  ('ob-dead', 'acc-over', 1, 'file_delete', '{}', 'dead')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, total_items, completed_items)
           VALUES ('tj-1', 'evacuate', 'paused', 1, 'acc-ok', 5, 2)`
        )
        .run();

      const app = env.createApp({ enableHttpLogger: false });

      const auditRes = await app.request('/api/sync/audit/local?poolId=1');
      assert.equal(auditRes.status, 200);
      const audit = (await auditRes.json()) as {
        ok: boolean;
        accountQuotaChecks: Array<{
          accountId: string;
          indexedBytes: number;
          driftBytes: number;
          isOverCeiling: boolean;
        }>;
        overCeilingAccounts: Array<{ accountId: string }>;
      };
      assert.equal(audit.ok, false);

      const okAcc = audit.accountQuotaChecks.find((a) => a.accountId === 'acc-ok')!;
      const overAcc = audit.accountQuotaChecks.find((a) => a.accountId === 'acc-over')!;
      assert.equal(okAcc.isOverCeiling, false);
      assert.equal(okAcc.indexedBytes, 500, 'indexedBytes must include trashed files');
      assert.equal(okAcc.driftBytes, usableLimit - 500);
      assert.equal(overAcc.isOverCeiling, true);
      assert.deepEqual(
        audit.overCeilingAccounts.map((a) => a.accountId),
        ['acc-over']
      );

      const outboxRes = await app.request('/api/sync/outbox?status=dead');
      assert.equal(outboxRes.status, 200);
      const outboxBody = (await outboxRes.json()) as { entries: Array<{ id: string }> };
      assert.deepEqual(
        outboxBody.entries.map((e) => e.id),
        ['ob-dead']
      );

      const delNoForce = await app.request('/api/sync/outbox/ob-pend', { method: 'DELETE' });
      assert.equal(delNoForce.status, 409);

      const delForce = await app.request('/api/sync/outbox/ob-pend?force=true', { method: 'DELETE' });
      assert.equal(delForce.status, 200);
      const delForceBody = (await delForce.json()) as { deleted: boolean; warning: string | null };
      assert.equal(delForceBody.deleted, true);
      assert.ok(delForceBody.warning);

      const bulkDel = await app.request('/api/sync/outbox', { method: 'DELETE' });
      assert.equal(bulkDel.status, 200);
      assert.equal(((await bulkDel.json()) as { deletedCount: number }).deletedCount, 1);

      const jobsRes = await app.request('/api/jobs');
      assert.equal(jobsRes.status, 200);
      const jobsBody = (await jobsRes.json()) as { jobs: Array<{ id: string; kind: string }> };
      assert.ok(jobsBody.jobs.some((j) => j.id === 'tj-1' && j.kind === 'evacuate'));

      const jobDetailRes = await app.request('/api/jobs/tj-1');
      assert.equal(jobDetailRes.status, 200);
      assert.equal(((await jobDetailRes.json()) as { job: { id: string } }).job.id, 'tj-1');

      const missingJobRes = await app.request('/api/jobs/does-not-exist');
      assert.equal(missingJobRes.status, 404);
    });
  });

  describe('POST /api/accounts/pool/plan batch move-pool planner', () => {
    function writeAccountOauth(
      accountId: string,
      clientId: string,
      clientSecret: string,
      tokens?: { accessToken: string; refreshToken: string }
    ) {
      const oauthDir = path.join(env.homeDir, '.oauths');
      fs.mkdirSync(oauthDir, { recursive: true });
      fs.writeFileSync(
        path.join(oauthDir, `${accountId}.json`),
        JSON.stringify({
          installed: {
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uris: ['http://localhost:3001/api/auth/callback'],
          },
        }),
        'utf8'
      );
      if (tokens) {
        fs.writeFileSync(
          path.join(oauthDir, `${accountId}.tokens.json`),
          JSON.stringify({
            access_token: tokens.accessToken,
            refresh_token: tokens.refreshToken,
            expiry_date: Date.now() + 3_600_000,
          }),
          'utf8'
        );
      }
    }

    function registerManagedDriveAccount(accountId: string, poolId: number) {
      const handle = fakeDrive.addAccount({
        accountId,
        email: accountId,
        quotaLimitBytes: QUOTA_15GB,
      });
      const rootFolder = fakeDrive.seedFolder(handle.email, {
        name: `_Tsubasa~ Pool ${poolId}`,
        parents: ['root'],
        appProperties: { tsubasa_root: 'true', tsubasa_pool_id: String(poolId) },
        recordChange: false,
      });
      writeAccountOauth(accountId, handle.clientId, handle.clientSecret, {
        accessToken: handle.accessToken,
        refreshToken: handle.refreshToken,
      });
      authPool.scan();
      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
           VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
        )
        .run(accountId, handle.email, handle.displayName, poolId, QUOTA_15GB, rootFolder.id);
      return { handle, rootFolderId: rootFolder.id };
    }

    function seedManagedFile(opts: {
      accountId: string;
      rootFolderId: string;
      poolId: number;
      fileId: string;
      virtualPath: string;
      content: string;
    }) {
      const segments = opts.virtualPath.split('/').filter(Boolean);
      const fileName = segments.pop()!;
      let parentId = opts.rootFolderId;
      let folderPath = '';
      let parentFolderId: string | null = null;
      for (const segment of segments) {
        folderPath += `/${segment}`;
        parentFolderId = seedFolder(opts.poolId, folderPath, parentFolderId);
        parentId = fakeDrive.seedFolder(opts.accountId, {
          name: segment,
          parents: [parentId],
          appProperties: { tsubasa_managed: 'true' },
          recordChange: false,
        }).id;
      }
      const remote = fakeDrive.seedFile(opts.accountId, {
        name: fileName,
        content: opts.content,
        parents: [parentId],
        appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: opts.fileId },
        recordChange: false,
      });
      seedFile({
        id: opts.fileId,
        poolId: opts.poolId,
        virtualPath: opts.virtualPath,
        sizeBytes: Buffer.byteLength(opts.content),
        accountId: opts.accountId,
        driveFileId: remote.id,
        folderId: parentFolderId,
      });
    }

    it('validates payloads, handles unknown/unhydrated accounts, and detects cross-source-pool file and folder collisions', async () => {
      const oauthDir = path.join(env.homeDir, '.oauths');
      fs.rmSync(oauthDir, { recursive: true, force: true });
      fs.mkdirSync(oauthDir, { recursive: true });

      try {
        env.sqlite
          .prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Pool 2', 'pool-2', '_Tsubasa~ Pool 2'), (3, 'Pool 3', 'pool-3', '_Tsubasa~ Pool 3')")
          .run();
        seedSharePool();

      const app = env.createApp({ enableHttpLogger: false });

      const postPlan = (body: Record<string, unknown>) =>
        app.request('/api/accounts/pool/plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

      assert.equal((await postPlan({ accountIds: [], poolId: 3, withFiles: true })).status, 400);
      assert.equal((await postPlan({ accountIds: ['a', 'a'], poolId: 3, withFiles: true })).status, 400);
      assert.equal((await postPlan({ accountIds: ['a'], poolId: 3, withFiles: false })).status, 400);
      assert.equal((await postPlan({ accountIds: ['a'], poolId: 0, withFiles: true })).status, 400);
      assert.equal((await postPlan({ accountIds: ['missing@example.com'], poolId: 999, withFiles: true })).status, 404);
      assert.equal((await postPlan({ accountIds: ['missing@example.com'], poolId: 3, withFiles: true })).status, 404);

      const unhydratedId = 'unhydrated@example.com';
      writeAccountOauth(unhydratedId, 'cid-unhyd', 'sec-unhyd');
      authPool.scan();
      authPool.setPreferredPool(unhydratedId, 2);

      const unhydratedRes = await postPlan({ accountIds: [unhydratedId], poolId: 3, withFiles: true });
      assert.equal(unhydratedRes.status, 200);
      const unhydratedBody = (await unhydratedRes.json()) as {
        canMove: boolean;
        blockedReason: string | null;
        accounts: Array<{ accountId: string; fromPoolId: number | null; canMove: boolean; blockedReason: string | null }>;
      };
      assert.equal(unhydratedBody.canMove, false);
      assert.equal(unhydratedBody.accounts[0]?.fromPoolId, 2);
      assert.match(unhydratedBody.accounts[0]?.blockedReason ?? '', /Authorize and sync/i);

      const accA = registerManagedDriveAccount('batch-a@example.com', 1);
      const accB = registerManagedDriveAccount('batch-b@example.com', 2);
      seedManagedFile({ accountId: accA.handle.email, rootFolderId: accA.rootFolderId, poolId: 1, fileId: 'ba-1', virtualPath: '/shared/a.txt', content: 'aaa' });
      seedManagedFile({ accountId: accB.handle.email, rootFolderId: accB.rootFolderId, poolId: 2, fileId: 'bb-1', virtualPath: '/shared/b.txt', content: 'bbbb' });

      const cleanRes = await postPlan({ accountIds: [accA.handle.email, accB.handle.email], poolId: 3, withFiles: true });
      assert.equal(cleanRes.status, 200);
      const cleanBody = (await cleanRes.json()) as {
        canMove: boolean;
        fileCount: number;
        totalBytes: number;
        accounts: Array<{ accountId: string; fromPoolId: number | null; canMove: boolean }>;
      };
      assert.equal(cleanBody.canMove, true);
      assert.equal(cleanBody.fileCount, 2);
      assert.equal(cleanBody.totalBytes, 7);
      assert.deepEqual(
        cleanBody.accounts.map((a) => ({ accountId: a.accountId, fromPoolId: a.fromPoolId, canMove: a.canMove })),
        [
          { accountId: accA.handle.email, fromPoolId: 1, canMove: true },
          { accountId: accB.handle.email, fromPoolId: 2, canMove: true },
        ]
      );

      seedManagedFile({ accountId: accA.handle.email, rootFolderId: accA.rootFolderId, poolId: 1, fileId: 'ba-dup', virtualPath: '/docs/dup.txt', content: 'x' });
      seedManagedFile({ accountId: accB.handle.email, rootFolderId: accB.rootFolderId, poolId: 2, fileId: 'bb-dup', virtualPath: '/docs/dup.txt', content: 'y' });
      const fileDupRes = await postPlan({ accountIds: [accA.handle.email, accB.handle.email], poolId: 3, withFiles: true });
      assert.equal(fileDupRes.status, 200);
      const fileDupBody = (await fileDupRes.json()) as {
        canMove: boolean;
        blockedReason: string | null;
        accounts: Array<{ canMove: boolean; blockedReason: string | null }>;
      };
      assert.equal(fileDupBody.canMove, false);
      assert.equal(fileDupBody.accounts[0]?.canMove, true);
      assert.equal(fileDupBody.accounts[1]?.canMove, false);
      assert.match(fileDupBody.accounts[1]?.blockedReason ?? '', /\/docs\/dup\.txt/);

      const accC = registerManagedDriveAccount('batch-c@example.com', 1);
      const accD = registerManagedDriveAccount('batch-d@example.com', 2);
      seedManagedFile({ accountId: accC.handle.email, rootFolderId: accC.rootFolderId, poolId: 1, fileId: 'bc-file', virtualPath: '/collide', content: 'file' });
      seedManagedFile({ accountId: accD.handle.email, rootFolderId: accD.rootFolderId, poolId: 2, fileId: 'bd-child', virtualPath: '/collide/child.txt', content: 'child' });

      const fileBlocksFolder = (await (await postPlan({ accountIds: [accC.handle.email, accD.handle.email], poolId: 3, withFiles: true })).json()) as {
        canMove: boolean;
        accounts: Array<{ canMove: boolean; blockedReason: string | null }>;
      };
      assert.equal(fileBlocksFolder.canMove, false);
      assert.equal(fileBlocksFolder.accounts[0]?.canMove, true);
      assert.equal(fileBlocksFolder.accounts[1]?.canMove, false);
      assert.match(fileBlocksFolder.accounts[1]?.blockedReason ?? '', /\/collide/);

      const folderBlocksFile = (await (await postPlan({ accountIds: [accD.handle.email, accC.handle.email], poolId: 3, withFiles: true })).json()) as {
        canMove: boolean;
        accounts: Array<{ canMove: boolean; blockedReason: string | null }>;
      };
      assert.equal(folderBlocksFile.canMove, false);
      assert.equal(folderBlocksFile.accounts[0]?.canMove, true);
      assert.equal(folderBlocksFile.accounts[1]?.canMove, false);
      assert.match(folderBlocksFile.accounts[1]?.blockedReason ?? '', /\/collide/);

        const shareBody = (await (await postPlan({ accountIds: [accC.handle.email], poolId: SHARE_POOL_ID, withFiles: true })).json()) as {
          canMove: boolean;
          blockedReason: string | null;
        };
        assert.equal(shareBody.canMove, false);
        assert.match(shareBody.blockedReason ?? '', /Share Pool/i);
      } finally {
        fs.rmSync(oauthDir, { recursive: true, force: true });
        authPool.scan();
      }
    });

    it('strips internal folder path arrays from job metadata and projects verifiedHashSource', async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const rawMeta = JSON.stringify({
        conflictMode: 'reject',
        phase: 'transferring',
        errorCode: null,
        sourceFolderPaths: ['/src/a', '/src/b'],
        destFolderPaths: ['/dst/a', '/dst/b', '/dst/c'],
      });
      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, conflict_policy, total_items, completed_items, metadata_json)
           VALUES ('meta-strip-1', 'cross_pool_move', 'running', 1, 1, 'reject', 3, 3, ?)`
        )
        .run(rawMeta);
      const insertItem = env.sqlite.prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, virtual_path, file_name, expected_hash, verified_hash, verified_hash_source)
         VALUES (?, 'meta-strip-1', 'completed', ?, ?, ?, ?, ?)`
      );
      insertItem.run('vi-drive', '/a.txt', 'a.txt', 'aaa', 'aaa', 'drive_md5');
      insertItem.run('vi-missing', '/b.txt', 'b.txt', 'bbb', null, 'not_observed');
      insertItem.run('vi-legacy', '/c.txt', 'c.txt', 'ccc', 'ccc', null);

      const summaryRes = await app.request('/api/jobs/meta-strip-1?summary=1');
      assert.equal(summaryRes.status, 200);
      const summaryBody = (await summaryRes.json()) as { job: { metadata: Record<string, unknown> } };
      assert.equal('destFolderPaths' in summaryBody.job.metadata, false);
      assert.equal('sourceFolderPaths' in summaryBody.job.metadata, false);
      assert.equal(summaryBody.job.metadata.conflictMode, 'reject');
      assert.equal(summaryBody.job.metadata.phase, 'transferring');

      const zeroLimitRes = await app.request('/api/jobs/meta-strip-1?itemsLimit=0');
      assert.equal(zeroLimitRes.status, 200);
      const zeroLimitBody = (await zeroLimitRes.json()) as {
        job: { metadata: Record<string, unknown> };
        items: unknown[];
      };
      assert.equal('destFolderPaths' in zeroLimitBody.job.metadata, false);
      assert.equal('sourceFolderPaths' in zeroLimitBody.job.metadata, false);
      assert.equal(zeroLimitBody.items.length, 0);

      const stored = env.sqlite
        .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ?')
        .get('meta-strip-1') as { metadataJson: string };
      assert.deepEqual(JSON.parse(stored.metadataJson).destFolderPaths, ['/dst/a', '/dst/b', '/dst/c']);

      const fullRes = await app.request('/api/jobs/meta-strip-1?itemsLimit=10');
      assert.equal(fullRes.status, 200);
      const fullBody = (await fullRes.json()) as {
        items: Array<{ id: string; verifiedHash: string | null; verifiedHashSource: string | null }>;
      };
      const byId = new Map(fullBody.items.map((it) => [it.id, it]));
      assert.deepEqual(
        { h: byId.get('vi-drive')?.verifiedHash, s: byId.get('vi-drive')?.verifiedHashSource },
        { h: 'aaa', s: 'drive_md5' }
      );
      assert.deepEqual(
        { h: byId.get('vi-missing')?.verifiedHash, s: byId.get('vi-missing')?.verifiedHashSource },
        { h: null, s: 'not_observed' }
      );
      assert.deepEqual(
        { h: byId.get('vi-legacy')?.verifiedHash, s: byId.get('vi-legacy')?.verifiedHashSource },
        { h: 'ccc', s: null }
      );
    });

    it('invalidates weak ETags mid-job as items commit during cross-pool copy, move, and evacuation', async () => {
      const oauthDir = path.join(env.homeDir, '.oauths');
      fs.rmSync(oauthDir, { recursive: true, force: true });
      fs.mkdirSync(oauthDir, { recursive: true });
      const app = env.createApp({ enableHttpLogger: false });

      try {
        env.sqlite
          .prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Pool 2', 'pool-2', '_Tsubasa~ Pool 2')")
          .run();
        const src = registerManagedDriveAccount('etag-src@example.com', 1);
        const peer = registerManagedDriveAccount('etag-peer@example.com', 1);
        const dst = registerManagedDriveAccount('etag-dst@example.com', 2);

        seedManagedFile({
          accountId: src.handle.email,
          rootFolderId: src.rootFolderId,
          poolId: 1,
          fileId: 'etag-copy-1',
          virtualPath: '/batch/a.txt',
          content: 'alpha',
        });
        seedManagedFile({
          accountId: src.handle.email,
          rootFolderId: src.rootFolderId,
          poolId: 1,
          fileId: 'etag-copy-2',
          virtualPath: '/batch/b.txt',
          content: 'beta',
        });
        const secondDriveId = (
          env.sqlite.prepare('SELECT drive_file_id as id FROM files WHERE id = ?').get('etag-copy-2') as {
            id: string;
          }
        ).id;

        const copyTags = new Map<string, string>();
        for (const ep of ['/api/files?poolId=2', '/api/folders?poolId=2', '/api/trash?poolId=2']) {
          const r = await app.request(ep);
          assert.equal(r.status, 200);
          const tag = r.headers.get('etag');
          assert.ok(tag);
          copyTags.set(ep, tag);
        }

        const waitForCommittedItem = async (jobId: string, timeoutMs = 5000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const row = env.sqlite
              .prepare('SELECT status, completed_items as completedItems FROM transfer_jobs WHERE id = ?')
              .get(jobId) as { status: string; completedItems: number } | undefined;
            if (row && row.completedItems >= 1) {
              assert.equal(row.status, 'running', `Expected job ${jobId} to still be running when asserting mid-job ETag`);
              return;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
          }
          assert.fail(`Timed out waiting for first committed item in job ${jobId}`);
        };
        const waitForJobCompleted = async (jobId: string, timeoutMs = 5000) => {
          const deadline = Date.now() + timeoutMs;
          let lastStatus: string | undefined;
          while (Date.now() < deadline) {
            const st = ((await (await app.request(`/api/jobs/${jobId}?summary=1`)).json()) as {
              job: { status: string };
            }).job.status;
            lastStatus = st;
            if (st !== 'running') {
              assert.equal(st, 'completed', `Expected job ${jobId} to complete, got ${st}`);
              return;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
          assert.fail(`Timed out waiting for job ${jobId} to complete (lastStatus=${lastStatus ?? 'unknown'})`);
        };

        const copyBarrier = fakeDrive.addBarrier({
          method: 'POST',
          pathRegex: `/files/${secondDriveId}/copy(?:\\?|$)`,
          once: true,
        });
        let copyJobId: string | null = null;
        try {
          const startCopy = await app.request('/api/transfers/cross-pool-copy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: 1,
              destPoolId: 2,
              items: [{ kind: 'folder', path: '/batch' }],
              destDir: '/',
              wait: false,
            }),
          });
          assert.equal(startCopy.status, 202);
          copyJobId = ((await startCopy.json()) as { jobId: string }).jobId;
          await fakeDrive.waitForBarrierHit(copyBarrier, 5000);
          await waitForCommittedItem(copyJobId);

          for (const [ep, oldTag] of copyTags.entries()) {
            const fresh = await app.request(ep, { headers: { 'If-None-Match': oldTag } });
            assert.equal(fresh.status, 200, `Expected 200 mid-copy on ${ep}`);
            const newTag = fresh.headers.get('etag');
            assert.ok(newTag, `Expected non-null replacement ETag mid-copy on ${ep}`);
            assert.notEqual(newTag, oldTag, `Expected new ETag mid-copy on ${ep}`);
          }
        } finally {
          fakeDrive.releaseBarrier(copyBarrier);
        }
        assert.ok(copyJobId);
        await waitForJobCompleted(copyJobId);

        seedManagedFile({
          accountId: src.handle.email,
          rootFolderId: src.rootFolderId,
          poolId: 1,
          fileId: 'etag-evac-1',
          virtualPath: '/evac/one.txt',
          content: 'one',
        });
        seedManagedFile({
          accountId: src.handle.email,
          rootFolderId: src.rootFolderId,
          poolId: 1,
          fileId: 'etag-evac-2',
          virtualPath: '/evac/two.txt',
          content: 'two',
        });
        const evacSecondDriveId = (
          env.sqlite.prepare('SELECT drive_file_id as id FROM files WHERE id = ?').get('etag-evac-2') as {
            id: string;
          }
        ).id;
        const pool1BeforeEvac = (await app.request('/api/files?poolId=1')).headers.get('etag');
        assert.ok(pool1BeforeEvac);
        assert.ok(peer.handle.email && dst.handle.email);

        const evacBarrier = fakeDrive.addBarrier({
          method: 'POST',
          pathRegex: `/files/${evacSecondDriveId}/copy(?:\\?|$)`,
          once: true,
        });
        let evacJobId: string | null = null;
        try {
          const startEvac = await app.request(`/api/accounts/${encodeURIComponent(src.handle.email)}/evacuate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetAccountId: peer.handle.email, wait: false }),
          });
          assert.equal(startEvac.status, 202);
          evacJobId = ((await startEvac.json()) as { jobId: string }).jobId;
          await fakeDrive.waitForBarrierHit(evacBarrier, 5000);
          await waitForCommittedItem(evacJobId);

          const midEvac = await app.request('/api/files?poolId=1', {
            headers: { 'If-None-Match': pool1BeforeEvac },
          });
          assert.equal(midEvac.status, 200);
          const midEvacTag = midEvac.headers.get('etag');
          assert.ok(midEvacTag);
          assert.notEqual(midEvacTag, pool1BeforeEvac);
        } finally {
          fakeDrive.releaseBarrier(evacBarrier);
        }
        assert.ok(evacJobId);
        await waitForJobCompleted(evacJobId);

        const pool1BeforeMove = (await app.request('/api/files?poolId=1')).headers.get('etag');
        const pool2BeforeMove = (await app.request('/api/files?poolId=2')).headers.get('etag');
        assert.ok(pool1BeforeMove && pool2BeforeMove);
        const moveSecondDriveId = (
          env.sqlite.prepare("SELECT drive_file_id as id FROM files WHERE pool_id = 1 AND virtual_path = '/batch/b.txt'").get() as {
            id: string;
          }
        ).id;
        const moveBarrier = fakeDrive.addBarrier({
          method: 'POST',
          pathRegex: `/files/${moveSecondDriveId}/copy(?:\\?|$)`,
          once: true,
        });
        let moveJobId: string | null = null;
        try {
          const startMove = await app.request('/api/transfers/cross-pool-move', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourcePoolId: 1,
              destPoolId: 2,
              items: [{ kind: 'folder', path: '/batch' }],
              destDir: '/moved',
              wait: false,
            }),
          });
          assert.equal(startMove.status, 202);
          moveJobId = ((await startMove.json()) as { jobId: string }).jobId;
          await fakeDrive.waitForBarrierHit(moveBarrier, 5000);
          await waitForCommittedItem(moveJobId);

          const midMove1 = await app.request('/api/files?poolId=1', {
            headers: { 'If-None-Match': pool1BeforeMove },
          });
          const midMove2 = await app.request('/api/files?poolId=2', {
            headers: { 'If-None-Match': pool2BeforeMove },
          });
          assert.equal(midMove1.status, 200);
          const midMove1Tag = midMove1.headers.get('etag');
          assert.ok(midMove1Tag);
          assert.notEqual(midMove1Tag, pool1BeforeMove);
          assert.equal(midMove2.status, 200);
          const midMove2Tag = midMove2.headers.get('etag');
          assert.ok(midMove2Tag);
          assert.notEqual(midMove2Tag, pool2BeforeMove);
        } finally {
          fakeDrive.releaseBarrier(moveBarrier);
        }
        assert.ok(moveJobId);
        await waitForJobCompleted(moveJobId);
      } finally {
        fakeDrive.releaseAllBarriers();
        fs.rmSync(oauthDir, { recursive: true, force: true });
        authPool.scan();
      }
    });

    it('forwards phase, errorCode, and activeShareCount from DELETE /api/accounts/:id on deferred removal', async () => {
      const oauthDir = path.join(env.homeDir, '.oauths');
      fs.rmSync(oauthDir, { recursive: true, force: true });
      fs.mkdirSync(oauthDir, { recursive: true });
      const app = env.createApp({ enableHttpLogger: false });

      try {
        const src = registerManagedDriveAccount('del-src@example.com', 1);
        registerManagedDriveAccount('del-dst@example.com', 1);
        seedManagedFile({
          accountId: src.handle.email,
          rootFolderId: src.rootFolderId,
          poolId: 1,
          fileId: 'del-file-1',
          virtualPath: '/leave/one.txt',
          content: 'move me',
        });

        const faultId = fakeDrive.addFault({
          method: 'DELETE',
          pathRegex: '/permissions/',
          status: 403,
          message: 'share revoke failed',
        });
        try {
          const delRes = await app.request(
            `/api/accounts/${encodeURIComponent(src.handle.email)}?wait=true`,
            { method: 'DELETE' }
          );
          assert.equal(delRes.status, 200);
          const body = (await delRes.json()) as {
            status: string;
            removed: boolean;
            phase: string | null;
            errorCode: string | null;
            activeShareCount: number;
            lastError: string | null;
          };
          assert.equal(body.status, 'completed');
          assert.equal(body.removed, false);
          assert.equal(body.phase, null);
          assert.equal(body.errorCode, 'SHARES_NOT_REVOKED');
          assert.ok(body.activeShareCount > 0);
          assert.match(body.lastError ?? '', /Account removal deferred until shares are revoked\./);
        } finally {
          fakeDrive.removeFault(faultId);
        }

        const directDelRes = await app.request(
          `/api/accounts/${encodeURIComponent(src.handle.email)}?wait=true`,
          { method: 'DELETE' }
        );
        assert.equal(directDelRes.status, 409);
        const directDelBody = (await directDelRes.json()) as {
          code: string;
          activeShareCount: number;
        };
        assert.equal(directDelBody.code, 'SHARES_NOT_REVOKED');
        assert.ok(directDelBody.activeShareCount > 0);

        const evacPostRes = await app.request(
          `/api/accounts/${encodeURIComponent(src.handle.email)}/evacuate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ removeAfterEvacuate: true, wait: true }),
          }
        );
        assert.equal(evacPostRes.status, 409);
        const evacPostBody = (await evacPostRes.json()) as {
          code: string;
          activeShareCount: number;
        };
        assert.equal(evacPostBody.code, 'SHARES_NOT_REVOKED');
        assert.ok(evacPostBody.activeShareCount > 0);
      } finally {
        fs.rmSync(oauthDir, { recursive: true, force: true });
        authPool.scan();
      }
    });

    it('validates POST /api/share/folder-viewers content type, schema, and returns typed domain errors on loopback', async () => {
      const app = env.createApp();
      const nonJson = await app.request('/api/share/folder-viewers', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      });
      assert.equal(nonJson.status, 400);
      assert.equal((await nonJson.json()).code, 'VALIDATION_ERROR');

      const badBody = await app.request('/api/share/folder-viewers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceAccountEmail: 'not-a-service-account@gmail.com',
          dryRun: true,
          targets: [{ poolId: 1, path: '/Missing' }],
        }),
      });
      assert.equal(badBody.status, 400);
      assert.equal((await badBody.json()).code, 'VALIDATION_ERROR');

      const badNdjsonBody = await app.request('/api/share/folder-viewers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({
          serviceAccountEmail: 'not-a-service-account@gmail.com',
          dryRun: true,
          targets: [{ poolId: 1, path: '/Missing' }],
        }),
      });
      assert.equal(badNdjsonBody.status, 400);
      assert.match(badNdjsonBody.headers.get('content-type') ?? '', /application\/json/);
      assert.equal((await badNdjsonBody.json()).code, 'VALIDATION_ERROR');

      const missingPath = await app.request('/api/share/folder-viewers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceAccountEmail: 'bot@example-proj.iam.gserviceaccount.com',
          dryRun: true,
          targets: [{ poolId: 1, path: '/Missing' }],
        }),
      });
      assert.equal(missingPath.status, 404);
      assert.equal((await missingPath.json()).code, 'PATH_NOT_FOUND');
    });

    it('fixes roles by route, validates Editor keys before streaming and bypasses caching and compression', async () => {
      const app = env.createApp({ enableHttpLogger: false, enableCompress: true });
      const oauthDir = path.join(env.homeDir, '.oauths');
      const recipient = 'editor@example-proj.iam.gserviceaccount.com';
      const editorPath = '/api/share/folder-editors';
      const viewerPath = '/api/share/folder-viewers';
      const input = { serviceAccountEmail: recipient, dryRun: true, targets: [{ poolId: 1, path: '/' }] };
      const postGrant = (url: string, overrides: Record<string, unknown>, accept = 'application/json') =>
        app.request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: accept, 'Accept-Encoding': 'gzip' },
          body: JSON.stringify({ ...input, ...overrides }),
        });
      try {
        const { rootFolderId } = registerManagedDriveAccount('editor-owner@example.com', 1);
        for (const url of [viewerPath, editorPath]) {
          const invalid = await postGrant(url, { role: 'writer' });
          assert.equal(invalid.status, 400);
          assert.equal((await invalid.json()).code, 'VALIDATION_ERROR');
        }
        const missing = await postGrant(editorPath, { dryRun: false }, 'application/x-ndjson');
        assert.equal(missing.status, 400);
        assert.equal((await missing.json()).code, 'VALIDATION_ERROR');
        const preview = await postGrant(editorPath, {});
        assert.equal(preview.status, 200);
        assert.equal(preview.headers.get('cache-control'), 'no-store');
        const { planKey, permissions } = await preview.json();
        assert.deepEqual(permissions, [{ folderId: rootFolderId, status: 'would_grant' }]);
        const reader = await postGrant(viewerPath, {});
        assert.equal(reader.status, 200);
        const stale = await postGrant(editorPath, { dryRun: false, expectedPlanKey: (await reader.json()).planKey });
        assert.equal(stale.status, 409);
        const changed = await stale.json();
        assert.equal(changed.code, 'PLAN_CHANGED');
        assert.match(changed.hint, /--dry-run/);
        assert.equal(fakeDrive.getRequests({ method: 'POST' }).length, 0);
        const live = await postGrant(editorPath, { dryRun: false, expectedPlanKey: planKey }, 'application/x-ndjson');
        assert.equal(live.status, 200);
        assert.match(live.headers.get('content-type') ?? '', /application\/x-ndjson/);
        assert.equal(live.headers.get('cache-control'), 'no-store, no-transform');
        assert.equal(live.headers.get('content-encoding'), null);
        const events: ViewerStreamEvent[] = (await live.text()).trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(events.map(e => e.type === 'progress' ? e.phase : e.type),
          ['verifying', 'verifying', 'granting', 'granting', 'result']);
        const terminal = events.at(-1);
        assert.ok(terminal?.type === 'result');
        assert.equal(terminal.result.planKey, planKey);
        assert.deepEqual(terminal.result.permissions, [{ folderId: rootFolderId, status: 'granted' }]);
        assert.equal(fakeDrive.getFile(rootFolderId)?.permissions[0].role, 'writer');
      } finally {
        fs.rmSync(oauthDir, { recursive: true, force: true });
        authPool.scan();
      }
    });

    it('streams NDJSON progress, heartbeats, terminal frames, compression bypass, and loopback guard on POST /api/share/folder-viewers', async () => {
      const { createShareRouter } = await import('../../src/server/routes/share.js');
      const oauthDir = path.join(env.homeDir, '.oauths');
      fs.rmSync(oauthDir, { recursive: true, force: true });
      fs.mkdirSync(oauthDir, { recursive: true });

      const recipient = 'stream-bot@example-proj.iam.gserviceaccount.com';
      const otherRecipient = 'stream-other@example-proj.iam.gserviceaccount.com';

      function createStreamReader(body: ReadableStream<Uint8Array>) {
        const reader = body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const queue: ViewerStreamEvent[] = [];
        let ended = false;
        const nextEvent = async (): Promise<ViewerStreamEvent | null> => {
          while (queue.length === 0) {
            if (ended) return null;
            const { value, done } = await reader.read();
            if (done) {
              ended = true;
              buffer += decoder.decode();
              assert.equal(buffer, '', `Incomplete trailing NDJSON chunk: ${buffer}`);
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            let newlineIdx: number;
            while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, newlineIdx);
              buffer = buffer.slice(newlineIdx + 1);
              queue.push(JSON.parse(line) as ViewerStreamEvent);
            }
          }
          return queue.shift() ?? null;
        };
        const drainAll = async (): Promise<ViewerStreamEvent[]> => {
          const items: ViewerStreamEvent[] = [];
          for (;;) {
            const next = await nextEvent();
            if (!next) break;
            items.push(next);
          }
          return items;
        };
        return { nextEvent, drainAll, cancel: () => reader.cancel() };
      }

      try {
        const acc = registerManagedDriveAccount('stream-acc@example.com', 1);
        const dirA = fakeDrive.seedFolder(acc.handle.email, {
          name: 'StreamA',
          parents: [acc.rootFolderId],
          capabilities: { canShare: true },
        }).id;
        const dirB = fakeDrive.seedFolder(acc.handle.email, {
          name: 'StreamB',
          parents: [acc.rootFolderId],
          capabilities: { canShare: true },
        }).id;
        seedFolder(1, '/StreamA');
        seedFolder(1, '/StreamB');
        env.sqlite
          .prepare(
            `INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
             VALUES (?, ?, ?, ?), (?, ?, ?, ?)`
          )
          .run(acc.handle.email, acc.rootFolderId, dirA, '/StreamA', acc.handle.email, acc.rootFolderId, dirB, '/StreamB');

        const lan = new LanAccess(async () => ({ port: 8000, close: () => {} }));
        await lan.configure(true, async () => {});
        const app = env.createApp({ enableHttpLogger: false, enableCompress: true, lan });

        const remoteRes = await app.request('http://192.0.2.1:8000/api/share/folder-viewers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
          body: JSON.stringify({
            serviceAccountEmail: recipient,
            dryRun: true,
            targets: [{ poolId: 1, path: '/StreamA' }],
          }),
        }, {
          incoming: { socket: { remoteAddress: '192.0.2.5', localAddress: '192.0.2.1', localPort: 8000 } },
        });
        assert.equal(remoteRes.status, 403);
        assert.equal((await remoteRes.json()).code, 'LOOPBACK_ONLY');
        lan.stop();

        const jsonRes = await app.request('/api/share/folder-viewers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            serviceAccountEmail: recipient,
            dryRun: true,
            targets: [{ poolId: 1, path: '/StreamA' }, { poolId: 1, path: '/StreamB' }],
          }),
        });
        assert.equal(jsonRes.status, 200);
        assert.equal(jsonRes.headers.get('cache-control'), 'no-store');
        assert.match(jsonRes.headers.get('content-type') ?? '', /application\/json/);
        const jsonBody = await jsonRes.json() as { dryRun: boolean; planKey: string; permissions: unknown[] };
        assert.equal(jsonBody.dryRun, true);
        assert.equal(jsonBody.permissions.length, 2);

        const qZeroRes = await app.request('/api/share/folder-viewers', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, application/x-ndjson;q=0',
          },
          body: JSON.stringify({
            serviceAccountEmail: recipient,
            dryRun: true,
            targets: [{ poolId: 1, path: '/StreamA' }],
          }),
        });
        assert.equal(qZeroRes.status, 200);
        assert.equal(qZeroRes.headers.get('cache-control'), 'no-store');
        assert.match(qZeroRes.headers.get('content-type') ?? '', /application\/json/);
        const qZeroBody = await qZeroRes.json() as { dryRun: boolean; permissions: unknown[] };
        assert.equal(qZeroBody.dryRun, true);
        assert.equal(qZeroBody.permissions.length, 1);

        const qZeroErrRes = await app.request('/api/share/folder-viewers', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, application/x-ndjson;q=0',
          },
          body: JSON.stringify({
            serviceAccountEmail: recipient,
            dryRun: true,
            targets: [{ poolId: 1, path: '/MissingQZero' }],
          }),
        });
        assert.equal(qZeroErrRes.status, 404);
        assert.match(qZeroErrRes.headers.get('content-type') ?? '', /application\/json/);
        assert.equal((await qZeroErrRes.json()).code, 'PATH_NOT_FOUND');

        const server = await env.startServer({ enableCompress: true });
        try {
          const verifyBarrier = fakeDrive.addBarrier({
            method: 'GET',
            pathPrefix: `/drive/v3/files/${dirB}`,
            once: true,
          });
          const grantBarrier = fakeDrive.addBarrier({
            method: 'POST',
            pathPrefix: `/drive/v3/files/${dirB}/permissions`,
            once: true,
          });
          try {
            const payload = JSON.stringify({
              serviceAccountEmail: recipient,
              dryRun: false,
              expectedPlanKey: jsonBody.planKey,
              targets: [{ poolId: 1, path: '/StreamA' }, { poolId: 1, path: '/StreamB' }],
            });
            const req = http.request(`${server.url}/api/share/folder-viewers`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/x-ndjson',
                'Accept-Encoding': 'gzip',
              },
            });
            const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
              req.once('response', resolve);
              req.on('error', reject);
              req.end(payload);
            });
            try {
              assert.equal(response.statusCode, 200);
              assert.equal(response.headers['content-type'], 'application/x-ndjson; charset=utf-8');
              assert.equal(response.headers['cache-control'], 'no-store, no-transform');
              assert.equal(response.headers['x-accel-buffering'], 'no');
              assert.equal(response.headers['content-encoding'], undefined);

              let pending = '';
              const bufferedEvents: ViewerStreamEvent[] = [];
              const waiters: Array<() => void> = [];
              let streamDone = false;
              let streamError: Error | null = null;
              response.setEncoding('utf8');
              response.on('data', (chunk: string) => {
                pending += chunk;
                let idx: number;
                while ((idx = pending.indexOf('\n')) >= 0) {
                  bufferedEvents.push(JSON.parse(pending.slice(0, idx)) as ViewerStreamEvent);
                  pending = pending.slice(idx + 1);
                }
                while (waiters.length > 0 && bufferedEvents.length > 0) {
                  waiters.shift()!();
                }
              });
              response.on('error', (err: Error) => {
                streamError = err;
                streamDone = true;
                while (waiters.length > 0) waiters.shift()!();
              });
              response.on('end', () => {
                streamDone = true;
                while (waiters.length > 0) waiters.shift()!();
              });
              const readNext = async (timeoutMs = 5000): Promise<ViewerStreamEvent | null> => {
                while (bufferedEvents.length === 0 && !streamDone) {
                  await new Promise<void>((resolve, reject) => {
                    let settled = false;
                    const wake = () => {
                      if (settled) return;
                      settled = true;
                      clearTimeout(timer);
                      resolve();
                    };
                    const timer = setTimeout(() => {
                      if (settled) return;
                      settled = true;
                      const idx = waiters.indexOf(wake);
                      if (idx >= 0) waiters.splice(idx, 1);
                      reject(new Error(`Timed out waiting for NDJSON event after ${timeoutMs}ms`));
                    }, timeoutMs);
                    waiters.push(wake);
                  });
                }
                if (streamError) throw streamError;
                return bufferedEvents.shift() ?? null;
              };

              await fakeDrive.waitForBarrierHit(verifyBarrier, 5000);
              const firstEvent = await readNext();
              assert.ok(firstEvent);
              assert.equal(firstEvent.type, 'progress');
              assert.equal(firstEvent.phase, 'verifying');
              assert.equal(firstEvent.completed, 0);
              assert.equal(firstEvent.total, 2);

              fakeDrive.releaseBarrier(verifyBarrier);
              await fakeDrive.waitForBarrierHit(grantBarrier, 5000);

              const midEvents: ViewerStreamEvent[] = [firstEvent];
              while (true) {
                const ev = await readNext();
                assert.ok(ev);
                midEvents.push(ev);
                if (ev.type === 'progress' && ev.phase === 'granting' && ev.completed >= 1) {
                  break;
                }
              }
              assert.ok(midEvents.some((e) => e.type === 'progress' && e.phase === 'verifying' && e.completed === 2));
              assert.ok(midEvents.some((e) => e.type === 'progress' && e.phase === 'granting' && e.completed === 0));

              fakeDrive.releaseBarrier(grantBarrier);
              const allEvents = [...midEvents];
              for (;;) {
                const ev = await readNext();
                if (!ev) break;
                allEvents.push(ev);
              }
              assert.equal(pending, '');
              const terminal = allEvents.at(-1);
              assert.ok(terminal);
              assert.equal(terminal.type, 'result');
              assert.equal(terminal.result.dryRun, false);
              assert.equal(terminal.result.permissions.length, 2);
              assert.ok(terminal.result.permissions.every((p) => p.status === 'granted'));
              assert.equal(allEvents.filter((e) => e.type === 'result' || e.type === 'error').length, 1);
            } finally {
              response.destroy();
              req.destroy();
            }
          } finally {
            fakeDrive.releaseBarrier(verifyBarrier);
            fakeDrive.releaseBarrier(grantBarrier);
          }
        } finally {
          await server.close();
        }

        const planChangeBarrier = fakeDrive.addBarrier({
          method: 'GET',
          pathPrefix: `/drive/v3/files/${dirA}`,
          once: true,
        });
        const extraDir = fakeDrive.seedFolder(acc.handle.email, {
          name: 'StreamA',
          parents: [acc.rootFolderId],
          capabilities: { canShare: true },
        }).id;
        try {
          const planChangeRes = await app.request('/api/share/folder-viewers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
            body: JSON.stringify({
              serviceAccountEmail: otherRecipient,
              dryRun: false,
              targets: [{ poolId: 1, path: '/StreamA' }],
            }),
          });
          assert.equal(planChangeRes.status, 200);
          assert.ok(planChangeRes.body);
          const stream = createStreamReader(planChangeRes.body);
          await fakeDrive.waitForBarrierHit(planChangeBarrier, 5000);
          const first = await stream.nextEvent();
          assert.ok(first && first.type === 'progress' && first.phase === 'verifying' && first.completed === 0);
          env.sqlite
            .prepare(
              `INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
               VALUES (?, ?, ?, '/StreamA')`
            )
            .run(acc.handle.email, acc.rootFolderId, extraDir);
          fakeDrive.releaseBarrier(planChangeBarrier);
          const rest = await stream.drainAll();
          const errFrame = rest.at(-1);
          assert.ok(errFrame && errFrame.type === 'error');
          assert.equal(errFrame.status, 409);
          assert.equal(errFrame.code, 'PLAN_CHANGED');
          assert.equal(rest.filter((e) => e.type === 'error' || e.type === 'result').length, 1);
        } finally {
          fakeDrive.releaseBarrier(planChangeBarrier);
          env.sqlite.prepare('DELETE FROM drive_folder_paths WHERE drive_folder_id = ?').run(extraDir);
        }

        const partialFault = fakeDrive.addFault({
          method: 'POST',
          pathPrefix: `/drive/v3/files/${dirB}/permissions`,
          status: 403,
          reason: 'forbidden',
          message: 'denied on StreamB',
        });
        try {
          const partialRes = await app.request('/api/share/folder-viewers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
            body: JSON.stringify({
              serviceAccountEmail: otherRecipient,
              dryRun: false,
              targets: [{ poolId: 1, path: '/StreamA' }, { poolId: 1, path: '/StreamB' }],
            }),
          });
          assert.equal(partialRes.status, 200);
          assert.ok(partialRes.body);
          const events = await createStreamReader(partialRes.body).drainAll();
          assert.ok(events.some((e) => e.type === 'progress' && e.phase === 'granting' && e.failed === 1));
          const errFrame = events.at(-1);
          assert.ok(errFrame && errFrame.type === 'error');
          assert.equal(errFrame.status, 502);
          assert.equal(errFrame.code, 'PARTIAL_GRANT');
          const details = errFrame.details as { permissions: Array<{ folderId: string; status: string }> };
          const statusMap = new Map(details.permissions.map((p) => [p.folderId, p.status]));
          assert.equal(statusMap.get(dirA), 'granted');
          assert.equal(statusMap.get(dirB), 'failed');
          assert.equal(events.filter((e) => e.type === 'error' || e.type === 'result').length, 1);
        } finally {
          fakeDrive.removeFault(partialFault);
        }

        const heartbeatRouter = createShareRouter({ folderViewerHeartbeatIntervalMs: 30 });
        const heartbeatBarrier = fakeDrive.addBarrier({
          method: 'GET',
          pathPrefix: `/drive/v3/files/${dirA}`,
          once: true,
        });
        try {
          const hbRes = await heartbeatRouter.request('/api/share/folder-viewers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
            body: JSON.stringify({
              serviceAccountEmail: recipient,
              dryRun: true,
              targets: [{ poolId: 1, path: '/StreamA' }],
            }),
          });
          assert.equal(hbRes.status, 200);
          assert.ok(hbRes.body);
          const stream = createStreamReader(hbRes.body);
          const initial = await stream.nextEvent();
          assert.ok(initial && initial.type === 'progress' && initial.phase === 'verifying' && initial.completed === 0);
          assert.equal(initial.heartbeat, undefined);

          await fakeDrive.waitForBarrierHit(heartbeatBarrier, 5000);
          const heartbeat = await stream.nextEvent();
          assert.ok(heartbeat && heartbeat.type === 'progress');
          assert.equal(heartbeat.heartbeat, true);
          assert.equal(heartbeat.phase, 'verifying');
          assert.equal(heartbeat.completed, 0);
          assert.equal(heartbeat.total, 1);
          assert.ok(heartbeat.idleMs >= 30);
          assert.ok(heartbeat.elapsedMs >= heartbeat.idleMs);

          fakeDrive.releaseBarrier(heartbeatBarrier);
          const tail = await stream.drainAll();
          const terminal = tail.at(-1);
          assert.ok(terminal && terminal.type === 'result');
          assert.equal(tail.filter((e) => e.type === 'result' || e.type === 'error').length, 1);
        } finally {
          fakeDrive.releaseBarrier(heartbeatBarrier);
        }

        const disconnectBarrier = fakeDrive.addBarrier({
          method: 'POST',
          pathPrefix: `/drive/v3/files/${dirB}/permissions`,
          once: true,
        });
        try {
          const disconnectRes = await app.request('/api/share/folder-viewers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
            body: JSON.stringify({
              serviceAccountEmail: otherRecipient,
              dryRun: false,
              targets: [{ poolId: 1, path: '/StreamB' }],
            }),
          });
          assert.equal(disconnectRes.status, 200);
          assert.ok(disconnectRes.body);
          const stream = createStreamReader(disconnectRes.body);
          await fakeDrive.waitForBarrierHit(disconnectBarrier, 5000);
          await stream.cancel();
          fakeDrive.releaseBarrier(disconnectBarrier);

          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const perms = fakeDrive.getFile(dirB)?.permissions ?? [];
            if (perms.some((p) => p.emailAddress === otherRecipient && p.role === 'reader')) break;
            await new Promise<void>((resolve) => setTimeout(resolve, 15));
          }
          assert.ok(
            (fakeDrive.getFile(dirB)?.permissions ?? []).some(
              (p) => p.emailAddress === otherRecipient && p.role === 'reader'
            ),
            'In-flight permissions.create should complete after client disconnect'
          );
        } finally {
          fakeDrive.releaseBarrier(disconnectBarrier);
        }

        const abortRecipient = 'abort-bot@example-proj.iam.gserviceaccount.com';
        const abortBarrier = fakeDrive.addBarrier({
          method: 'POST',
          pathPrefix: `/drive/v3/files/${dirA}/permissions`,
          once: true,
        });
        try {
          const abortController = new AbortController();
          const abortRes = await app.request('/api/share/folder-viewers', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
            body: JSON.stringify({
              serviceAccountEmail: abortRecipient,
              dryRun: false,
              targets: [{ poolId: 1, path: '/StreamA' }],
            }),
            signal: abortController.signal,
          });
          assert.equal(abortRes.status, 200);
          assert.ok(abortRes.body);
          const stream = createStreamReader(abortRes.body);
          await fakeDrive.waitForBarrierHit(abortBarrier, 5000);
          abortController.abort();

          let abortTimeout: ReturnType<typeof setTimeout> | undefined;
          const drained = await Promise.race([
            stream.drainAll(),
            new Promise<never>((_, reject) => {
              abortTimeout = setTimeout(() => reject(new Error('Stream reader hung after request signal abort')), 2000);
            }),
          ]).finally(() => clearTimeout(abortTimeout));
          assert.ok(drained.every((e) => e.type === 'progress'));

          fakeDrive.releaseBarrier(abortBarrier);
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const perms = fakeDrive.getFile(dirA)?.permissions ?? [];
            if (perms.some((p) => p.emailAddress === abortRecipient && p.role === 'reader')) break;
            await new Promise<void>((resolve) => setTimeout(resolve, 15));
          }
          assert.ok(
            (fakeDrive.getFile(dirA)?.permissions ?? []).some(
              (p) => p.emailAddress === abortRecipient && p.role === 'reader'
            ),
            'In-flight permissions.create should complete after request signal abort'
          );
        } finally {
          fakeDrive.releaseBarrier(abortBarrier);
        }
      } finally {
        fakeDrive.releaseAllBarriers();
        fs.rmSync(oauthDir, { recursive: true, force: true });
        authPool.scan();
      }
    });
  });
});
