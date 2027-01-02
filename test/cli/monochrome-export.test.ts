import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import yauzl from 'yauzl';
import { probePythonInterpreter } from '../../src/cli/lib/extensions.js';
import { acquireWriterLock } from '../../src/server/lock.js';
import { resolveWriterLockPath } from '../../src/server/paths.js';
import {
  REPO_ROOT_DIR,
  assertJsonCliContract,
  parseNdjsonLines,
  runCli,
} from '../helpers/cliTestRunner.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';

const EXTENSION_SRC = path.join(REPO_ROOT_DIR, 'extensions', 'monochrome-export');
const SNAP_EXTENSION_SRC = path.join(REPO_ROOT_DIR, 'extensions', 'snap-export');
const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const BOT_EMAIL = 'monochrome-bot@example-proj.iam.gserviceaccount.com';
const OTHER_BOT_EMAIL = 'other-bot@example-proj.iam.gserviceaccount.com';
const ACC_A_EMAIL = 'alpha-archive-secret@example.com';
const ACC_B_EMAIL = 'beta-archive-secret@example.com';
const FIXED_TS_SEC = 1_735_689_600;

interface ArchiveFileEntry {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string | null;
  updatedAtMs: number | null;
  itemId: number;
}

interface ArchiveSource {
  id: string;
  rootPath: string;
  role: string;
  folderIds: string[];
  directoryIds: Record<string, string>;
  directories: Record<string, ArchiveFileEntry[]>;
}

interface SnapDirectoryEntry {
  type: 'directory' | 'file';
  name: string;
  path?: string;
  directory_id?: string;
  item_id?: number;
}

interface SnapDirectoriesPayload {
  version: string;
  directories: Record<string, SnapDirectoryEntry[]>;
}

interface ArchiveManifest {
  format: string;
  version: number;
  exportedAt: string;
  serviceAccountEmail: string;
  sources: ArchiveSource[];
}

interface ExtensionResult {
  ok: true;
  dryRun: boolean;
  output: string;
  shareCount: number;
  physicalFolderCount: number;
  fileCount: number;
  totalBytes: number;
  warnings: string[];
  shares?: Array<{
    name: string;
    physicalFolderCount: number;
    fileCount: number;
    totalBytes: number;
  }>;
}

interface ProgressRecord {
  ts: number;
  event: string;
  step: string;
  phase: string;
  dryRun: boolean;
  completed: number;
  total: number;
  failed: number;
  elapsedMs: number;
  idleMs: number;
  heartbeat?: true;
}

const PROGRESS_BASE_KEYS = [
  'completed',
  'dryRun',
  'elapsedMs',
  'event',
  'failed',
  'idleMs',
  'phase',
  'step',
  'total',
  'ts',
];

function copyExtension(homeDir: string): void {
  fs.cpSync(EXTENSION_SRC, path.join(homeDir, 'extensions', 'monochrome-export'), {
    recursive: true,
  });
}

function copySnapExtension(homeDir: string): void {
  fs.cpSync(SNAP_EXTENSION_SRC, path.join(homeDir, 'extensions', 'snap-export'), {
    recursive: true,
  });
}

async function readSnapDirectoriesJson(zipPath: string): Promise<SnapDirectoriesPayload> {
  const buf = fs.readFileSync(zipPath);
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  try {
    for await (const entry of zipfile.eachEntry()) {
      if (entry.fileName.endsWith('directories.json')) {
        const stream = await zipfile.openReadStreamPromise(entry);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as SnapDirectoriesPayload;
      }
    }
  } finally {
    zipfile.close();
  }
  throw new Error(`directories.json not found in ${zipPath}`);
}

function extractSnapFileIds(payload: SnapDirectoriesPayload): Map<string, { directoryId: string; itemId: number }> {
  const dirIds = new Map<string, string>([['', '']]);
  for (const items of Object.values(payload.directories)) {
    for (const item of items) {
      if (item.type === 'directory' && item.path && item.path !== '..' && item.directory_id) {
        dirIds.set(item.path.replace(/\\/g, '/'), item.directory_id);
      }
    }
  }
  const files = new Map<string, { directoryId: string; itemId: number }>();
  for (const [rawDir, items] of Object.entries(payload.directories)) {
    const relDir = rawDir === '.' ? '' : rawDir.replace(/\\/g, '/');
    const directoryId = dirIds.get(relDir);
    assert.notEqual(directoryId, undefined, `Missing snap directory_id for "${relDir}"`);
    for (const item of items) {
      if (item.type === 'file') {
        assert.equal(typeof item.item_id, 'number');
        const key = relDir ? `${relDir}/${item.name}` : item.name;
        files.set(key, { directoryId: directoryId!, itemId: item.item_id! });
      }
    }
  }
  return files;
}

