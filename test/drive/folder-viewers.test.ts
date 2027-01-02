import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  parseViewerSelection,
  type ViewerProgressEvent,
  type ViewerRequest,
} from '../../src/shared/folderViewerShare.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDrivePermission,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const SHARE_POOL_ID = 1_000_000;
const RECIPIENT = 'nicotine-bot@example-proj.iam.gserviceaccount.com';
const OTHER_RECIPIENT = 'other-bot@example-proj.iam.gserviceaccount.com';
const ACC_A_EMAIL = 'pool-alpha-secret@example.com';
const ACC_B_EMAIL = 'pool-beta-secret@example.com';
const ACC_C_EMAIL = 'archive-gamma-secret@example.com';
const ACC_EMPTY_EMAIL = 'pool-empty-secret@example.com';
const ACC_UNAUTH_EMAIL = 'pool-unauth-secret@example.com';

interface SeededAccount {
  id: string;
  handle: FakeDriveAccountHandle;
  poolRootId: string | null;
}

describe('Folder sharing: resolution, scope, planKey, pagination, reconciliation, and privacy', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let grantFolderViewers: typeof import('../../src/server/drive/index.js').grantFolderViewers;
  let grantFolderEditors: typeof import('../../src/server/drive/index.js').grantFolderEditors;
  let FolderViewerError: typeof import('../../src/server/drive/index.js').FolderViewerError;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.001',
      },
    });
    const [driveMod, debugMod, outboxMod] = await Promise.all([
      import('../../src/server/drive/index.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/outbox/worker.js'),
    ]);
    authPool = driveMod.authPool;
    grantFolderViewers = driveMod.grantFolderViewers;
    grantFolderEditors = driveMod.grantFolderEditors;
    FolderViewerError = driveMod.FolderViewerError;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    stopOutboxWorker = outboxMod.stopOutboxWorker;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    stopOutboxWorker();
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function writeOAuth(accountId: string, handle: FakeDriveAccountHandle): void {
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
  }

  function seedAccount(
    accountId: string,
    email: string,
    poolId = 1,
    opts?: { disabled?: boolean; rootFolderId?: string | null; authorized?: boolean }
  ): SeededAccount {
    const handle = fakeDrive.addAccount({ accountId, email, quotaLimitBytes: QUOTA_15GB });
    if (opts?.authorized !== false) {
      writeOAuth(accountId, handle);
    }
    let rootId: string | null;
    if (opts && 'rootFolderId' in opts) {
      rootId = opts.rootFolderId ?? null;
    } else {
      rootId = fakeDrive.seedFolder(handle.email, {
        name: `_pool-${poolId}`,
        parents: [handle.rootFolderId],
        capabilities: { canShare: true },
      }).id;
    }
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, is_disabled, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, QUOTA_15GB, rootId, opts?.disabled ? 1 : 0);
    return { id: accountId, handle, poolRootId: rootId };
  }

  function seedPool(id: number, name: string, slug: string, isSharePool = false): void {
    env.sqlite
      .prepare(
        `INSERT OR IGNORE INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, name, slug, isSharePool ? SHARE_POOL_ID : id, `_${slug}`, isSharePool ? 1 : 0);
  }

  function seedFolderRow(poolId: number, virtualPath: string, parentFolderId: string | null = null): string {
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

  function seedDriveMapping(
    account: SeededAccount,
    virtualPath: string,
    driveFolderId: string
  ): void {
    assert.ok(account.poolRootId);
    env.sqlite
      .prepare(
        `INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
         VALUES (?, ?, ?, ?)`
      )
      .run(account.id, account.poolRootId, driveFolderId, virtualPath);
  }

  function seedRemoteTree(
    account: SeededAccount,
    poolId: number,
    segments: string[],
    opts?: { id?: string; canShare?: boolean; trashed?: boolean; parentId?: string }
  ): string {
    assert.ok(account.poolRootId);
    let parentId = opts?.parentId ?? account.poolRootId;
    let currentPath = '';
    let parentFolderRowId: string | null = null;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      currentPath = `${currentPath}/${seg}`;
      const isLast = i === segments.length - 1;
      parentFolderRowId = seedFolderRow(poolId, currentPath, parentFolderRowId);
      const existing = env.sqlite
        .prepare(
          `SELECT drive_folder_id FROM drive_folder_paths
           WHERE account_id = ? AND root_folder_id = ? AND virtual_path = ? LIMIT 1`
        )
        .pluck()
        .get(account.id, account.poolRootId, currentPath) as string | undefined;
      if (existing && !isLast) {
        parentId = existing;
        continue;
      }
      const folder = fakeDrive.seedFolder(account.handle.email, {
        id: isLast ? opts?.id : undefined,
        name: seg,
        parents: [parentId],
        trashed: isLast ? Boolean(opts?.trashed) : false,
        capabilities: isLast && opts?.canShare !== undefined ? { canShare: opts.canShare } : { canShare: true },
      });
      seedDriveMapping(account, currentPath, folder.id);
      parentId = folder.id;
    }
    return parentId;
  }

  function assertNoPooledEmails(value: unknown, label: string): void {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const email of [ACC_A_EMAIL, ACC_B_EMAIL, ACC_C_EMAIL, ACC_EMPTY_EMAIL, ACC_UNAUTH_EMAIL]) {
      assert.equal(text.includes(email), false, `${label} leaked pooled account email ${email}`);
    }
  }

  function permCreateRequests(folderId?: string) {
    return fakeDrive.getRequests({ method: 'POST' }).filter((req) => {
      if (!/^\/drive\/v3\/files\/[^/]+\/permissions$/.test(req.path)) return false;
      return folderId ? req.path === `/drive/v3/files/${folderId}/permissions` : true;
    });
  }

  function permDeleteRequests() {
    return fakeDrive.getRequests({ method: 'DELETE' }).filter((req) =>
      /^\/drive\/v3\/files\/[^/]+\/permissions\/[^/]+$/.test(req.path)
    );
  }

  async function expectViewerError(
    request: ViewerRequest,
    expectedStatus: number,
    expectedCode: string
  ) {
    let caught: unknown;
    try {
      await grantFolderViewers(request);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof FolderViewerError, `Expected FolderViewerError(${expectedCode}), got ${String(caught)}`);
    assert.equal(caught.status, expectedStatus);
    assert.equal(caught.code, expectedCode);
    assertNoPooledEmails({ message: caught.message, details: caught.details }, expectedCode);
    return caught;
  }

  it('validates viewer selection strictly across cli and http modes', () => {
    assert.equal(parseViewerSelection({
      serviceAccountEmail: ' BOT@Project.iam.gserviceaccount.com ',
      targets: [{ pool: 'pool-1', path: '/Music' }],
    }, 'cli')?.serviceAccountEmail, 'bot@project.iam.gserviceaccount.com');
    assert.equal(parseViewerSelection({
      serviceAccountEmail: 'user@gmail.com',
      targets: [{ poolId: 1, path: '/Music' }],
      dryRun: true,
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: '/Music' }],
      dryRun: true,
      expectedPlanKey: 'not-a-sha256',
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: 'Music' }],
      dryRun: true,
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: '/Music/../Other' }],
      dryRun: true,
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: '/Music\\Sub' }],
      dryRun: true,
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ path: '/Music' }],
    }, 'cli'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: '/Music', extra: true }],
      dryRun: true,
    }, 'http'), null);
    assert.equal(parseViewerSelection({
      serviceAccountEmail: RECIPIENT,
      targets: [{ poolId: 1, path: '/Music' }],
      dryRun: true,
      extra: 1,
    }, 'http'), null);
  });

  it('resolves multi-pool, multi-account, duplicate physical IDs, nested subdirs, empty mapped folders, and root warnings without creating roots', async () => {
    seedPool(2, 'Archive', 'archive');
    seedPool(SHARE_POOL_ID, 'Share Pool', 'share', true);
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const accC = seedAccount('acc-c', ACC_C_EMAIL, 2);
    const accEmpty = seedAccount('acc-empty', ACC_EMPTY_EMAIL, 1, { rootFolderId: null });

    const musicA1 = seedRemoteTree(accA, 1, ['Music', 'Albums']);
    const musicA2 = fakeDrive.seedFolder(accA.handle.email, {
      name: 'Albums',
      parents: [
        env.sqlite
          .prepare(`SELECT drive_folder_id FROM drive_folder_paths WHERE account_id = ? AND virtual_path = '/Music'`)
          .pluck()
          .get(accA.id) as string,
      ],
    }).id;
    seedDriveMapping(accA, '/Music/Albums', musicA2);

    const musicB = seedRemoteTree(accB, 1, ['Music', 'Albums']);
    const emptyB = seedRemoteTree(accB, 1, ['EmptyDir']);
    const siblingA = seedRemoteTree(accA, 1, ['a']);
    const siblingAb = seedRemoteTree(accA, 1, ['ab']);
    const archiveBooks = seedRemoteTree(accC, 2, ['Books']);

    const preview = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, path: '/Music/Albums' },
        { poolId: 1, path: '/EmptyDir' },
        { poolId: 1, path: '/a' },
        { poolId: 1, path: '/ab' },
        { poolId: 2, accountId: accC.id, path: '/Books' },
      ],
    });

    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.targets[0].folderIds, [musicA1, musicA2, musicB].sort());
    assert.deepEqual(preview.targets[1].folderIds, [emptyB]);
    assert.deepEqual(preview.targets[2].folderIds, [siblingA]);
    assert.deepEqual(preview.targets[3].folderIds, [siblingAb]);
    assert.deepEqual(preview.targets[4].folderIds, [archiveBooks]);
    assert.deepEqual(preview.warnings, ['WHOLE_DRIVE_FOLDER']);
    assert.ok(preview.permissions.every((p) => p.status === 'would_grant'));
    assert.equal(permCreateRequests().length, 0);
    assertNoPooledEmails(preview, 'preview');

    const rootPreview = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 2, path: '/' }],
    });
    assert.deepEqual(rootPreview.warnings, ['WHOLE_DRIVE_FOLDER', 'POOL_ROOT']);
    assert.deepEqual(rootPreview.targets[0].folderIds, [accC.poolRootId]);

    const nullRootRow = env.sqlite
      .prepare('SELECT root_folder_id FROM accounts WHERE id = ?')
      .pluck()
      .get(accEmpty.id);
    assert.equal(nullRootRow, null);
    assert.equal(
      fakeDrive.getRequests({ method: 'POST' }).filter((req) => req.path === '/drive/v3/files').length,
      0
    );
  });

  it('allows disjoint accounts with identical virtual paths and rejects pool/account or ancestor/descendant overlaps', async () => {
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const sharedA = seedRemoteTree(accA, 1, ['Shared', 'Sub']);
    const sharedB = seedRemoteTree(accB, 1, ['Shared', 'Sub']);

    const disjoint = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, accountId: accA.id, path: '/Shared' },
        { poolId: 1, accountId: accB.id, path: '/Shared' },
      ],
    });
    assert.equal(disjoint.targets.length, 2);
    assert.notEqual(disjoint.targets[0].folderIds[0], disjoint.targets[1].folderIds[0]);

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, path: '/Shared' },
        { poolId: 1, accountId: accA.id, path: '/Shared' },
      ],
    }, 409, 'OVERLAPPING_TARGETS');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, accountId: accA.id, path: '/Shared' },
        { poolId: 1, accountId: accA.id, path: '/Shared/Sub' },
      ],
    }, 409, 'OVERLAPPING_TARGETS');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, accountId: accA.id, path: '/Shared/Sub' },
        { poolId: 1, accountId: accA.id, path: '/Shared/Sub' },
      ],
    }, 409, 'OVERLAPPING_TARGETS');

    assert.ok(sharedA && sharedB);
    assert.equal(permCreateRequests().length, 0);
  });

  it('rejects virtual-only, unmapped account, pool mismatch, Share Pool, stale/trashed/non-folder, and unshareable folders', async () => {
    seedPool(2, 'Archive', 'archive');
    seedPool(SHARE_POOL_ID, 'Share Pool', 'share', true);
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const accC = seedAccount('acc-c', ACC_C_EMAIL, 2);
    seedAccount('acc-unauth', ACC_UNAUTH_EMAIL, 1, { authorized: false });
    seedRemoteTree(accA, 1, ['OnlyA']);
    seedRemoteTree(accA, 1, ['TrashedRemote'], { trashed: true });
    seedRemoteTree(accA, 1, ['NoShare'], { canShare: false });
    const fakeFile = fakeDrive.seedFile(accA.handle.email, {
      name: 'NotAFolder',
      parents: [accA.poolRootId!],
      content: 'x',
    });
    seedFolderRow(1, '/NotAFolder');
    seedDriveMapping(accA, '/NotAFolder', fakeFile.id);
    seedFolderRow(1, '/VirtualOnly');
    seedFolderRow(SHARE_POOL_ID, '/ShareFolder');

    const movedFolderId = seedRemoteTree(accA, 1, ['RenamedRemote']);
    fakeDrive.mutateFile(accA.handle.email, movedFolderId, { name: 'RenamedOnDrive' });

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, path: '/VirtualOnly' }],
    }, 409, 'NO_DRIVE_FOLDER');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, accountId: accB.id, path: '/OnlyA' }],
    }, 409, 'ACCOUNT_FOLDER_UNMAPPED');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, accountId: accC.id, path: '/OnlyA' }],
    }, 400, 'ACCOUNT_POOL_MISMATCH');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: SHARE_POOL_ID, path: '/ShareFolder' }],
    }, 403, 'SHARE_POOL_READ_ONLY');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, path: '/TrashedRemote' }],
    }, 409, 'STALE_FOLDER_MAPPING');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, path: '/RenamedRemote' }],
    }, 409, 'STALE_FOLDER_MAPPING');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, path: '/NotAFolder' }],
    }, 409, 'STALE_FOLDER_MAPPING');

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [{ poolId: 1, path: '/NoShare' }],
    }, 403, 'DRIVE_PERMISSION_DENIED');

    assert.equal(permCreateRequests().length, 0);
  });

  it('blocks all active drive_outbox states while ignoring pool_meta_sync and binds planKey deterministically', async () => {
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const folderA = seedRemoteTree(accA, 1, ['Media']);
    const folderB = seedRemoteTree(accB, 1, ['Media']);
    const otherA = seedRemoteTree(accA, 1, ['Other']);

    for (const status of ['pending', 'processing', 'failed', 'dead'] as const) {
      env.sqlite.prepare('DELETE FROM drive_outbox').run();
      env.sqlite.prepare(
        `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status, attempts, next_retry_at)
         VALUES (?, ?, 1, 'folder_rename_account', ?, ?, 0, 0)`
      ).run(`ob-${status}`, accA.id, JSON.stringify({ oldVirtualPath: '/Media', newVirtualPath: '/Media2' }), status);
      await expectViewerError({
        serviceAccountEmail: RECIPIENT,
        dryRun: true,
        targets: [{ poolId: 1, path: '/Media' }],
      }, 409, 'PENDING_DRIVE_CHANGES');
    }

    env.sqlite.prepare('DELETE FROM drive_outbox').run();
    env.sqlite.prepare(
      `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status, attempts, next_retry_at)
       VALUES ('ob-meta', ?, 1, 'pool_meta_sync', '{}', 'pending', 0, 0)`
    ).run(accA.id);

    const preview1 = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, path: '/Media' },
        { poolId: 1, path: '/Other' },
      ],
    });
    const reordered = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, path: '/Other' },
        { poolId: 1, path: '/Media' },
      ],
    });
    const otherRecipient = await grantFolderViewers({
      serviceAccountEmail: OTHER_RECIPIENT,
      dryRun: true,
      targets: [
        { poolId: 1, path: '/Media' },
        { poolId: 1, path: '/Other' },
      ],
    });
    assert.notEqual(preview1.planKey, reordered.planKey);
    assert.notEqual(preview1.planKey, otherRecipient.planKey);

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      expectedPlanKey: reordered.planKey,
      targets: [
        { poolId: 1, path: '/Media' },
        { poolId: 1, path: '/Other' },
      ],
    }, 409, 'PLAN_CHANGED');

    const extraFolder = fakeDrive.seedFolder(accA.handle.email, { name: 'Media', parents: [accA.poolRootId!] }).id;
    seedDriveMapping(accA, '/Media', extraFolder);
    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      expectedPlanKey: preview1.planKey,
      targets: [
        { poolId: 1, path: '/Media' },
        { poolId: 1, path: '/Other' },
      ],
    }, 409, 'PLAN_CHANGED');
    assert.equal(permCreateRequests().length, 0);

    env.sqlite.prepare('DELETE FROM drive_folder_paths WHERE drive_folder_id = ?').run(extraFolder);
    fakeDrive.grantPermission(accA.handle.email, folderA, {
      type: 'user',
      role: 'reader',
      emailAddress: RECIPIENT,
    });
    const live = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      expectedPlanKey: preview1.planKey,
      targets: [
        { poolId: 1, path: '/Media' },
        { poolId: 1, path: '/Other' },
      ],
    });
    const byId = new Map(live.permissions.map((p) => [p.folderId, p.status]));
    assert.equal(byId.get(folderA), 'existing');
    assert.equal(byId.get(folderB), 'granted');
    assert.equal(byId.get(otherA), 'granted');
    assert.equal(permCreateRequests(folderA).length, 0);
  });

  it('paginates ACLs, reuses active reader, rejects stronger roles before any grant, and enforces hardcoded reader with sendNotificationEmail=false', async () => {
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const pagedFolder = seedRemoteTree(accA, 1, ['Paged']);
    const grantFolder = seedRemoteTree(accA, 1, ['GrantMe']);
    const commenterFolder = seedRemoteTree(accA, 1, ['Commenter']);
    const writerFolder = seedRemoteTree(accA, 1, ['Writer']);

    for (let i = 0; i < 105; i += 1) {
      fakeDrive.grantPermission(accA.handle.email, pagedFolder, {
        type: 'user',
        role: 'reader',
        emailAddress: `unrelated-${i}@example.com`,
      });
    }
    fakeDrive.grantPermission(accA.handle.email, pagedFolder, {
      type: 'user',
      role: 'reader',
      emailAddress: RECIPIENT,
    });
    fakeDrive.grantPermission(accA.handle.email, grantFolder, {
      type: 'user',
      role: 'writer',
      emailAddress: 'unrelated-writer@example.com',
    });
    fakeDrive.grantPermission(accA.handle.email, commenterFolder, {
      type: 'user',
      role: 'commenter',
      emailAddress: RECIPIENT,
    });
    fakeDrive.grantPermission(accA.handle.email, writerFolder, {
      type: 'user',
      role: 'writer',
      emailAddress: RECIPIENT,
    });

    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      targets: [
        { poolId: 1, path: '/GrantMe' },
        { poolId: 1, path: '/Commenter' },
      ],
    }, 409, 'STRONGER_PERMISSION');
    await expectViewerError({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      targets: [
        { poolId: 1, path: '/GrantMe' },
        { poolId: 1, path: '/Writer' },
      ],
    }, 409, 'STRONGER_PERMISSION');
    await expectViewerError({
      serviceAccountEmail: accA.handle.email,
      dryRun: false,
      targets: [{ poolId: 1, path: '/GrantMe' }],
    }, 409, 'STRONGER_PERMISSION');
    assert.equal(permCreateRequests().length, 0);

    const result = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      targets: [
        { poolId: 1, path: '/Paged' },
        { poolId: 1, path: '/GrantMe' },
      ],
    });
    const listReqs = fakeDrive.getRequests({ method: 'GET' }).filter((req) =>
      req.path === `/drive/v3/files/${pagedFolder}/permissions` && req.query.pageToken
    );
    assert.ok(listReqs.length >= 1, 'Expected paginated permissions.list call with pageToken');

    const byId = new Map(result.permissions.map((p) => [p.folderId, p.status]));
    assert.equal(byId.get(pagedFolder), 'existing');
    assert.equal(byId.get(grantFolder), 'granted');

    const creates = permCreateRequests();
    assert.equal(creates.length, 1);
    assert.equal(creates[0].path, `/drive/v3/files/${grantFolder}/permissions`);
    assert.equal(creates[0].query.sendNotificationEmail, 'false');
    assert.deepEqual(JSON.parse(creates[0].body ?? '{}'), {
      type: 'user',
      role: 'reader',
      emailAddress: RECIPIENT,
    });
    assertNoPooledEmails(result, 'live-result');
  });

  it('binds Editor previews to writer, rechecks paginated ACLs and reuses direct grants', async () => {
    const account = seedAccount('acc-a', ACC_A_EMAIL);
    const folderId = seedRemoteTree(account, 1, ['Music']);
    const request = { serviceAccountEmail: RECIPIENT, dryRun: true, targets: [{ poolId: 1, path: '/Music' }] };
    const targets = [{ poolId: 1, accountId: null, path: '/Music', folderIds: [folderId] }];
    const viewer = await grantFolderViewers(request);
    const editor = await grantFolderEditors(request);
    assert.equal(viewer.planKey, createHash('sha256').update(JSON.stringify([1, RECIPIENT, targets])).digest('hex'));
    assert.equal(editor.planKey, createHash('sha256').update(JSON.stringify([2, 'writer', RECIPIENT, targets])).digest('hex'));
    assert.deepEqual(editor.permissions, [{ folderId, status: 'would_grant' }]);
    const live = { ...request, dryRun: false, expectedPlanKey: editor.planKey };
    await assert.rejects(grantFolderEditors({ ...request, dryRun: false }), { status: 400, code: 'VALIDATION_ERROR' });
    await assert.rejects(grantFolderEditors({ ...live, expectedPlanKey: viewer.planKey }), { status: 409, code: 'PLAN_CHANGED' });
    await expectViewerError(live, 409, 'PLAN_CHANGED');
    assert.equal(permCreateRequests().length, 0);
    for (let i = 0; i < 101; i++) {
      fakeDrive.grantPermission(account.id, folderId, { type: 'user', role: 'reader', emailAddress: `reader-${i}@example.com` });
    }
    const [first, second] = await Promise.all([grantFolderEditors(live), grantFolderEditors(live)]);
    assert.deepEqual([first.permissions[0].status, second.permissions[0].status].sort(), ['existing', 'granted']);
    assert.deepEqual((await grantFolderEditors(request)).permissions, [{ folderId, status: 'existing' }]);
    assert.ok(fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${folderId}/permissions` })
      .some(req => req.query.pageToken));
    const creates = permCreateRequests(folderId);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].query.sendNotificationEmail, 'false');
    assert.deepEqual(JSON.parse(creates[0].body ?? '{}'), { type: 'user', role: 'writer', emailAddress: RECIPIENT });
    await expectViewerError(request, 409, 'STRONGER_PERMISSION');
  });

  it('grants and reuses My Drive writers without permissionDetails alongside explicitly direct writers', async () => {
    const account = seedAccount('acc-a', ACC_A_EMAIL);
    const folderId = seedRemoteTree(account, 1, ['Music']);
    const directId = seedRemoteTree(account, 1, ['Pictures']);
    fakeDrive.grantPermission(account.id, directId, {
      type: 'user', emailAddress: RECIPIENT, role: 'writer',
      permissionDetails: [{ role: 'writer', inherited: false, permissionType: 'file' }],
    });
    const request = {
      serviceAccountEmail: RECIPIENT, dryRun: true, targets: [{ poolId: 1, path: '/Music' }, { poolId: 1, path: '/Pictures' }],
    };
    const preview = await grantFolderEditors(request);
    const live = { ...request, dryRun: false, expectedPlanKey: preview.planKey };
    const direct = { folderId: directId, status: 'existing' };
    assert.deepEqual(preview.permissions, [{ folderId, status: 'would_grant' }, direct]);
    assert.deepEqual((await grantFolderEditors(live)).permissions, [{ folderId, status: 'granted' }, direct]);
    const writer = fakeDrive.getFile(folderId)?.permissions.find(p => p.emailAddress === RECIPIENT);
    assert.ok(writer && writer.role === 'writer');
    assert.equal('permissionDetails' in writer, false);
    const existing = [{ folderId, status: 'existing' }, direct];
    assert.deepEqual((await grantFolderEditors(request)).permissions, existing);
    assert.deepEqual((await grantFolderEditors(live)).permissions, existing);
    const creates = permCreateRequests();
    assert.equal(creates.length, 1);
    assert.equal(creates[0].query.supportsAllDrives, 'false');
  });

  it('blocks conflicting Editor ACLs across the batch before any mutation, including changes after preview', async () => {
    const account = seedAccount('acc-a', ACC_A_EMAIL);
    seedRemoteTree(account, 1, ['Clean']);
    const direct = { role: 'writer', inherited: false };
    const inherited = { role: 'writer', inherited: true };
    const conflicts: Array<Pick<FakeDrivePermission, 'role' | 'permissionDetails' | 'expirationTime'> & { id?: string }> = [
      { role: 'reader' }, { role: 'commenter' }, { role: 'writer', id: ' ' },
      { role: 'writer', expirationTime: '2099-01-01T00:00:00Z' },
      { role: 'writer', permissionDetails: [] },
      { role: 'writer', permissionDetails: [{ role: 'writer' }] },
      { role: 'writer', permissionDetails: [inherited] },
      { role: 'writer', permissionDetails: [direct, inherited] },
      { role: 'writer', permissionDetails: [{ ...direct, inheritedFrom: 'parent' }] },
      { role: 'writer', permissionDetails: [{ ...direct, permissionType: 'member' }] },
      { role: 'writer', permissionDetails: [{ ...direct, role: 'reader' }] },
      { role: 'writer', permissionDetails: [direct], expirationTime: '2099-01-01T00:00:00Z' },
      { role: 'owner' }, { role: 'organizer' }, { role: 'fileOrganizer' },
    ];
    for (const [index, permission] of conflicts.entries()) {
      const name = `Blocked-${index}`;
      const folderId = seedRemoteTree(account, 1, [name]);
      const request = {
        serviceAccountEmail: RECIPIENT, dryRun: true, targets: [{ poolId: 1, path: '/Clean' }, { poolId: 1, path: `/${name}` }],
      };
      const { planKey } = await grantFolderEditors(request);
      fakeDrive.grantPermission(account.id, folderId, { type: 'user', emailAddress: RECIPIENT, ...permission });
      const code = ['owner', 'organizer', 'fileOrganizer'].includes(permission.role) ? 'STRONGER_PERMISSION' : 'ROLE_CONFLICT';
      const expected = { status: 409, code, details: { index: 1 } };
      await assert.rejects(grantFolderEditors(request), expected);
      await assert.rejects(grantFolderEditors({ ...request, dryRun: false, expectedPlanKey: planKey }), expected);
    }
    assert.deepEqual(fakeDrive.getRequests().filter(r => r.path.includes('/permissions') && r.method !== 'GET'), []);
  });

  it('reconciles uncertain Editor writes and keeps confirmed grants after partial failure', async () => {
    const account = seedAccount('acc-a', ACC_A_EMAIL);
    const first = seedRemoteTree(account, 1, ['First']);
    const second = seedRemoteTree(account, 1, ['Second']);
    const preview = {
      serviceAccountEmail: RECIPIENT, dryRun: true, targets: [{ poolId: 1, path: '/First' }, { poolId: 1, path: '/Second' }],
    };
    const { planKey } = await grantFolderEditors(preview);
    const live = { ...preview, dryRun: false, expectedPlanKey: planKey };
    fakeDrive.addFault({
      method: 'POST', pathPrefix: `/drive/v3/files/${first}/permissions`, once: true,
      failAfterSideEffect: { status: 500, reason: 'backendError' },
    });
    const pathPrefix = `/drive/v3/files/${second}/permissions`;
    const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix });
    fakeDrive.addFault({ method: 'POST', pathPrefix, once: true, status: 403, reason: 'forbidden' });
    try {
      await assert.rejects(grantFolderEditors(live, {
        onProgress(event) {
          if (event.phase === 'granting' && event.completed === 1) fakeDrive.releaseBarrier(barrier);
        },
      }), {
        status: 502, code: 'PARTIAL_GRANT', details: { permissions: [
          { folderId: first, status: 'reconciled' }, { folderId: second, status: 'failed', code: 'DRIVE_PERMISSION_DENIED' },
        ] },
      });
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    assert.deepEqual((await grantFolderEditors(live)).permissions, [
      { folderId: first, status: 'existing' }, { folderId: second, status: 'granted' },
    ]);
    assert.equal(permCreateRequests(first).length, 1);
    assert.equal(permDeleteRequests().length, 0);
  });

  it('handles rate limits, post-create reconciliation, GRANT_UNCONFIRMED, and partial batch failure with safe retry and zero revocations', async () => {
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const folderA = seedRemoteTree(accA, 1, ['Rate']);
    const folderB = seedRemoteTree(accB, 1, ['Batch', 'First']);
    const folderC = seedRemoteTree(accB, 1, ['Batch', 'Second']);

    const rateFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folderA}/permissions`,
      status: 403,
      reason: 'sharingRateLimitExceeded',
      message: 'Rate limit exceeded',
    });
    try {
      await expectViewerError({
        serviceAccountEmail: RECIPIENT,
        dryRun: false,
        targets: [{ poolId: 1, path: '/Rate' }],
      }, 429, 'SHARING_RATE_LIMIT_EXCEEDED');
    } finally {
      fakeDrive.removeFault(rateFault);
    }

    fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folderA}/permissions`,
      once: true,
      failAfterSideEffect: { status: 500, reason: 'backendError', message: 'boom after create' },
    });
    const reconciled = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      targets: [{ poolId: 1, path: '/Rate' }],
    });
    assert.equal(reconciled.permissions[0].status, 'reconciled');

    const unconfirmPost = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folderB}/permissions`,
      status: 200,
      body: { id: 'p_missing', type: 'user', role: 'reader', emailAddress: 'mismatch@example.com' },
    });
    try {
      await expectViewerError({
        serviceAccountEmail: OTHER_RECIPIENT,
        dryRun: false,
        targets: [{ poolId: 1, path: '/Batch/First' }],
      }, 502, 'GRANT_UNCONFIRMED');
    } finally {
      fakeDrive.removeFault(unconfirmPost);
    }

    const partialFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folderC}/permissions`,
      status: 403,
      reason: 'forbidden',
      message: 'denied on second',
    });
    try {
      const partialErr = await expectViewerError({
        serviceAccountEmail: RECIPIENT,
        dryRun: false,
        targets: [
          { poolId: 1, path: '/Batch/First' },
          { poolId: 1, path: '/Batch/Second' },
        ],
      }, 502, 'PARTIAL_GRANT');
      assert.equal(permDeleteRequests().length, 0);
      const details = partialErr.details as { permissions: Array<{ folderId: string; status: string }> };
      const partialMap = new Map(details.permissions.map((p) => [p.folderId, p.status]));
      assert.equal(partialMap.get(folderB), 'granted');
      assert.equal(partialMap.get(folderC), 'failed');
    } finally {
      fakeDrive.removeFault(partialFault);
    }

    const retry = await grantFolderViewers({
      serviceAccountEmail: RECIPIENT,
      dryRun: false,
      targets: [
        { poolId: 1, path: '/Batch/First' },
        { poolId: 1, path: '/Batch/Second' },
      ],
    });
    const retryMap = new Map(retry.permissions.map((p) => [p.folderId, p.status]));
    assert.equal(retryMap.get(folderB), 'existing');
    assert.equal(retryMap.get(folderC), 'granted');
    assert.equal(permDeleteRequests().length, 0);
  });

  it('emits privacy-safe progress across dry-run, live grants, partial failures, and throwing listeners', async () => {
    const accA = seedAccount('acc-prog-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-prog-b', ACC_B_EMAIL, 1);
    const folderA = seedRemoteTree(accA, 1, ['Progress', 'One']);
    const folderB = seedRemoteTree(accB, 1, ['Progress', 'Two']);

    const assertProgressPrivacy = (events: ViewerProgressEvent[]) => {
      const allowedKeys = new Set(['phase', 'dryRun', 'completed', 'total', 'failed', 'elapsedMs', 'idleMs', 'heartbeat']);
      const forbiddenTokens = [
        ACC_A_EMAIL,
        ACC_B_EMAIL,
        RECIPIENT,
        OTHER_RECIPIENT,
        accA.id,
        accB.id,
        accA.poolRootId!,
        accB.poolRootId!,
        folderA,
        folderB,
        '/Progress',
      ];
      for (const event of events) {
        for (const key of Object.keys(event)) {
          assert.ok(allowedKeys.has(key), `Unexpected progress key "${key}"`);
        }
        const serialized = JSON.stringify(event);
        for (const token of forbiddenTokens) {
          assert.equal(serialized.includes(token), false, `Progress event leaked "${token}"`);
        }
        assert.equal(event.idleMs, 0);
        assert.ok(event.elapsedMs >= 0);
      }
    };

    const dryRunEvents: ViewerProgressEvent[] = [];
    const preview = await grantFolderViewers(
      {
        serviceAccountEmail: RECIPIENT,
        dryRun: true,
        targets: [
          { poolId: 1, path: '/Progress/One' },
          { poolId: 1, path: '/Progress/Two' },
        ],
      },
      { onProgress: (event) => dryRunEvents.push(event) }
    );
    assert.equal(preview.dryRun, true);
    assert.deepEqual(
      dryRunEvents.map((e) => ({ phase: e.phase, dryRun: e.dryRun, completed: e.completed, total: e.total, failed: e.failed })),
      [
        { phase: 'verifying', dryRun: true, completed: 0, total: 2, failed: 0 },
        { phase: 'verifying', dryRun: true, completed: 1, total: 2, failed: 0 },
        { phase: 'verifying', dryRun: true, completed: 2, total: 2, failed: 0 },
      ]
    );
    assertProgressPrivacy(dryRunEvents);

    const liveEvents: ViewerProgressEvent[] = [];
    const live = await grantFolderViewers(
      {
        serviceAccountEmail: RECIPIENT,
        dryRun: false,
        expectedPlanKey: preview.planKey,
        targets: [
          { poolId: 1, path: '/Progress/One' },
          { poolId: 1, path: '/Progress/Two' },
        ],
      },
      { onProgress: (event) => liveEvents.push(event) }
    );
    assert.equal(live.dryRun, false);
    assert.deepEqual(
      liveEvents.map((e) => ({ phase: e.phase, dryRun: e.dryRun, completed: e.completed, total: e.total, failed: e.failed })),
      [
        { phase: 'verifying', dryRun: false, completed: 0, total: 2, failed: 0 },
        { phase: 'verifying', dryRun: false, completed: 1, total: 2, failed: 0 },
        { phase: 'verifying', dryRun: false, completed: 2, total: 2, failed: 0 },
        { phase: 'granting', dryRun: false, completed: 0, total: 2, failed: 0 },
        { phase: 'granting', dryRun: false, completed: 1, total: 2, failed: 0 },
        { phase: 'granting', dryRun: false, completed: 2, total: 2, failed: 0 },
      ]
    );
    assertProgressPrivacy(liveEvents);

    const partialEvents: ViewerProgressEvent[] = [];
    const partialFault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${folderB}/permissions`,
      status: 403,
      reason: 'forbidden',
      message: 'denied on second',
    });
    let partialErr: unknown;
    try {
      await grantFolderViewers(
        {
          serviceAccountEmail: OTHER_RECIPIENT,
          dryRun: false,
          targets: [
            { poolId: 1, path: '/Progress/One' },
            { poolId: 1, path: '/Progress/Two' },
          ],
        },
        { onProgress: (event) => partialEvents.push(event) }
      );
    } catch (err) {
      partialErr = err;
    } finally {
      fakeDrive.removeFault(partialFault);
    }
    assert.ok(partialErr instanceof FolderViewerError);
    assert.equal(partialErr.status, 502);
    assert.equal(partialErr.code, 'PARTIAL_GRANT');
    const details = partialErr.details as { permissions: Array<{ folderId: string; status: string }> };
    const statusById = new Map(details.permissions.map((p) => [p.folderId, p.status]));
    assert.equal(statusById.get(folderA), 'granted');
    assert.equal(statusById.get(folderB), 'failed');
    const grantEvents = partialEvents.filter((e) => e.phase === 'granting');
    assert.equal(grantEvents[0]?.completed, 0);
    assert.equal(grantEvents[0]?.failed, 0);
    const finalGrantEvent = grantEvents.at(-1);
    assert.ok(finalGrantEvent);
    assert.equal(finalGrantEvent.completed, 2);
    assert.equal(finalGrantEvent.total, 2);
    assert.equal(finalGrantEvent.failed, 1);
    assertProgressPrivacy(partialEvents);

    let listenerCalls = 0;
    const throwingListenerResult = await grantFolderViewers(
      {
        serviceAccountEmail: OTHER_RECIPIENT,
        dryRun: false,
        targets: [
          { poolId: 1, path: '/Progress/One' },
          { poolId: 1, path: '/Progress/Two' },
        ],
      },
      {
        onProgress: () => {
          listenerCalls += 1;
          throw new Error('listener boom');
        },
      }
    );
    assert.equal(listenerCalls, 6);
    const afterThrowMap = new Map(throwingListenerResult.permissions.map((p) => [p.folderId, p.status]));
    assert.equal(afterThrowMap.get(folderA), 'existing');
    assert.equal(afterThrowMap.get(folderB), 'granted');

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    let asyncListenerCalls = 0;
    try {
      const asyncThrowResult = await grantFolderViewers(
        {
          serviceAccountEmail: OTHER_RECIPIENT,
          dryRun: false,
          targets: [
            { poolId: 1, path: '/Progress/One' },
            { poolId: 1, path: '/Progress/Two' },
          ],
        },
        {
          onProgress: async () => {
            asyncListenerCalls += 1;
            throw new Error('async listener boom');
          },
        }
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(asyncListenerCalls, 6);
      assert.deepEqual(unhandledRejections, []);
      const afterAsyncThrowMap = new Map(asyncThrowResult.permissions.map((p) => [p.folderId, p.status]));
      assert.equal(afterAsyncThrowMap.get(folderA), 'existing');
      assert.equal(afterAsyncThrowMap.get(folderB), 'existing');
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
