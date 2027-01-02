import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { probePythonInterpreter } from '../../src/cli/lib/extensions.js';
import { acquireWriterLock } from '../../src/server/lock.js';
import { resolveWriterLockPath } from '../../src/server/paths.js';
import {
  REPO_ROOT_DIR,
  assertJsonCliContract,
  parseNdjsonLines,
  runCli,
  spawnCli,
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

const EXTENSION_SRC = path.join(REPO_ROOT_DIR, 'extensions', 'nicotine-export');
const NICOTINE_REPO_DIR = path.resolve(REPO_ROOT_DIR, '..', 'Nicotine+ Cloud');
const MSYS2_PYTHON = 'C:\\tools\\msys64\\ucrt64\\bin\\python3.exe';
const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const BOT_EMAIL = 'nicotine-bot@example-proj.iam.gserviceaccount.com';
const OTHER_BOT_EMAIL = 'wrong-bot@example-proj.iam.gserviceaccount.com';
const ACC_A_EMAIL = 'alpha-pooled-secret@example.com';
const ACC_B_EMAIL = 'beta-pooled-secret@example.com';

interface ExtensionResult {
  ok: true;
  dryRun: boolean;
  output: string;
  shareCount: number;
  physicalFolderCount: number;
  warnings: string[];
  shares?: Array<{ virtualName: string; visibility: string; physicalFolderCount: number }>;
}

interface ManifestPayload {
  format: string;
  version: number;
  serviceAccountEmail: string;
  shares: Array<{
    virtualName: string;
    visibility: string;
    folderIds: string[];
  }>;
}

function copyExtension(homeDir: string): void {
  fs.cpSync(EXTENSION_SRC, path.join(homeDir, 'extensions', 'nicotine-export'), {
    recursive: true,
  });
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
    assert.equal(rec.event, 'folder_viewer_progress');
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

function assertNoPooledEmails(text: string, label: string): void {
  assert.equal(text.includes(ACC_A_EMAIL), false, `${label} leaked ${ACC_A_EMAIL}`);
  assert.equal(text.includes(ACC_B_EMAIL), false, `${label} leaked ${ACC_B_EMAIL}`);
}

describe('nicotine-export extension, CLI parity, writer lock, privacy, and cross-repo interop', () => {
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

  function seedAccount(accountId: string, email: string, poolId = 1): { handle: FakeDriveAccountHandle; poolRootId: string } {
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
          `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(rowId, poolId, currentPath, seg, parentRowId);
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

  function permCreateRequests() {
    return fakeDrive.getRequests({ method: 'POST' }).filter((req) =>
      /^\/drive\/v3\/files\/[^/]+\/permissions$/.test(req.path)
    );
  }

  it('prints --help without creating data/tsubasa.db', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const freshHome = allocTempDir('tsubasa-nicotine-help-');
    copyExtension(freshHome);
    const res = await runCli(['ext', 'nicotine-export', '--help'], { homeDir: freshHome, mode: 'tsx' });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /usage: tsubasa ext nicotine-export\b/);
    assert.match(res.stdout, /--pool-dir/);
    assert.match(res.stdout, /--account-dir/);
    assert.match(res.stdout, /MSYS_NO_PATHCONV=1/);
    assert.equal(fs.existsSync(path.join(freshHome, 'data', 'tsubasa.db')), false);
  });

  it('matches HTTP and standalone --local planKey, respects writer lock for live vs dry-run, and redacts emails even with --show-emails', async () => {
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    seedFolder('acc-a', accA, 1, ['Music']);
    seedFolder('acc-b', accB, 1, ['Music']);
    const payload = JSON.stringify({
      serviceAccountEmail: BOT_EMAIL,
      targets: [{ pool: 'pool-1', path: '/Music' }],
    });

    const server = await env.startServer();
    let httpPlanKey = '';
    try {
      const httpRes = await runCli(
        ['--server', server.url, '--show-emails', 'share', 'grant-viewer', '--stdin', '--json', '--dry-run'],
        { homeDir: env.homeDir, mode: 'tsx', stdin: payload }
      );
      const httpCheck = assertJsonCliContract<{ planKey: string; dryRun: boolean }>(httpRes, { expectExitCode: 0 });
      httpPlanKey = httpCheck.stdoutJson!.planKey;
      assertNoPooledEmails(httpRes.stdout + httpRes.stderr, 'http --show-emails');
    } finally {
      await server.close();
    }

    const localRes = await runCli(
      ['--local', '--show-emails', 'share', 'grant-viewer', '--stdin', '--json', '--dry-run'],
      {
        homeDir: env.homeDir,
        mode: 'tsx',
        stdin: payload,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.001',
      }
    );
    const localCheck = assertJsonCliContract<{ planKey: string; dryRun: boolean }>(localRes, { expectExitCode: 0 });
    assert.equal(localCheck.stdoutJson?.planKey, httpPlanKey);
    assertNoPooledEmails(localRes.stdout + localRes.stderr, 'local --show-emails');

    const lockPath = resolveWriterLockPath(env.homeDir);
    const holder = acquireWriterLock({ lockPath, command: 'existing-holder' });
    try {
      const dryLocked = await runCli(
        ['--local', 'share', 'grant-viewer', '--stdin', '--json', '--dry-run'],
        {
          homeDir: env.homeDir,
          mode: 'tsx',
          stdin: payload,
          driveEndpoint: fakeDrive.url,
          driveRetryScale: '0.001',
        }
      );
      assertJsonCliContract(dryLocked, { expectExitCode: 0 });

      const liveLocked = await runCli(
        ['--local', 'share', 'grant-viewer', '--stdin', '--json', '--yes'],
        {
          homeDir: env.homeDir,
          mode: 'tsx',
          stdin: payload,
          driveEndpoint: fakeDrive.url,
          driveRetryScale: '0.001',
        }
      );
      const blocked = assertJsonCliContract(liveLocked, { expectExitCode: 4 });
      assert.equal(blocked.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
      assertNoPooledEmails(fs.readFileSync(lockPath, 'utf8'), 'writer.lock');
      assert.equal(permCreateRequests().length, 0);
    } finally {
      holder.release();
    }
  });

  it('validates arity, Git Bash drive-letter paths, and supports dry-run, mixed targets, custom names, visibility, --force, safe failure, and tsx mode', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const musicA = seedFolder('acc-a', accA, 1, ['Music']);
    const musicB = seedFolder('acc-b', accB, 1, ['Music']);
    const booksA = seedFolder('acc-a', accA, 1, ['Books', 'SciFi']);
    const outDir = allocTempDir('tsubasa-nicotine-out-');
    const outPath = path.join(outDir, 'shares.json');

    const badArity1 = await runCli(
      ['ext', 'nicotine-export', '--pool-dir', 'pool-1', '--service-account-email', BOT_EMAIL, '--json'],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assertJsonCliContract(badArity1, { expectExitCode: 2 });

    const badArity4 = await runCli(
      ['ext', 'nicotine-export', '--pool-dir', 'pool-1', '/Music', 'Music', 'Extra', '--service-account-email', BOT_EMAIL, '--json'],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assertJsonCliContract(badArity4, { expectExitCode: 2 });

    for (const winPath of ['C:/Music', 'C:\\Music']) {
      const badPath = await runCli(
        ['ext', 'nicotine-export', '--pool-dir', 'pool-1', winPath, '--service-account-email', BOT_EMAIL, '--json'],
        { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
      );
      const check = assertJsonCliContract(badPath, { expectExitCode: 2 });
      assert.match(check.errorEnvelope?.error.message ?? '', /Windows drive-letter path/);
    }

    const dryHuman = await runCli(
      [
        '--show-emails',
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--account-dir', 'acc-a', '/Books/SciFi', 'SciFi Books',
        '--visibility', 'buddy',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--dry-run',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assert.equal(dryHuman.exitCode, 0, dryHuman.stderr);
    assert.match(dryHuman.stdout, /Warning: Google Drive shares the whole folder/);
    assert.match(dryHuman.stdout, /No access changed; no file written/);
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(permCreateRequests().length, 0);
    assertNoPooledEmails(dryHuman.stdout + dryHuman.stderr, 'dry-run human');

    const liveHuman = await runCli(
      [
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--account-dir', 'acc-a', '/Books/SciFi', 'SciFi Books',
        '--visibility', 'trusted',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assert.equal(liveHuman.exitCode, 0, liveHuman.stderr);
    assert.match(liveHuman.stderr, /Warning: Google Drive shares the whole folder/);
    assert.match(liveHuman.stdout, /Warning: Google Drive shares the whole folder/);
    assert.match(liveHuman.stdout, /Exported 2 shares backed by 3 Drive folders/);
    assertNoPooledEmails(liveHuman.stdout + liveHuman.stderr, 'live human');

    const rawManifest = fs.readFileSync(outPath, 'utf8');
    assertNoPooledEmails(rawManifest, 'manifest');
    const manifest = JSON.parse(rawManifest) as ManifestPayload;
    assert.deepEqual(manifest, {
      format: 'nicotine-cloud-google-drive-shares',
      version: 1,
      serviceAccountEmail: BOT_EMAIL,
      shares: [
        { virtualName: 'Music', visibility: 'trusted', folderIds: [musicA, musicB].sort() },
        { virtualName: 'SciFi Books', visibility: 'trusted', folderIds: [booksA] },
      ],
    });

    const noOverwrite = await runCli(
      [
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--json',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    const overwriteErr = assertJsonCliContract(noOverwrite, { expectExitCode: 4 });
    assert.equal(overwriteErr.errorEnvelope?.error.code, 'OUTPUT_EXISTS');

    const sentinel = JSON.stringify({ sentinel: true });
    fs.writeFileSync(outPath, sentinel, 'utf8');
    const fault = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${booksA}/permissions`,
      status: 403,
      reason: 'forbidden',
      message: 'denied',
    });
    try {
      const failedGrant = await runCli(
        [
          'ext', 'nicotine-export',
          '--pool-dir', 'pool-1', '/Music',
          '--account-dir', 'acc-a', '/Books/SciFi', 'SciFi Books',
          '--service-account-email', OTHER_BOT_EMAIL,
          '-o', outPath,
          '--force',
          '--json',
        ],
        { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
      );
      assertJsonCliContract(failedGrant, { expectExitCode: 5 });
      assert.equal(fs.readFileSync(outPath, 'utf8'), sentinel);
    } finally {
      fakeDrive.removeFault(fault);
    }

    const forceOk = await runCli(
      [
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--visibility', 'public',
        '--service-account-email', BOT_EMAIL,
        '-o', outPath,
        '--force',
        '--json',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    const jsonCheck = assertJsonCliContract<ExtensionResult>(forceOk, { expectExitCode: 0 });
    assert.equal(jsonCheck.stdoutJson?.ok, true);
    assert.equal(jsonCheck.stdoutJson?.dryRun, false);
    assert.equal(jsonCheck.stdoutJson?.shareCount, 1);
    assert.equal(jsonCheck.stdoutJson?.physicalFolderCount, 2);
    assertNoPooledEmails(forceOk.stdout + forceOk.stderr, 'live json');
    assert.equal((JSON.parse(fs.readFileSync(outPath, 'utf8')) as ManifestPayload).shares[0].visibility, 'public');
  });

  it('produces a manifest accepted by Nicotine+ Cloud gdrive_manifest.py and rejects mismatched service accounts', async (t) => {
    const manifestModulePath = path.join(NICOTINE_REPO_DIR, 'pynicotine', 'gdrive_manifest.py');
    if (!fs.existsSync(MSYS2_PYTHON) || !fs.existsSync(manifestModulePath)) {
      t.skip('MSYS2 Python or sibling Nicotine+ Cloud repo not available');
      return;
    }

    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    const musicA = seedFolder('acc-a', accA, 1, ['Music']);
    const musicB = seedFolder('acc-b', accB, 1, ['Music']);
    const outDir = allocTempDir('tsubasa-nicotine-interop-');
    const outPath = path.join(outDir, 'interop.json');

    const server = await env.startServer();
    try {
      const exported = await runCli(
        [
          '--server', server.url,
          'ext', 'nicotine-export',
          '--pool-dir', 'pool-1', '/Music', 'Linked Music',
          '--visibility', 'buddy',
          '--service-account-email', BOT_EMAIL,
          '-o', outPath,
          '--json',
        ],
        { homeDir: env.homeDir, mode: 'tsx' }
      );
      assertJsonCliContract<ExtensionResult>(exported, { expectExitCode: 0 });
    } finally {
      await server.close();
    }

    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(NICOTINE_REPO_DIR)})`,
      'from pynicotine.gdrive_manifest import load_manifest_file, verify_service_account_match, ManifestError',
      'class FakeAuth:',
      '    def __init__(self, email):',
      '        self._email = email',
      '        self.access_token = None',
      '        self._missing_google_auth = False',
      '        self._missing_explicit_key = False',
      '    def get_email(self):',
      '        return self._email',
      `manifest = load_manifest_file(${JSON.stringify(outPath)})`,
      'verify_service_account_match(manifest, auth=FakeAuth(manifest.service_account_email))',
      'mismatch_error = None',
      'try:',
      `    verify_service_account_match(manifest, auth=FakeAuth(${JSON.stringify(OTHER_BOT_EMAIL)}))`,
      'except ManifestError as err:',
      '    mismatch_error = err.error_kind',
      'print(json.dumps({',
      '    "email": manifest.service_account_email,',
      '    "shares": [{"virtualName": s.virtual_name, "visibility": s.visibility.value, "folderIds": list(s.folder_ids)} for s in manifest.shares],',
      '    "mismatchError": mismatch_error,',
      '}))',
    ].join('\n');

    const pyOut = execFileSync(MSYS2_PYTHON, ['-c', pyScript], { encoding: 'utf8' });
    const parsed = JSON.parse(pyOut) as {
      email: string;
      shares: Array<{ virtualName: string; visibility: string; folderIds: string[] }>;
      mismatchError: string | null;
    };
    assert.equal(parsed.email, BOT_EMAIL);
    assert.deepEqual(parsed.shares, [
      { virtualName: 'Linked Music', visibility: 'buddy', folderIds: [musicA, musicB].sort() },
    ]);
    assert.equal(parsed.mismatchError, 'service_account_mismatch');
  });

  it('streams whitelisted NDJSON progress on dry-run and live runs across HTTP and --local while preserving human and failure contracts', async (t) => {
    if (!hasPython) {
      t.skip('Python 3 interpreter not available');
      return;
    }
    const accA = seedAccount('acc-a', ACC_A_EMAIL, 1);
    const accB = seedAccount('acc-b', ACC_B_EMAIL, 1);
    seedFolder('acc-a', accA, 1, ['Music']);
    const musicB = seedFolder('acc-b', accB, 1, ['Music']);
    const outDir = allocTempDir('tsubasa-nicotine-progress-');

    const dryOut = path.join(outDir, 'dry.json');
    const dryJson = await runCli(
      [
        '--local',
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--service-account-email', BOT_EMAIL,
        '-o', dryOut,
        '--dry-run',
        '--json',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    const dryCheck = assertJsonCliContract<ExtensionResult>(dryJson, { expectExitCode: 0 });
    assert.equal(dryCheck.stdoutJson?.dryRun, true);
    const dryProgress = assertValidProgressRecords(dryCheck.stderrRecords);
    assert.ok(dryProgress.every((r) => r.step === 'preview' && r.phase === 'verifying' && r.dryRun === true));
    assert.equal(dryProgress[0].completed, 0);
    assert.equal(dryProgress[dryProgress.length - 1].completed, 2);
    assert.equal(dryProgress[dryProgress.length - 1].total, 2);
    assertNoPooledEmails(dryJson.stdout + dryJson.stderr, 'dry-run json progress');

    const dryHuman = await runCli(
      [
        '--local',
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--service-account-email', BOT_EMAIL,
        '-o', dryOut,
        '--dry-run',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assert.equal(dryHuman.exitCode, 0, dryHuman.stderr);
    assert.equal(/\r(?!\n)/.test(dryHuman.stderr), false);
    assert.match(dryHuman.stderr, /Preview: checking Drive folders 0\/2/);
    assert.match(dryHuman.stderr, /Preview: checking Drive folders 2\/2/);
    assert.equal(dryHuman.stderr.includes('Step 1 of 2'), false);
    assertNoPooledEmails(dryHuman.stdout + dryHuman.stderr, 'dry-run human progress');

    const runLiveBarrierTest = async (mode: 'local' | 'http', email: string, serverUrl?: string) => {
      const targetOut = path.join(outDir, `live-${mode}.json`);
      const barrierId = fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: `/drive/v3/files/${musicB}/permissions`,
        once: true,
      });
      const cliArgs = [
        ...(mode === 'http' ? ['--server', serverUrl!] : ['--local']),
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--service-account-email', email,
        '-o', targetOut,
        '--force',
        '--json',
      ];
      const proc = spawnCli(cliArgs, {
        homeDir: env.homeDir,
        mode: 'tsx',
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.001',
      });
      let result;
      try {
        try {
          await fakeDrive.waitForBarrierHit(barrierId, 30_000);
          await proc.waitForOutput('stderr', '"step":"preview"', 10_000);
          await proc.waitForOutput('stderr', '"phase":"granting"', 10_000);
          assert.equal(proc.getStdout().trim(), '', `${mode} stdout must stay empty while running`);
          const midRecords = assertValidProgressRecords(parseNdjsonLines(proc.getStderr()));
          assert.ok(midRecords.some((r) => r.step === 'preview' && r.phase === 'verifying' && r.dryRun === true));
          assert.ok(midRecords.some((r) => r.step === 'grant' && r.phase === 'verifying' && r.dryRun === false));
          assert.ok(midRecords.some((r) => r.step === 'grant' && r.phase === 'granting' && r.dryRun === false));
        } finally {
          fakeDrive.releaseBarrier(barrierId);
        }
        result = await proc.waitForExit(30_000);
      } finally {
        fakeDrive.releaseAllBarriers();
        await proc.terminate();
      }
      const check = assertJsonCliContract<ExtensionResult>(result, { expectExitCode: 0 });
      assert.equal(check.stdoutJson?.ok, true);
      assert.equal(check.stdoutJson?.physicalFolderCount, 2);
      const progress = assertValidProgressRecords(check.stderrRecords);
      const previewVerifying = progress.filter((r) => r.step === 'preview' && r.phase === 'verifying');
      const grantVerifying = progress.filter((r) => r.step === 'grant' && r.phase === 'verifying');
      const grantGranting = progress.filter((r) => r.step === 'grant' && r.phase === 'granting');
      assert.equal(previewVerifying.at(-1)?.completed, 2);
      assert.equal(grantVerifying.at(-1)?.completed, 2);
      assert.equal(grantGranting.at(-1)?.completed, 2);
      assert.ok(fs.existsSync(targetOut));
      assertNoPooledEmails(result.stdout + result.stderr, `live ${mode} json progress`);
    };

    await runLiveBarrierTest('local', BOT_EMAIL);

    const server = await env.startServer();
    try {
      await runLiveBarrierTest('http', 'nicotine-http@example-proj.iam.gserviceaccount.com', server.url);
    } finally {
      await server.close();
    }

    const humanOut = path.join(outDir, 'live-human.json');
    const liveHuman = await runCli(
      [
        '--local',
        'ext', 'nicotine-export',
        '--pool-dir', 'pool-1', '/Music',
        '--service-account-email', BOT_EMAIL,
        '-o', humanOut,
        '--force',
      ],
      { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
    );
    assert.equal(liveHuman.exitCode, 0, liveHuman.stderr);
    assert.equal(/\r(?!\n)/.test(liveHuman.stderr), false);
    assert.match(liveHuman.stderr, /Step 1 of 2 \(preview\): checking Drive folders 0\/2/);
    assert.match(liveHuman.stderr, /Step 1 of 2 \(preview\): checking Drive folders 2\/2/);
    assert.match(liveHuman.stderr, /Step 2 of 2 \(grant\): rechecking Drive folders 0\/2/);
    assert.match(liveHuman.stderr, /Step 2 of 2 \(grant\): rechecking Drive folders 2\/2/);
    assert.match(liveHuman.stderr, /Step 2 of 2 \(grant\): granting Viewer access 0\/2/);
    assert.match(liveHuman.stderr, /Step 2 of 2 \(grant\): granting Viewer access 2\/2/);
    assert.match(liveHuman.stdout, /Exported 1 shares backed by 2 Drive folders/);
    assertNoPooledEmails(liveHuman.stdout + liveHuman.stderr, 'live human progress');

    const failOut = path.join(outDir, 'fail.json');
    const sentinel = JSON.stringify({ sentinel: 'keep' });
    fs.writeFileSync(failOut, sentinel, 'utf8');
    const faultId = fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${musicB}/permissions`,
      delayMs: 50,
      status: 403,
      reason: 'forbidden',
      message: 'denied',
    });
    try {
      const failed = await runCli(
        [
          '--local',
          'ext', 'nicotine-export',
          '--pool-dir', 'pool-1', '/Music',
          '--service-account-email', OTHER_BOT_EMAIL,
          '-o', failOut,
          '--force',
          '--json',
        ],
        { homeDir: env.homeDir, mode: 'tsx', driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' }
      );
      const failCheck = assertJsonCliContract(failed, { expectExitCode: 5 });
      assert.equal(failed.stdout.trim(), '');
      assert.equal(failCheck.errorEnvelope?.error.code, 'PARTIAL_GRANT');
      const errorRecords = failCheck.stderrRecords.filter(
        (r) => r && typeof r === 'object' && (r as { ok?: unknown }).ok === false
      );
      assert.equal(errorRecords.length, 1);
      const priorProgress = assertValidProgressRecords(failCheck.stderrRecords.slice(0, -1));
      assert.ok(priorProgress.some((r) => r.step === 'preview' && r.phase === 'verifying'));
      assert.ok(priorProgress.some((r) => r.step === 'grant' && r.phase === 'granting'));
      assert.equal(fs.readFileSync(failOut, 'utf8'), sentinel);
      assertNoPooledEmails(failed.stdout + failed.stderr, 'partial grant failure progress');
    } finally {
      fakeDrive.removeFault(faultId);
    }
  });
});