function extractManifestFileIds(source: ArchiveSource): Map<string, { directoryId: string; itemId: number }> {
  assert.deepEqual(Object.keys(source.directoryIds).sort(), Object.keys(source.directories).sort());
  const files = new Map<string, { directoryId: string; itemId: number }>();
  for (const [relDir, items] of Object.entries(source.directories)) {
    const directoryId = source.directoryIds[relDir];
    assert.equal(typeof directoryId, 'string');
    for (const item of items) {
      assert.equal(Number.isSafeInteger(item.itemId) && item.itemId >= 1, true);
      const key = relDir ? `${relDir}/${item.name}` : item.name;
      files.set(key, { directoryId, itemId: item.itemId });
    }
  }
  return files;
}

function assertNoPooledEmails(text: string, label: string): void {
  assert.equal(text.includes(ACC_A_EMAIL), false, `${label} leaked ${ACC_A_EMAIL}`);
  assert.equal(text.includes(ACC_B_EMAIL), false, `${label} leaked ${ACC_B_EMAIL}`);
}

function assertValidProgressRecords(records: unknown[]): ProgressRecord[] {
  assert.ok(records.length > 0, 'Expected at least one progress record on stderr');
  const typed: ProgressRecord[] = [];
  for (const raw of records) {
    assert.ok(raw && typeof raw === 'object' && !Array.isArray(raw));
    const rec = raw as Record<string, unknown>;
    const keys = Object.keys(rec).filter((k) => k !== 'heartbeat').sort();
    assert.deepEqual(keys, PROGRESS_BASE_KEYS);
    if ('heartbeat' in rec) {
      assert.equal(rec.heartbeat, true);
    }
    assert.equal(rec.event, 'folder_editor_progress');
    assert.ok(rec.step === 'preview' || rec.step === 'grant');
    assert.ok(rec.phase === 'verifying' || rec.phase === 'granting');
    assert.equal(typeof rec.dryRun, 'boolean');
    for (const field of ['ts', 'completed', 'total', 'failed', 'elapsedMs', 'idleMs'] as const) {
      const value = rec[field];
      assert.equal(typeof value, 'number');
      assert.equal(Number.isSafeInteger(value) && (value as number) >= 0, true);
    }
    assert.ok((rec.completed as number) <= (rec.total as number));
    assert.ok((rec.failed as number) <= (rec.completed as number));
    typed.push(raw as ProgressRecord);
  }
  return typed;
}

describe('monochrome-export extension, Editor grants, and Seam B deliverable contract', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let stopOutboxWorker: typeof import('../../src/server/drive/outbox/worker.js').stopOutboxWorker;
  let hasPython = false;
  const extraDirs: string[] = [];

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    extraDirs.push(dir);
    return dir;
  }

  before(async () => {
    hasPython = probePythonInterpreter() !== null;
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
    copyExtension(env.homeDir);
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
    for (const dir of extraDirs) {
      await removeTempDir(dir);
    }
  });

  function ensurePool(poolId: number, name: string, slug: string): void {
    env.sqlite
      .prepare(
        `INSERT OR IGNORE INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(poolId, name, slug, poolId, name, FIXED_TS_SEC, FIXED_TS_SEC);
  }

  function seedAccount(
    accountId: string,
    email: string,
    poolId = 1
  ): { handle: FakeDriveAccountHandle; poolRootId: string } {
    const handle = fakeDrive.addAccount({ accountId, email, quotaLimitBytes: QUOTA_15GB });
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
    const poolRootId = fakeDrive.seedFolder(handle.email, {
      name: `_pool-${poolId}`,
      parents: [handle.rootFolderId],
      capabilities: { canShare: true },
    }).id;
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, QUOTA_15GB, poolRootId);
    return { handle, poolRootId };
  }

  function seedFolder(
    accountId: string,
    seeded: { handle: FakeDriveAccountHandle; poolRootId: string },
    poolId: number,
    segments: string[]
  ): string {
    let parentId = seeded.poolRootId;
    let currentPath = '';
    let parentRowId: string | null = null;
    for (const seg of segments) {
      currentPath = `${currentPath}/${seg}`;
      const rowId = `${poolId}:${currentPath}`;
      env.sqlite
        .prepare(
          `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(rowId, poolId, currentPath, seg, parentRowId, FIXED_TS_SEC, FIXED_TS_SEC);
      parentRowId = rowId;
      const existing = env.sqlite
        .prepare(
          `SELECT drive_folder_id FROM drive_folder_paths
           WHERE account_id = ? AND root_folder_id = ? AND virtual_path = ? LIMIT 1`
        )
        .pluck()
        .get(accountId, seeded.poolRootId, currentPath) as string | undefined;
      if (existing) {
        parentId = existing;
        continue;
      }
      const created = fakeDrive.seedFolder(seeded.handle.email, {
        name: seg,
        parents: [parentId],
        capabilities: { canShare: true },
      });
      env.sqlite
        .prepare(
          `INSERT INTO drive_folder_paths (account_id, root_folder_id, drive_folder_id, virtual_path)
           VALUES (?, ?, ?, ?)`
        )
        .run(accountId, seeded.poolRootId, created.id, currentPath);
      parentId = created.id;
    }
    return parentId;
  }

  function seedCatalogFile(input: {
    id: string;
    poolId: number;
    accountId: string;
    virtualPath: string;
    name: string;
    sizeBytes: number;
    mimeType: string;
    driveFileId: string;
    folderId: string | null;
    isTrashed?: number;
    updatedAt?: number;
  }): void {
    const ts = input.updatedAt ?? FIXED_TS_SEC;
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.poolId,
        input.virtualPath,
        input.name,
        input.sizeBytes,
        input.mimeType,
        input.accountId,
        input.driveFileId,
        input.folderId,
        input.isTrashed ?? 0,
        ts,
        ts
      );
  }

  function permCreateRequests() {
    return fakeDrive.getRequests({ method: 'POST' }).filter((req) =>
      /^\/drive\/v3\/files\/[^/]+\/permissions$/.test(req.path)
    );
  }

  function extEnv() {
    return {
      homeDir: env.homeDir,
      driveEndpoint: fakeDrive.url,
      driveRetryScale: '0.001',
      timeoutMs: 60_000,
    };
  }

  it('discovers monochrome-export via ext list and prints --help without creating tsubasa.db', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const freshHome = allocTempDir('tsubasa-monochrome-help-');
    copyExtension(freshHome);

    const listRes = await runCli(['ext', 'list', '--json'], { homeDir: freshHome });
    const listDoc = assertJsonCliContract<{
      extensions: Array<{ name: string; runtime: string }>;
      invalid: unknown[];
    }>(listRes, { expectExitCode: 0 }).stdoutJson!;
    assert.equal(listDoc.invalid.length, 0);
    assert.ok(listDoc.extensions.some((ext) => ext.name === 'monochrome-export' && ext.runtime === 'python'));

    const helpRes = await runCli(['ext', 'monochrome-export', '--help'], { homeDir: freshHome });
    assert.equal(helpRes.exitCode, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /usage: tsubasa ext monochrome-export\b/);
    assert.match(helpRes.stdout, /--pool-dir/);
    assert.match(helpRes.stdout, /--account-dir/);
    assert.match(helpRes.stdout, /--yes/);
    const normalizedHelp = helpRes.stdout.replace(/\s+/g, ' ');
    assert.match(normalizedHelp, /--pool-dir archive "\/Pictures" "photos"/);
    assert.match(normalizedHelp, /Service account client_email from the bot key/);
    assert.match(normalizedHelp, /Output manifest path \(default: monochrome-drive-\s*archive\.json\)/);
    assert.match(normalizedHelp, /Emit JSON result on stdout and NDJSON progress on stderr/);
    assert.match(normalizedHelp, /MSYS_NO_PATHCONV=1/);
    assert.equal(fs.existsSync(path.join(freshHome, 'data', 'tsubasa.db')), false);
  });

  it('validates --yes confirmation, flag conflicts, reserved names, colons, root NAME, and drive-letter paths before mutation', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    seedFolder('acc-a', accA, 1, ['Pictures']);

    const missingYes = await runCli(
      ['ext', 'monochrome-export', '--pool-dir', 'pool-1', '/Pictures', '--service-account-email', BOT_EMAIL, '--json'],
      extEnv()
    );
    const missingYesErr = assertJsonCliContract(missingYes, { expectExitCode: 2 }).errorEnvelope!.error;
    assert.equal(missingYesErr.code, 'CONFIRMATION_REQUIRED');
    assert.match(missingYesErr.hint ?? '', /--dry-run/);
    assert.match(missingYesErr.hint ?? '', /--yes/);
    assert.equal(permCreateRequests().length, 0);

    const conflictFlags = await runCli(
      ['ext', 'monochrome-export', '--pool-dir', 'pool-1', '/Pictures', '--service-account-email', BOT_EMAIL, '--dry-run', '--yes', '--json'],
      extEnv()
    );
    assert.equal(assertJsonCliContract(conflictFlags, { expectExitCode: 2 }).errorEnvelope?.error.code, 'VALIDATION_ERROR');

    const rootNoName = await runCli(
      ['ext', 'monochrome-export', '--pool-dir', 'pool-1', '/', '--service-account-email', BOT_EMAIL, '--dry-run', '--json'],
      extEnv()
    );
    const rootErr = assertJsonCliContract(rootNoName, { expectExitCode: 2 }).errorEnvelope!.error;
    assert.equal(rootErr.code, 'VALIDATION_ERROR');
    assert.match(rootErr.message, /requires an explicit NAME/);

    for (const badName of ['drive', 'Drive', 'path', 'PATH', 'a:b', 'a/b', '..']) {
      const res = await runCli(
        ['ext', 'monochrome-export', '--pool-dir', 'pool-1', '/Pictures', badName, '--service-account-email', BOT_EMAIL, '--dry-run', '--json'],
        extEnv()
      );
      const err = assertJsonCliContract(res, { expectExitCode: 2 }).errorEnvelope!.error;
      assert.equal(err.code, 'VALIDATION_ERROR');
      assert.ok(err.message.includes(badName));
    }

    for (const winPath of ['C:/Pictures', 'C:\\Pictures']) {
      const res = await runCli(
        ['ext', 'monochrome-export', '--pool-dir', 'pool-1', winPath, '--service-account-email', BOT_EMAIL, '--dry-run', '--json'],
        extEnv()
      );
      const err = assertJsonCliContract(res, { expectExitCode: 2 }).errorEnvelope!.error;
      assert.equal(err.code, 'VALIDATION_ERROR');
      assert.match(err.hint ?? '', /MSYS_NO_PATHCONV=1/);
    }

    const dupName = await runCli(
      [
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/Pictures', 'Pics',
        '--account-dir', 'acc-a', '/Pictures', 'pics',
        '--service-account-email', BOT_EMAIL,
        '--dry-run',
        '--json',
      ],
      extEnv()
    );
    const dupErr = assertJsonCliContract(dupName, { expectExitCode: 4 }).errorEnvelope!.error;
    assert.equal(dupErr.code, 'NAME_CONFLICT');
    assert.match(dupErr.message, /'pics'/);
    assert.match(dupErr.message, /'Pics'/);
    assert.equal(permCreateRequests().length, 0);
  });

  it('previews with --dry-run, grants Editor access with --yes, emits compact Seam B manifest, and reuses existing grants on rerun', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    ensurePool(2, 'Archive 2', 'archive-2');
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 2);
    const picA = seedFolder('acc-a', accA, 1, ['Pictures', 'Scans']);
    seedFolder('acc-a', accA, 1, ['EmptyDir']);
    const extrasB = seedFolder('acc-b', accB, 2, ['Extras']);

    seedCatalogFile({
      id: 'f-root',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/root.jpg',
      name: 'root.jpg',
      sizeBytes: 1234,
      mimeType: 'image/jpeg',
      driveFileId: 'driveRootFile1',
      folderId: null,
    });
    seedCatalogFile({
      id: 'f-scan-b',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Pictures/Scans/b.png',
      name: 'b.png',
      sizeBytes: 2048,
      mimeType: 'image/png',
      driveFileId: 'driveScanB',
      folderId: '1:/Pictures/Scans',
    });
    seedCatalogFile({
      id: 'f-scan-a',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Pictures/Scans/a.jpg',
      name: 'a.jpg',
      sizeBytes: 512,
      mimeType: 'image/jpeg',
      driveFileId: 'driveScanA',
      folderId: '1:/Pictures/Scans',
    });
    seedCatalogFile({
      id: 'f-trashed',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Pictures/Scans/deleted.jpg',
      name: 'deleted.jpg',
      sizeBytes: 9999,
      mimeType: 'image/jpeg',
      driveFileId: 'driveTrashed1',
      folderId: '1:/Pictures/Scans',
      isTrashed: 1,
    });
    seedCatalogFile({
      id: 'f-extra',
      poolId: 2,
      accountId: 'acc-b',
      virtualPath: '/Extras/clip.mp4',
      name: 'clip.mp4',
      sizeBytes: 4096,
      mimeType: 'video/mp4',
      driveFileId: 'driveExtra1',
      folderId: '2:/Extras',
    });

    const outDir = allocTempDir('tsubasa-monochrome-out-');
    const outPath = path.join(outDir, 'monochrome-drive-archive.json');

    const dryRes = await runCli(
      [
        '--show-emails',
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/', 'g',
        '--account-dir', 'acc-b', '/Extras', 'Extras',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--dry-run',
        '--json',
      ],
      extEnv()
    );
    assert.equal(dryRes.exitCode, 0, dryRes.stderr);
    const dryProgress = assertValidProgressRecords(parseNdjsonLines(dryRes.stderr));
    assert.ok(dryProgress.every((rec) => rec.step === 'preview' && rec.dryRun === true));
    const dryJson = JSON.parse(dryRes.stdout) as ExtensionResult;
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.shareCount, 2);
    assert.equal(dryJson.physicalFolderCount, 2);
    assert.equal(dryJson.fileCount, 4);
    assert.equal(dryJson.totalBytes, 1234 + 2048 + 512 + 4096);
    assert.deepEqual(dryJson.warnings, ['POOL_ROOT', 'WHOLE_DRIVE_FOLDER']);
    assert.deepEqual(dryJson.shares, [
      { name: 'g', physicalFolderCount: 1, fileCount: 3, totalBytes: 1234 + 2048 + 512 },
      { name: 'Extras', physicalFolderCount: 1, fileCount: 1, totalBytes: 4096 },
    ]);
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(permCreateRequests().length, 0);
    assertNoPooledEmails(dryRes.stdout + dryRes.stderr, 'dry-run json');
    assert.ok(picA);

    const liveRes = await runCli(
      [
        '--show-emails',
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/', 'g',
        '--account-dir', 'acc-b', '/Extras', 'Extras',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(liveRes.exitCode, 0, liveRes.stderr);
    const liveProgress = assertValidProgressRecords(parseNdjsonLines(liveRes.stderr));
    assert.ok(liveProgress.some((rec) => rec.step === 'preview' && rec.phase === 'verifying'));
    assert.ok(liveProgress.some((rec) => rec.step === 'grant' && rec.phase === 'granting'));
    const liveJson = JSON.parse(liveRes.stdout) as ExtensionResult;
    assert.equal(liveJson.dryRun, false);
    assert.equal(liveJson.fileCount, 4);
    assert.equal('shares' in liveJson, false);
    assertNoPooledEmails(liveRes.stdout + liveRes.stderr, 'live json');

    const creates = permCreateRequests();
    assert.equal(creates.length, 2);
    for (const req of creates) {
      assert.equal(req.query.sendNotificationEmail, 'false');
      assert.ok(req.body);
      const body = JSON.parse(req.body) as { type: string; role: string; emailAddress: string };
      assert.deepEqual(body, { type: 'user', role: 'writer', emailAddress: BOT_EMAIL });
    }

    const raw = fs.readFileSync(outPath, 'utf8');
    assert.equal(raw.includes('\n'), false);
    assertNoPooledEmails(raw, 'manifest');
    assert.equal(raw.includes('acc-a'), false);
    assert.equal(raw.includes('acc-b'), false);
    assert.equal(raw.includes('accountRef'), false);
    assert.equal(raw.includes('poolId'), false);
    assert.equal(raw.includes('poolSlug'), false);

    const manifest = JSON.parse(raw) as ArchiveManifest;
    assert.equal(manifest.format, 'miss-monochrome-archive');
    assert.equal(manifest.version, 2);
    assert.match(manifest.exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(manifest.serviceAccountEmail, BOT_EMAIL);
    assert.deepEqual(manifest.sources, [
      {
        id: 'Extras',
        rootPath: '/Extras',
        role: 'writer',
        folderIds: [extrasB],
        directoryIds: {
          '': '',
        },
        directories: {
          '': [
            {
              id: 'driveExtra1',
              name: 'clip.mp4',
              sizeBytes: 4096,
              mimeType: 'video/mp4',
              updatedAtMs: FIXED_TS_SEC * 1000,
              itemId: 1,
            },
          ],
        },
      },
      {
        id: 'g',
        rootPath: '/',
        role: 'writer',
        folderIds: [accA.poolRootId],
        directoryIds: {
          '': '',
          'Pictures/Scans': 'a2b1',
        },
        directories: {
          '': [
            {
              id: 'driveRootFile1',
              name: 'root.jpg',
              sizeBytes: 1234,
              mimeType: 'image/jpeg',
              updatedAtMs: FIXED_TS_SEC * 1000,
              itemId: 1,
            },
          ],
          'Pictures/Scans': [
            {
              id: 'driveScanA',
              name: 'a.jpg',
              sizeBytes: 512,
              mimeType: 'image/jpeg',
              updatedAtMs: FIXED_TS_SEC * 1000,
              itemId: 1,
            },
            {
              id: 'driveScanB',
              name: 'b.png',
              sizeBytes: 2048,
              mimeType: 'image/png',
              updatedAtMs: FIXED_TS_SEC * 1000,
              itemId: 2,
            },
          ],
        },
      },
    ]);

    const noOverwrite = await runCli(
      [
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/', 'g',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(assertJsonCliContract(noOverwrite, { expectExitCode: 4 }).errorEnvelope?.error.code, 'OUTPUT_EXISTS');

    const createsBeforeRerun = permCreateRequests().length;
    const rerunRes = await runCli(
      [
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/', 'g',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--force',
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(rerunRes.exitCode, 0, rerunRes.stderr);
    assert.equal(permCreateRequests().length, createsBeforeRerun);
  });

  it('rejects ROLE_CONFLICT on existing reader, preserves output on PARTIAL_GRANT, handles EMPTY_SELECTION, single empty warning, and overlap', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const emptyDir = seedFolder('acc-a', accA, 1, ['Empty']);
    const picsDir = seedFolder('acc-a', accA, 1, ['Pics']);
    const nestedDir = seedFolder('acc-a', accA, 1, ['Pics', 'Nested']);
    const musicDir = seedFolder('acc-b', accB, 1, ['Music']);

    const outDir = allocTempDir('tsubasa-monochrome-fail-');
    const outPath = path.join(outDir, 'archive.json');

    const emptyAll = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/Empty', 'Empty',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(assertJsonCliContract(emptyAll, { expectExitCode: 4 }).errorEnvelope?.error.code, 'EMPTY_SELECTION');
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(permCreateRequests().length, 0);

    seedCatalogFile({
      id: 'f-pic',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Pics/one.jpg',
      name: 'one.jpg',
      sizeBytes: 100,
      mimeType: 'image/jpeg',
      driveFileId: 'drivePic1',
      folderId: '1:/Pics',
    });
    seedCatalogFile({
      id: 'f-mus',
      poolId: 1,
      accountId: 'acc-b',
      virtualPath: '/Music/song.mp3',
      name: 'song.mp3',
      sizeBytes: 200,
      mimeType: 'audio/mpeg',
      driveFileId: 'driveMus1',
      folderId: '1:/Music',
    });

    const overlap = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/Pics', 'Pics',
        '--account-dir', 'acc-a', '/Pics/Nested', 'Nested',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--dry-run',
        '--json',
      ],
      extEnv()
    );
    assert.equal(assertJsonCliContract(overlap, { expectExitCode: 4 }).errorEnvelope?.error.code, 'OVERLAPPING_TARGETS');
    assert.ok(nestedDir);

    fakeDrive.grantPermission(accA.handle.email, picsDir, {
      type: 'user',
      role: 'reader',
      emailAddress: BOT_EMAIL,
    });
    const roleConflict = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/Pics', 'Pics',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(assertJsonCliContract(roleConflict, { expectExitCode: 4 }).errorEnvelope?.error.code, 'ROLE_CONFLICT');
    assert.equal(fs.existsSync(outPath), false);

    const sentinel = '{"sentinel":true}';
    fs.writeFileSync(outPath, sentinel, 'utf8');
    const fault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${musicDir}/permissions`,
      status: 403,
      reason: 'forbidden',
      message: 'denied',
    });
    try {
      const partial = await runCli(
        [
          'ext', 'monochrome-export',
          '--account-dir', 'acc-a', '/Pics', 'Pics',
          '--account-dir', 'acc-b', '/Music', 'Music',
          '--service-account-email', OTHER_BOT_EMAIL,
          '-o', outPath,
          '--force',
          '--yes',
          '--json',
        ],
        extEnv()
      );
      assertJsonCliContract(partial, { expectExitCode: 5 });
      assert.equal(fs.readFileSync(outPath, 'utf8'), sentinel);
      assert.ok(emptyDir);
    } finally {
      fakeDrive.removeFault(fault);
    }

    const partialEmpty = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/Empty', 'EmptyDir',
        '--account-dir', 'acc-a', '/Pics', 'Pics',
        '--service-account-email', OTHER_BOT_EMAIL,
        '-o', path.join(outDir, 'with-warning.json'),
        '--dry-run',
        '--json',
      ],
      extEnv()
    );
    assert.equal(partialEmpty.exitCode, 0, partialEmpty.stderr);
    assertValidProgressRecords(parseNdjsonLines(partialEmpty.stderr));
    const partialEmptyJson = JSON.parse(partialEmpty.stdout) as ExtensionResult;
    assert.ok(partialEmptyJson.warnings.includes('EMPTY_SOURCE'));
    assert.equal(partialEmptyJson.shares?.find((s) => s.name === 'EmptyDir')?.fileCount, 0);

    const partialEmptyText = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/Empty', 'EmptyDir',
        '--account-dir', 'acc-a', '/Pics', 'Pics',
        '--service-account-email', OTHER_BOT_EMAIL,
        '-o', path.join(outDir, 'with-warning.json'),
        '--dry-run',
      ],
      extEnv()
    );
    assert.equal(partialEmptyText.exitCode, 0, partialEmptyText.stderr);
    const stderrWarnings = partialEmptyText.stderr.match(/Warning: 'EmptyDir' matched 0 active files\./g) ?? [];
    assert.equal(stderrWarnings.length, 1);
    assert.equal(partialEmptyText.stdout.includes('Warning:'), false);
    assert.match(partialEmptyText.stdout, /EmptyDir: 0 files across 1 Drive folder \(0 B\)/);
    assert.match(partialEmptyText.stdout, /Pics: 1 file across 1 Drive folder \(100 B\)/);
    assert.match(partialEmptyText.stdout, /Preview: 2 sources, 1 file \(100 B\), 2 Drive folders\./);
    assert.match(partialEmptyText.stdout, /Re-run with --yes to grant Editor access and write /);

    const missingYesText = await runCli(
      ['ext', 'monochrome-export', '--account-dir', 'acc-a', '/Pics', 'Pics', '--service-account-email', OTHER_BOT_EMAIL],
      extEnv()
    );
    assert.equal(missingYesText.exitCode, 2);
    assert.match(missingYesText.stderr, /^\[CONFIRMATION_REQUIRED\]/m);

    const lockPath = resolveWriterLockPath(env.homeDir);
    const holder = acquireWriterLock({ lockPath, command: 'existing-holder' });
    try {
      const dryLocked = await runCli(
        [
          'ext', 'monochrome-export',
          '--account-dir', 'acc-a', '/Pics', 'Pics',
          '--service-account-email', OTHER_BOT_EMAIL,
          '-o', path.join(outDir, 'locked.json'),
          '--dry-run',
          '--json',
        ],
        extEnv()
      );
      assert.equal(dryLocked.exitCode, 0, dryLocked.stderr);

      const liveLocked = await runCli(
        [
          'ext', 'monochrome-export',
          '--account-dir', 'acc-a', '/Pics', 'Pics',
          '--service-account-email', OTHER_BOT_EMAIL,
          '-o', path.join(outDir, 'locked.json'),
          '--yes',
          '--json',
        ],
        extEnv()
      );
      assert.equal(assertJsonCliContract(liveLocked, { expectExitCode: 4 }).errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
    } finally {
      holder.release();
    }
  });

  it('matches snap-export directory_id and item_id exactly for pool-dir and account-dir exports', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    copySnapExtension(env.homeDir);
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);

    seedFolder('acc-a', accA, 1, ['00_Empty']);
    seedFolder('acc-a', accA, 1, ['Alpha', 'Sub', 'Deep']);
    seedFolder('acc-b', accB, 1, ['alpha']);
    seedFolder('acc-a', accA, 1, ['日本語']);
    seedFolder('acc-b', accB, 1, ['Zebra']);

    seedCatalogFile({
      id: 'p-root-z',
      poolId: 1,
      accountId: 'acc-b',
      virtualPath: '/root-z.jpg',
      name: 'root-z.jpg',
      sizeBytes: 20,
      mimeType: 'image/jpeg',
      driveFileId: 'driveRootZ',
      folderId: null,
    });
    seedCatalogFile({
      id: 'p-root-a',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/root-a.jpg',
      name: 'root-a.jpg',
      sizeBytes: 10,
      mimeType: 'image/jpeg',
      driveFileId: 'driveRootA',
      folderId: null,
    });
    seedCatalogFile({
      id: 'p-deep-1',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Alpha/Sub/Deep/nested.png',
      name: 'nested.png',
      sizeBytes: 30,
      mimeType: 'image/png',
      driveFileId: 'driveDeep1',
      folderId: '1:/Alpha/Sub/Deep',
    });
    seedCatalogFile({
      id: 'p-deep-trashed',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/Alpha/Sub/Deep/gone.png',
      name: 'gone.png',
      sizeBytes: 40,
      mimeType: 'image/png',
      driveFileId: 'driveDeepTrashed',
      folderId: '1:/Alpha/Sub/Deep',
      isTrashed: 1,
    });
    seedCatalogFile({
      id: 'p-lower-alpha',
      poolId: 1,
      accountId: 'acc-b',
      virtualPath: '/alpha/lower.jpg',
      name: 'lower.jpg',
      sizeBytes: 50,
      mimeType: 'image/jpeg',
      driveFileId: 'driveLowerAlpha',
      folderId: '1:/alpha',
    });
    seedCatalogFile({
      id: 'p-cjk-emoji',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/日本語/🎵 曲.flac',
      name: '🎵 曲.flac',
      sizeBytes: 60,
      mimeType: 'audio/flac',
      driveFileId: 'driveCjkEmoji',
      folderId: '1:/日本語',
    });
    seedCatalogFile({
      id: 'p-cjk-flower',
      poolId: 1,
      accountId: 'acc-a',
      virtualPath: '/日本語/🌸.png',
      name: '🌸.png',
      sizeBytes: 70,
      mimeType: 'image/png',
      driveFileId: 'driveCjkFlower',
      folderId: '1:/日本語',
    });
    seedCatalogFile({
      id: 'p-zebra',
      poolId: 1,
      accountId: 'acc-b',
      virtualPath: '/Zebra/track.mp3',
      name: 'track.mp3',
      sizeBytes: 80,
      mimeType: 'audio/mpeg',
      driveFileId: 'driveZebra',
      folderId: '1:/Zebra',
    });

    const outDir = allocTempDir('tsubasa-monochrome-parity-');
    const snapPoolZip = path.join(outDir, 'snap-pool.zip');
    const snapAccZip = path.join(outDir, 'snap-acc-a.zip');
    const monoPoolJson = path.join(outDir, 'mono-pool.json');
    const monoAccJson = path.join(outDir, 'mono-acc-a.json');

    const snapPoolRes = await runCli(
      ['ext', 'snap-export', '--pool', 'pool-1', '--variant', 'multi-page_json', '-o', snapPoolZip, '--json'],
      extEnv()
    );
    assert.equal(snapPoolRes.exitCode, 0, snapPoolRes.stderr);

    const monoPoolRes = await runCli(
      [
        'ext', 'monochrome-export',
        '--pool-dir', 'pool-1', '/', 'g',
        '--service-account-email', BOT_EMAIL,
        '-o', monoPoolJson,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(monoPoolRes.exitCode, 0, monoPoolRes.stderr);

    const poolManifest = JSON.parse(fs.readFileSync(monoPoolJson, 'utf8')) as ArchiveManifest;
    assert.equal(poolManifest.version, 2);
    const poolSource = poolManifest.sources[0];
    assert.equal('00_Empty' in poolSource.directories, false);
    assert.equal('00_Empty' in poolSource.directoryIds, false);
    assert.equal(poolSource.directoryIds[''], '');
    assert.equal(poolSource.directoryIds['Alpha/Sub/Deep'], 'a2b1c1');

    const snapPoolIds = extractSnapFileIds(await readSnapDirectoriesJson(snapPoolZip));
    const monoPoolIds = extractManifestFileIds(poolSource);
    assert.deepEqual(monoPoolIds, snapPoolIds);

    const snapAccRes = await runCli(
      ['ext', 'snap-export', '--pool', 'pool-1', '--include-account', 'acc-a', '--variant', 'multi-page_json', '-o', snapAccZip, '--json'],
      extEnv()
    );
    assert.equal(snapAccRes.exitCode, 0, snapAccRes.stderr);

    const monoAccRes = await runCli(
      [
        'ext', 'monochrome-export',
        '--account-dir', 'acc-a', '/', 'g',
        '--service-account-email', BOT_EMAIL,
        '-o', monoAccJson,
        '--yes',
        '--json',
      ],
      extEnv()
    );
    assert.equal(monoAccRes.exitCode, 0, monoAccRes.stderr);

    const accManifest = JSON.parse(fs.readFileSync(monoAccJson, 'utf8')) as ArchiveManifest;
    const accSource = accManifest.sources[0];
    assert.equal(accSource.directoryIds['Alpha/Sub/Deep'], 'a1b1c1');

    const snapAccIds = extractSnapFileIds(await readSnapDirectoriesJson(snapAccZip));
    const monoAccIds = extractManifestFileIds(accSource);
    assert.deepEqual(monoAccIds, snapAccIds);
  });
});
