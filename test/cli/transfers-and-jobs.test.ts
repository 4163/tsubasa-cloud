import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import yauzl from 'yauzl';
import { createDefaultGlobalFlags, type CliContext } from '../../src/cli/context.js';
import { toZeroCopyUint8ArrayView } from '../../src/cli/lib/chunks.js';
import { downloadFileResumable } from '../../src/cli/lib/downloadEngine.js';
import { CliError, EXIT_CODES } from '../../src/cli/lib/errors.js';
import {
  buildInlineJobFallback,
  classifyJobFailure,
  pollJobUntilTerminal,
  runAndWaitJob,
} from '../../src/cli/lib/jobWaiter.js';
import { writeChunkToStream } from '../../src/cli/lib/streamWrite.js';
import { uploadLocalCandidates } from '../../src/cli/lib/uploadEngine.js';
import { sanitizeWindowsName } from '../../src/cli/lib/downloadPlan.js';
import { handleDownload } from '../../src/cli/commands/download.js';
import { createCliTransport } from '../../src/cli/transport.js';
import { MAX_SINGLE_FILE_BYTES, SAFETY_BUFFER_BYTES } from '../../src/shared/storageLimits.js';
import type { StartedTsubasaServer } from '../../src/server/index.js';
import {
  assertJsonCliContract,
  runCli,
  spawnCli,
  withCliTimeout,
  type CliRunResult,
} from '../helpers/cliTestRunner.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const QUOTA_15GB = 15 * GIB;
const DAILY_CAP_750GB = 750 * GIB;

function md5Hex(buf: Buffer | string): string {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function makePatternBuffer(sizeBytes: number, seed = 29): Buffer {
  const buf = Buffer.allocUnsafe(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 1) {
    buf[i] = (i * 37 + seed) & 0xff;
  }
  return buf;
}

function makeAsciiPattern(sizeBytes: number): string {
  const unit = '0123456789abcdef';
  return unit.repeat(Math.ceil(sizeBytes / unit.length)).slice(0, sizeBytes);
}

interface NdjsonEventRecord {
  event?: string;
  [key: string]: unknown;
}

function getEventsByName(records: readonly unknown[], name: string): NdjsonEventRecord[] {
  return records.filter(
    (rec): rec is NdjsonEventRecord =>
      typeof rec === 'object' &&
      rec !== null &&
      (rec as NdjsonEventRecord).event === name
  );
}

async function readZipEntries(buf: Buffer): Promise<Map<string, Buffer>> {
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const entries = new Map<string, Buffer>();
  try {
    for await (const entry of zipfile.eachEntry()) {
      if (entry.fileName.endsWith('/')) {
        entries.set(entry.fileName, Buffer.alloc(0));
        continue;
      }
      const stream = await zipfile.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      entries.set(entry.fileName, Buffer.concat(chunks));
    }
  } finally {
    zipfile.close();
  }
  return entries;
}

describe('S4-4: Resumable transfer protocol, jobWaiter, and Fake Drive CLI tests', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let server: StartedTsubasaServer;
  let workDir: string;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let getSourceTokenCacheKey: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenCacheKey;
  let getSourceTokenPath: typeof import('../../src/server/drive/core/sourceAuth.js').getSourceTokenPath;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [authMod, debugMod, sourceAuthMod] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/core/sourceAuth.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    getSourceTokenCacheKey = sourceAuthMod.getSourceTokenCacheKey;
    getSourceTokenPath = sourceAuthMod.getSourceTokenPath;

    server = await env.startServer();
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
    workDir = fs.mkdtempSync(path.join(env.homeDir, 's4-4-work-'));
  });

  afterEach(() => {
    if (workDir && fs.existsSync(workDir)) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
  });

  function registerAccount(
    accountId: string,
    email: string,
    options: { poolId?: number; quotaLimitBytes?: number; quotaUsedBytes?: number } = {}
  ): FakeDriveAccountHandle & { tsubasaRootFolderId: string } {
    const poolId = options.poolId ?? 1;
    const quotaLimitBytes = options.quotaLimitBytes ?? QUOTA_15GB;
    const quotaUsedBytes = options.quotaUsedBytes ?? 0;

    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes,
    });

    const tsubasaRoot = fakeDrive.seedFolder(handle.email, {
      name: `.tsubasa-pool-${poolId}`,
      parents: [handle.rootFolderId],
    });

    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.json`),
      JSON.stringify({
        installed: {
          client_id: handle.clientId,
          client_secret: handle.clientSecret,
          redirect_uris: ['http://127.0.0.1/api/auth/callback'],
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
        handle.quotaLimitBytes,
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

    const credPath = path.join(
      workDir,
      `source-creds-${email.replace(/[^a-z0-9]/gi, '_')}.json`
    );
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

  function seedIndexedFile(options: {
    account: FakeDriveAccountHandle & { tsubasaRootFolderId: string };
    poolId?: number;
    virtualPath: string;
    content: Buffer | string;
    mimeType?: string;
    storeHash?: boolean;
    canonicalFolderIds?: boolean;
  }): { fileId: string; driveFileId: string; sizeBytes: number; hash: string | null } {
    const poolId = options.poolId ?? 1;
    const buf = typeof options.content === 'string' ? Buffer.from(options.content, 'utf8') : options.content;
    const name = path.posix.basename(options.virtualPath);
    const parentDir = path.posix.dirname(options.virtualPath);
    let folderId: string | null = null;

    if (parentDir !== '/' && parentDir !== '.') {
      const segments = parentDir.split('/').filter(Boolean);
      let currentPath = '';
      let prevFolderId: string | null = null;
      for (const seg of segments) {
        currentPath = `${currentPath}/${seg}`;
        const fId = options.canonicalFolderIds ? `${poolId}:${currentPath}` : `folder-${poolId}-${currentPath}`;
        env.sqlite
          .prepare(
            `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(fId, poolId, currentPath, seg, prevFolderId);
        prevFolderId = fId;
      }
      folderId = prevFolderId;
    }

    const driveFile = fakeDrive.seedFile(options.account.email, {
      name,
      parents: [options.account.tsubasaRootFolderId],
      content: buf,
      mimeType: options.mimeType ?? 'application/octet-stream',
      appProperties: {
        tsubasa_pool_id: String(poolId),
        tsubasa_virtual_path: options.virtualPath,
      },
    });

    const fileId = `file-${crypto.randomUUID()}`;
    const hash = options.storeHash === false ? null : md5Hex(buf);
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        fileId,
        poolId,
        options.virtualPath,
        name,
        buf.byteLength,
        options.mimeType ?? 'application/octet-stream',
        hash,
        options.account.accountId,
        driveFile.id,
        folderId
      );

    return {
      fileId,
      driveFileId: driveFile.id,
      sizeBytes: buf.byteLength,
      hash,
    };
  }

  function runCliHttp(
    args: readonly string[],
    opts: {
      cwd?: string;
      stdin?: 'ignore' | string | Buffer | Uint8Array | Readable;
      timeoutMs?: number;
      env?: Record<string, string | undefined>;
    } = {}
  ): Promise<CliRunResult> {
    return runCli(args, {
      homeDir: env.homeDir,
      apiUrl: server.url,
      driveEndpoint: fakeDrive.url,
      driveRetryScale: '0.01',
      cwd: opts.cwd ?? workDir,
      stdin: opts.stdin,
      timeoutMs: opts.timeoutMs ?? 30_000,
      env: opts.env,
    });
  }

  function seedAccountMoveFile(options: {
    account: FakeDriveAccountHandle & { tsubasaRootFolderId: string };
    poolId?: number;
    virtualPath: string;
    content: string;
    trashed?: boolean;
  }) {
    const file = seedIndexedFile({ ...options, canonicalFolderIds: true });
    let parentId = options.account.tsubasaRootFolderId;
    for (const segment of path.posix.dirname(options.virtualPath).split('/').filter(Boolean)) {
      parentId = fakeDrive.seedFolder(options.account.email, {
        name: segment,
        parents: [parentId],
      }).id;
    }
    fakeDrive.mutateFile(options.account.email, file.driveFileId, {
      parents: [parentId],
      trashed: options.trashed === true,
      appProperties: {
        tsubasa_managed: 'true',
        tsubasa_virtual_id: file.fileId,
        tsubasa_checksum: file.hash,
      },
    });
    if (options.trashed) {
      env.sqlite.prepare('UPDATE files SET is_trashed = 1, trashed_at = unixepoch() WHERE id = ?').run(file.fileId);
    }
    return file;
  }

  for (const mode of ['queue', 'zip'] as const) {
    it(`aborts an active ${mode} download without admitting later work or losing recoverable bytes`, async () => {
      const account = registerAccount(`abort-${mode}`, `abort-${mode}@example.com`);
      const content = makePatternBuffer(256 * KIB);
      const first = seedIndexedFile({ account, virtualPath: '/cancel/first.bin', content });
      const later = seedIndexedFile({ account, virtualPath: '/cancel/later.bin', content: 'later' });
      const directory = path.join(workDir, mode);
      fs.mkdirSync(directory);
      const destination = path.join(directory, mode === 'zip' ? 'keep.zip' : 'first.bin');
      const prefix = content.subarray(0, 64 * KIB);
      if (mode === 'queue') {
        fs.writeFileSync(`${destination}.part`, prefix);
        fs.writeFileSync(`${destination}.part.meta.json`, JSON.stringify({ ...first, poolId: 1 }));
      } else {
        fs.writeFileSync(destination, 'original-archive');
      }
      const barrier = fakeDrive.addBarrier({ method: 'GET', pathPrefix: `/drive/v3/files/${first.driveFileId}`, queryMatch: { alt: 'media' }, once: true });
      const transport = await createCliTransport({ homeDir: env.homeDir, server: server.url, write: false });
      const controller = new AbortController();
      const interrupted = new CliError('INTERRUPTED', 'Interrupted.');
      const ctx: CliContext = {
        flags: { ...createDefaultGlobalFlags(), json: true, quiet: true }, transport,
        stdout: process.stdout, stderr: process.stderr, isTTY: false, signal: controller.signal,
      };
      const args = mode === 'zip'
        ? ['/cancel/first.bin', '/cancel/later.bin', '--zip', '-o', destination]
        : ['/cancel/first.bin', '/cancel/later.bin', '--concurrency', '1', '-o', directory];
      const pending = handleDownload(ctx, args);
      pending.catch(() => {});
      try {
        await fakeDrive.waitForBarrierHit(barrier);
        if (mode === 'zip') {
          const deadline = Date.now() + 5000;
          while (!fs.readdirSync(directory).some((name) => name.endsWith('.zip.tmp') && fs.statSync(path.join(directory, name)).size > 0)) {
            assert.ok(Date.now() < deadline, 'ZIP did not write its streaming header');
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        controller.abort(interrupted);
        await assert.rejects(withCliTimeout(pending, 5_000, 'Download did not settle after cancellation'), (error) => error === interrupted);
        assert.equal(fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${later.driveFileId}` }).filter((request) => request.query.alt === 'media').length, 0);
        if (mode === 'queue') {
          assert.deepEqual(fs.readFileSync(`${destination}.part`), prefix);
          assert.equal(fs.existsSync(destination), false);
        } else {
          assert.equal(fs.readFileSync(destination, 'utf8'), 'original-archive');
          assert.deepEqual(fs.readdirSync(directory), ['keep.zip']);
        }
      } finally {
        controller.abort(interrupted);
        fakeDrive.releaseBarrier(barrier);
        await withCliTimeout(pending.catch(() => {}), 5_000, 'Cancelled download did not finish cleanup');
        await transport.close();
      }
      if (mode === 'queue') {
        assertJsonCliContract(await runCliHttp(['download', '/cancel/first.bin', destination, '--json']), { expectExitCode: 0 });
        assert.deepEqual(fs.readFileSync(destination), content);
        assert.equal(fs.existsSync(`${destination}.part`), false);
      }
    });
  }

  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    it(`interrupts a download subprocess with native ${signal} and resumes its saved prefix`, {
      skip: process.platform === 'win32' ? 'Windows child.kill cannot deliver native POSIX signals; AbortController cancellation is covered separately.' : false,
    }, async () => {
      const account = registerAccount('native-signal', 'native-signal@example.com');
      const content = makePatternBuffer(8 * MIB);
      const file = seedIndexedFile({ account, virtualPath: '/native.bin', content });
      const media = { method: 'GET', pathPrefix: `/drive/v3/files/${file.driveFileId}`, queryMatch: { alt: 'media' } };
      fakeDrive.addFault({ ...media, abortSocket: 'midStream', once: true });
      const destination = path.join(workDir, 'native.bin');
      const child = spawnCli(['download', '/native.bin', destination, '--json'], {
        homeDir: env.homeDir, apiUrl: server.url, driveEndpoint: fakeDrive.url, cwd: workDir,
      });
      let barrier: string | undefined;
      try {
        await child.waitForOutput('stderr', '"event":"download_retry"');
        barrier = fakeDrive.addBarrier({ ...media, once: true });
        await fakeDrive.waitForBarrierHit(barrier);
        const prefix = fs.readFileSync(`${destination}.part`);
        assert.ok(prefix.length > 0 && prefix.length < content.length);
        assert.ok(child.kill(signal));
        const contract = assertJsonCliContract(await child.waitForExit(10_000), { expectExitCode: exitCode });
        assert.equal(contract.errorEnvelope?.error.code, 'INTERRUPTED');
        assert.equal(fs.existsSync(destination), false);
        assert.deepEqual(fs.readFileSync(`${destination}.part`), prefix);
      } finally {
        if (barrier) fakeDrive.releaseBarrier(barrier);
        await child.terminate();
      }
      assertJsonCliContract(await runCliHttp(['download', '/native.bin', destination, '--json']), { expectExitCode: 0 });
      assert.deepEqual(fs.readFileSync(destination), content);
      assert.equal(fs.existsSync(`${destination}.part`), false);
    });
  }

  for (const [label, names] of [
    ['partial file', ['report', 'report.part']],
    ['partial metadata', ['report', 'report.part.meta.json']],
    ['case folding', ['Report', 'report']],
  ] as const) {
    it(`rejects ${label} download collisions before creating output`, {
      skip: label === 'case folding' && process.platform !== 'win32' && process.platform !== 'darwin'
        ? 'Destination case folding applies only on win32 and darwin.' : false,
    }, async () => {
      const account = registerAccount('collision-plan', 'collision-plan@example.com');
      for (const [item, name] of names.entries()) {
        seedIndexedFile({ account, virtualPath: `/collision/${item}/${name}`, content: `content-${item}` });
      }
      const output = path.join(workDir, 'collision');
      const result = await runCliHttp(['download', ...names.map((name, item) => `/collision/${item}/${name}`), '-o', output, '--json']);
      const contract = assertJsonCliContract(result, { expectExitCode: 4 });
      assert.equal(contract.errorEnvelope?.error.code, 'CONFLICT');
      assert.equal(fs.existsSync(output), false);
    });
  }

  it('sanitizes Windows reserved stems, invalid characters and trailing punctuation', () => {
    for (const [input, expected] of [
      ['CON.txt', 'CON_.txt'], ['LPT9', 'LPT9_'], ['bad<>:"/\\|?*.txt', 'bad_________.txt'],
      ['trailing. ', 'trailing'], ['. ', '_'], ['ordinary.txt', 'ordinary.txt'],
    ]) assert.equal(sanitizeWindowsName(input), expected);
  });

  it('downloads unsafe Windows names into valid local destinations', {
    skip: process.platform !== 'win32' ? 'Windows download filename mapping applies only on win32.' : false,
  }, async () => {
    const account = registerAccount('windows-names', 'windows-names@example.com');
    const names = ['CON.txt', 'bad?.txt', 'trailing.'];
    for (const name of names) seedIndexedFile({ account, virtualPath: `/${name}`, content: `bytes:${name}` });
    const directory = path.join(workDir, 'windows-names');
    assertJsonCliContract(await runCliHttp(['download', ...names.map((name) => `/${name}`), '-o', directory, '--json']), { expectExitCode: 0 });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['CON_.txt', 'bad_.txt', 'trailing'].sort());
    for (const name of names) assert.equal(fs.readFileSync(path.join(directory, sanitizeWindowsName(name)), 'utf8'), `bytes:${name}`);
  });

  it('copies into an existing destination and merges cross-pool folders without dry-run mutation', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Archive')").run();
    const source = registerAccount('copy-source', 'copy-source@example.com');
    const target = registerAccount('copy-target', 'copy-target@example.com', { poolId: 2 });
    seedAccountMoveFile({ account: source, virtualPath: '/incoming/a.txt', content: 'source-content' });
    seedAccountMoveFile({ account: source, virtualPath: '/copies/existing.txt', content: 'existing' });
    seedAccountMoveFile({ account: target, poolId: 2, virtualPath: '/merged/b.txt', content: 'target-content' });
    const snapshot = () => ({
      files: env.sqlite.prepare('SELECT id, pool_id, virtual_path, account_id, drive_file_id FROM files ORDER BY id').all(),
      folders: env.sqlite.prepare('SELECT id, pool_id, virtual_path FROM folders ORDER BY id').all(),
    });
    const before = snapshot();
    assertJsonCliContract(await runCliHttp(['--pool', 'pool-1', 'cp', '/incoming/a.txt', '/copies', '--dry-run', '--json']), { expectExitCode: 0 });
    assert.deepEqual(snapshot(), before);
    const missing = assertJsonCliContract(await runCliHttp(['--pool', 'pool-1', 'cp', '/incoming/a.txt', '/absent', '--json']), { expectExitCode: 6 });
    assert.equal(missing.errorEnvelope?.error.code, 'NOT_FOUND');
    assert.deepEqual(snapshot(), before);
    assertJsonCliContract(await runCliHttp(['--pool', 'pool-1', 'cp', '/incoming/a.txt', '/copies', '--json']), { expectExitCode: 0 });
    const copied = env.sqlite.prepare("SELECT drive_file_id FROM files WHERE pool_id = 1 AND virtual_path = '/copies/a.txt'").get() as { drive_file_id: string };
    assert.ok(copied);
    assert.equal(fakeDrive.getFile(copied.drive_file_id)?.content.toString(), 'source-content');
    const beforeMove = snapshot();
    const invalid = assertJsonCliContract(await runCliHttp(['mv', 'pool-1:/incoming/a.txt', 'archive:/merged', '--merge', '--json']), { expectExitCode: 2 });
    assert.equal(invalid.errorEnvelope?.error.code, 'USAGE_ERROR');
    assert.deepEqual(snapshot(), beforeMove);
    assertJsonCliContract(await runCliHttp(['mv', 'pool-1:/incoming', 'archive:/merged', '--merge', '--dry-run', '--json']), { expectExitCode: 0 });
    assert.deepEqual(snapshot(), beforeMove);
    assertJsonCliContract(await runCliHttp(['mv', 'pool-1:/incoming', 'archive:/merged', '--merge', '--json']), { expectExitCode: 0 });
    assert.deepEqual(env.sqlite.prepare('SELECT virtual_path FROM files WHERE pool_id = 2 ORDER BY virtual_path').all(), [
      { virtual_path: '/merged/a.txt' }, { virtual_path: '/merged/b.txt' },
    ]);
    assert.equal(env.sqlite.prepare("SELECT id FROM files WHERE pool_id = 1 AND virtual_path = '/incoming/a.txt'").get(), undefined);
    const moved = env.sqlite.prepare("SELECT drive_file_id FROM files WHERE pool_id = 2 AND virtual_path = '/merged/a.txt'").get() as { drive_file_id: string };
    assert.equal(fakeDrive.getFile(moved.drive_file_id)?.content.toString(), 'source-content');
  });

  it('cp keeps same-pool behavior and reports cross-pool previews, progress and detached jobs', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, sort_order, drive_folder_name) VALUES (2, 'Archive', 'archive', 2, '_Archive')").run();
    const src = registerAccount('cp-src', 'cp-src@example.com');
    const dst = registerAccount('cp-dst', 'cp-dst@example.com', { poolId: 2 });
    const source = seedAccountMoveFile({ account: src, virtualPath: '/incoming/a.txt', content: 'copy me' });
    seedAccountMoveFile({ account: dst, poolId: 2, virtualPath: '/merged/b.txt', content: 'keep me' });

    for (const flag of ['--merge', '--conflict=reject', '--detach']) {
      const invalid = assertJsonCliContract(
        await runCliHttp(['cp', '/incoming', '/', flag, '--json']), { expectExitCode: 2 }
      );
      assert.equal(invalid.errorEnvelope?.error.code, 'USAGE_ERROR');
      assert.match(invalid.errorEnvelope?.error.message ?? '', /requires a cross-pool copy/);
    }
    const samePool = assertJsonCliContract<{ action: string }>(
      await runCliHttp(['cp', '/incoming/a.txt', '/', '--wait', '--dry-run', '--json']), { expectExitCode: 0 }
    );
    assert.equal(samePool.stdoutJson?.action, 'copy');
    const args = ['cp', 'pool-1:/incoming', 'archive:/merged', '--merge', '--json'];
    const preview = assertJsonCliContract<{
      action: string; resolvedItems: Array<{ action: string; destPath: string }>;
    }>(await runCliHttp([...args, '--dry-run']), { expectExitCode: 0 });
    assert.equal(preview.stdoutJson?.action, 'cross_pool_copy');
    assert.equal(preview.stdoutJson?.resolvedItems[0].action, 'copy');
    assert.equal(preview.stdoutJson?.resolvedItems[0].destPath, '/merged/a.txt');
    assert.deepEqual(env.sqlite.prepare('SELECT id FROM transfer_jobs').all(), []);
    const copied = assertJsonCliContract<{ action: string; status: string; jobId: string }>(
      await runCliHttp(args), { expectExitCode: 0 }
    );
    assert.equal(copied.stdoutJson?.action, 'cross_pool_copy');
    assert.equal(copied.stdoutJson?.status, 'completed');
    assert.equal(getEventsByName(copied.stderrRecords, 'cp_progress')[0].kind, 'cross_pool_copy');
    const detached = assertJsonCliContract<{ action: string; jobId: string; queued: boolean }>(
      await runCliHttp(['cp', '--stdin', '/merged', '--to-pool', 'archive', '--conflict', 'keep_both', '--detach', '--json'],
        { stdin: '/incoming/a.txt\n' }), { expectExitCode: 0 }
    );
    assert.equal(detached.stdoutJson?.action, 'cross_pool_copy');
    assert.equal(detached.stdoutJson?.queued, true);
    const jobId = detached.stdoutJson?.jobId;
    assert.ok(jobId);
    const followed = assertJsonCliContract<{ job: { kind: string; status: string } }>(
      await runCliHttp(['job', 'status', jobId, '--follow', '--json']), { expectExitCode: 0 }
    );
    assert.equal(followed.stdoutJson?.job.kind, 'cross_pool_copy');
    assert.equal(followed.stdoutJson?.job.status, 'completed');
    assert.deepEqual(env.sqlite.prepare('SELECT virtual_path FROM files WHERE pool_id = 2 ORDER BY virtual_path').pluck().all(),
      ['/merged/a (1).txt', '/merged/a.txt', '/merged/b.txt']);
    assert.deepEqual(env.sqlite.prepare('SELECT id, drive_file_id FROM files WHERE pool_id = 1').get(),
      { id: source.fileId, drive_file_id: source.driveFileId });
    assert.equal(fakeDrive.getFile(source.driveFileId)?.content.toString(), 'copy me');
  });

  it('plans recursive uploads without writes and applies recursive conflict policies', async () => {
    registerAccount('recursive-upload', 'recursive-upload@example.com');
    const local = path.join(workDir, 'tree');
    fs.mkdirSync(path.join(local, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(local, 'root.txt'), 'original');
    fs.writeFileSync(path.join(local, 'nested', 'leaf.txt'), 'nested-content');
    const rejected = assertJsonCliContract(await runCliHttp(['upload', local, '/remote', '--json']), { expectExitCode: 2 });
    assert.equal(rejected.errorEnvelope?.error.code, 'USAGE_ERROR');
    assert.deepEqual(env.sqlite.prepare('SELECT id FROM files').all(), []);
    assert.equal(fakeDrive.getRequests().filter((request) => request.path.startsWith('/upload/')).length, 0);
    const planned = assertJsonCliContract(await runCliHttp(['plan', 'upload', local, '/remote', '-r', '--json']), { expectExitCode: 0 });
    assert.ok(planned.stdoutJson);
    assert.deepEqual(env.sqlite.prepare('SELECT id FROM files').all(), []);
    assert.deepEqual(env.sqlite.prepare('SELECT id FROM transfer_jobs').all(), []);
    assert.equal(fakeDrive.getRequests().filter((request) => request.path.startsWith('/upload/')).length, 0);
    assertJsonCliContract(await runCliHttp(['upload', local, '/remote', '--recursive', '--json']), { expectExitCode: 0 });
    assert.deepEqual(env.sqlite.prepare('SELECT virtual_path FROM files ORDER BY virtual_path').all(), [
      { virtual_path: '/remote/nested/leaf.txt' }, { virtual_path: '/remote/root.txt' },
    ]);
    const single = path.join(local, 'root.txt');
    fs.writeFileSync(single, 'replacement');
    for (const [mode, expectedCount] of [['skip', 2], ['keep_both', 3], ['replace', 3]] as const) {
      assertJsonCliContract(await runCliHttp(['upload', single, '/remote/root.txt', '--conflict', mode, '--json']), { expectExitCode: 0 });
      assert.equal((env.sqlite.prepare('SELECT count(*) AS count FROM files').get() as { count: number }).count, expectedCount);
      const original = env.sqlite.prepare('SELECT size_bytes AS size FROM files WHERE virtual_path = ?').get('/remote/root.txt') as { size: number };
      assert.equal(original.size, mode === 'replace' ? Buffer.byteLength('replacement') : Buffer.byteLength('original'));
    }
  });

  it('Bug #11: toZeroCopyUint8ArrayView returns a zero-copy view over Buffer and sliced subarrays', () => {
    const backing = Buffer.alloc(64);
    for (let i = 0; i < backing.length; i += 1) {
      backing[i] = i;
    }

    const fullView = toZeroCopyUint8ArrayView(backing);
    assert.equal(fullView.buffer, backing.buffer);
    assert.equal(fullView.byteOffset, backing.byteOffset);
    assert.equal(fullView.byteLength, backing.byteLength);

    const slice = backing.subarray(16, 48);
    const sliceView = toZeroCopyUint8ArrayView(slice);
    assert.equal(sliceView.buffer, slice.buffer);
    assert.equal(sliceView.byteOffset, slice.byteOffset);
    assert.equal(sliceView.byteLength, 32);
    assert.equal(sliceView[0], 16);

    slice[0] = 0xfe;
    assert.equal(sliceView[0], 0xfe);
  });

  it('uploads fast path (<= 5 MiB) vs chunked resumable path (> 5 MiB) with progress NDJSON control', async () => {
    registerAccount('u-acc-1', 'upload1@example.com');

    const smallBuf = makePatternBuffer(128 * KIB, 11);
    const smallLocal = path.join(workDir, 'small.bin');
    fs.writeFileSync(smallLocal, smallBuf);

    const smallRes = await runCliHttp(['upload', smallLocal, '/fast/small.bin', '--json']);
    const smallContract = assertJsonCliContract<{
      fastPath: boolean;
      jobId: string | null;
      status: string;
      virtualPath: string;
      sizeBytes: number;
      fileId: string;
    }>(smallRes, { expectExitCode: 0 });
    assert.equal(smallContract.stdoutJson?.fastPath, true);
    assert.equal(smallContract.stdoutJson?.jobId, null);
    assert.equal(smallContract.stdoutJson?.status, 'uploaded');
    assert.equal(smallContract.stdoutJson?.sizeBytes, smallBuf.byteLength);
    assert.ok(getEventsByName(smallContract.stderrRecords, 'upload_complete').length >= 1);

    const multipartReqs = fakeDrive.getRequests({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
    });
    assert.ok(
      multipartReqs.some((r) => r.query.uploadType === 'multipart'),
      'Expected <= 5 MiB upload to use multipart fast path'
    );

    const storedSmall = env.sqlite
      .prepare('SELECT drive_file_id as driveFileId, hash FROM files WHERE virtual_path = ?')
      .get('/fast/small.bin') as { driveFileId: string; hash: string } | undefined;
    assert.ok(storedSmall);
    const fakeSmall = fakeDrive.getFile(storedSmall.driveFileId);
    assert.ok(fakeSmall);
    assert.equal(md5Hex(fakeSmall.content), md5Hex(smallBuf));
    assert.equal(storedSmall.hash, md5Hex(smallBuf));

    fakeDrive.clearRequests();
    const largeBuf = makePatternBuffer(5 * MIB + 512 * KIB, 23);
    const largeLocal = path.join(workDir, 'large.bin');
    fs.writeFileSync(largeLocal, largeBuf);

    const largeRes = await runCliHttp([
      'upload',
      largeLocal,
      '/chunked/large.bin',
      '--chunk-size',
      '2MiB',
      '--progress-interval',
      '1ms',
      '--json',
    ]);
    const largeContract = assertJsonCliContract<{
      fastPath: boolean;
      jobId: string | null;
      status: string;
      sizeBytes: number;
    }>(largeRes, { expectExitCode: 0 });
    assert.equal(largeContract.stdoutJson?.fastPath, false);
    assert.ok(typeof largeContract.stdoutJson?.jobId === 'string');
    assert.equal(largeContract.stdoutJson?.sizeBytes, largeBuf.byteLength);
    assert.ok(
      getEventsByName(largeContract.stderrRecords, 'upload_complete').length === 1,
      'Expected upload_complete NDJSON event'
    );

    const resumableInitReqs = fakeDrive.getRequests({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
    });
    assert.ok(resumableInitReqs.some((r) => r.query.uploadType === 'resumable'));
    const chunkPutReqs = fakeDrive.getRequests({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
    });
    assert.equal(chunkPutReqs.length, 3, 'Expected 3 chunk PUTs for 5.5 MiB at 2 MiB chunks');

    const storedLarge = env.sqlite
      .prepare('SELECT drive_file_id as driveFileId, hash FROM files WHERE virtual_path = ?')
      .get('/chunked/large.bin') as { driveFileId: string; hash: string } | undefined;
    assert.ok(storedLarge);
    const fakeLarge = fakeDrive.getFile(storedLarge.driveFileId);
    assert.ok(fakeLarge);
    assert.equal(fakeLarge.content.byteLength, largeBuf.byteLength);
    assert.equal(md5Hex(fakeLarge.content), md5Hex(largeBuf));

    const quietIntervalRes = await runCliHttp([
      'upload',
      largeLocal,
      '/chunked/large-no-progress.bin',
      '--chunk-size',
      '2MiB',
      '--progress-interval',
      '0',
      '--json',
    ]);
    const quietIntervalContract = assertJsonCliContract(quietIntervalRes, { expectExitCode: 0 });
    assert.equal(getEventsByName(quietIntervalContract.stderrRecords, 'upload_progress').length, 0);
    assert.equal(getEventsByName(quietIntervalContract.stderrRecords, 'upload_complete').length, 1);
  });

  it('recovers from UPLOAD_SESSION_EXPIRED via /probe and supports non-zero offset job resume prefix MD5 rehash', async () => {
    registerAccount('u-exp-1', 'expire@example.com');

    const payload = makePatternBuffer(5 * MIB + 512 * KIB, 41);
    const localFile = path.join(workDir, 'recover.bin');
    fs.writeFileSync(localFile, payload);

    const barrier1 = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });

    const uploadPromise = runCliHttp([
      'upload',
      localFile,
      '/recovered/recover.bin',
      '--chunk-size',
      '2MiB',
      '--json',
    ]);

    await Promise.race([
      fakeDrive.waitForBarrierHit(barrier1),
      uploadPromise.then((early) => {
        throw new Error(
          `upload exited early (${early.exitCode}) before chunk 1 barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
        );
      }),
    ]);
    const barrier2 = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });
    fakeDrive.releaseBarrier(barrier1);

    await Promise.race([
      fakeDrive.waitForBarrierHit(barrier2),
      uploadPromise.then((early) => {
        throw new Error(
          `upload exited early (${early.exitCode}) before chunk 2 barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
        );
      }),
    ]);
    const openSession = fakeDrive
      .getState()
      .uploadSessions.find((s) => s.status === 'open');
    assert.ok(openSession, 'Expected an open Fake Drive upload session before chunk 2');
    fakeDrive.expireUploadSession(openSession.uploadId, 410);
    fakeDrive.releaseBarrier(barrier2);

    const recoveredRes = await uploadPromise;
    const recoveredContract = assertJsonCliContract<{
      status: string;
      virtualPath: string;
      sizeBytes: number;
    }>(recoveredRes, { expectExitCode: 0 });
    assert.equal(recoveredContract.stdoutJson?.status, 'uploaded');
    assert.equal(recoveredContract.stdoutJson?.sizeBytes, payload.byteLength);

    const storedRow = env.sqlite
      .prepare('SELECT drive_file_id as driveFileId, hash FROM files WHERE virtual_path = ?')
      .get('/recovered/recover.bin') as { driveFileId: string; hash: string } | undefined;
    assert.ok(storedRow);
    const remoteFile = fakeDrive.getFile(storedRow.driveFileId);
    assert.ok(remoteFile);
    assert.equal(md5Hex(remoteFile.content), md5Hex(payload));
    assert.equal(storedRow.hash, md5Hex(payload));

    const resumePayload = makePatternBuffer(5 * MIB + 512 * KIB, 53);
    const resumeFile = path.join(workDir, 'partial-resume.bin');
    fs.writeFileSync(resumeFile, resumePayload);
    const fileStat = fs.statSync(resumeFile);

    const initHttp = await fetch(`${server.url}/api/transfers/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        virtualPath: '/recovered/partial-resume.bin',
        sizeBytes: resumePayload.byteLength,
        poolId: 1,
        localPath: resumeFile,
        mtimeMs: fileStat.mtimeMs,
        chunkSizeBytes: 2 * MIB,
        conflictMode: 'reject',
      }),
    });
    assert.equal(initHttp.status, 201);
    const initBody = (await initHttp.json()) as { jobId: string };
    assert.ok(initBody.jobId);

    const chunk0 = resumePayload.subarray(0, 2 * MIB);
    const chunk0Http = await fetch(
      `${server.url}/api/transfers/${encodeURIComponent(initBody.jobId)}/chunk`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-${2 * MIB - 1}/${resumePayload.byteLength}`,
        },
        body: toZeroCopyUint8ArrayView(chunk0),
      }
    );
    assert.equal(chunk0Http.status, 200);

    const resumeCliRes = await runCliHttp(['job', 'resume', initBody.jobId, '--json']);
    const resumeContract = assertJsonCliContract<{
      jobId: string;
      status: string;
      offsetBytes: number;
      totalBytes: number;
    }>(resumeCliRes, { expectExitCode: 0 });
    assert.equal(resumeContract.stdoutJson?.status, 'completed');
    assert.equal(resumeContract.stdoutJson?.offsetBytes, resumePayload.byteLength);

    const resumedStored = env.sqlite
      .prepare('SELECT drive_file_id as driveFileId, hash FROM files WHERE virtual_path = ?')
      .get('/recovered/partial-resume.bin') as { driveFileId: string; hash: string } | undefined;
    assert.ok(resumedStored);
    const resumedRemote = fakeDrive.getFile(resumedStored.driveFileId);
    assert.ok(resumedRemote);
    assert.equal(md5Hex(resumedRemote.content), md5Hex(resumePayload));
  });

  it('rehashes local retries, replays stdin after a partial 308 and reports the committed cancel status', async () => {
    const acc = registerAccount('retry', 'retry@example.com');
    const data = makePatternBuffer(5 * MIB + 97, 79);
    const file = path.join(workDir, 'retry.bin');
    fs.writeFileSync(file, data);
    const rule = { method: 'PUT', pathPrefix: '/upload/drive/v3/files', once: true };
    fakeDrive.addFault({ ...rule, status: 308 });
    fakeDrive.addFault({ ...rule, status: 308, headers: { Range: `bytes=0-${data.length - 1}` } });
    const local = await runCliHttp(['upload', file, '/retry.bin', '--chunk-size', '8MiB', '--json']);
    const result = assertJsonCliContract<{ jobId: string }>(local, { expectExitCode: 0 });
    const jobId = result.stdoutJson?.jobId;
    assert.ok(jobId);
    const cancel = await runCliHttp(['job', 'cancel', jobId]);
    assert.equal(cancel.exitCode, 0);
    assert.equal(cancel.stdout.trim(), `Job ${jobId} is already completed.`);

    const barrier = fakeDrive.addBarrier({ ...rule, queryMatch: { uploadType: 'resumable' } });
    const upload = runCliHttp([
      'upload', '-', '/retry-stdin.bin', '--size', String(data.length), '--chunk-size', '1MiB', '--json',
    ], { stdin: data });
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      const session = fakeDrive.getState().uploadSessions.find((item) => item.status === 'open');
      assert.ok(session);
      const prefix = 256 * KIB + 3;
      const range = `bytes 0-${prefix - 1}/${data.length}`;
      const partial = await fetch(`${fakeDrive.url}/upload/drive/v3/files?upload_id=${session.uploadId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${acc.accessToken}`, 'Content-Range': range },
        body: toZeroCopyUint8ArrayView(data.subarray(0, prefix)),
      });
      assert.equal(partial.status, 308);
      fakeDrive.addFault({ ...rule, status: 308, headers: { Range: `bytes=0-${prefix - 1}` } });
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    assertJsonCliContract(await upload, { expectExitCode: 0 });
    assert.deepEqual(env.sqlite.prepare('SELECT hash FROM files ORDER BY virtual_path').all(),
      [{ hash: md5Hex(data) }, { hash: md5Hex(data) }]);
  });

  it('cancels stdin when Drive rewinds past retained data or never confirms completion', async () => {
    registerAccount('rewind', 'rewind@example.com');
    const data = makePatternBuffer(5 * MIB + 97, 97);
    const rule = { method: 'PUT', pathPrefix: '/upload/drive/v3/files' };
    const upload = (file: string, chunk: string) => runCliHttp([
      'upload', '-', file, '--size', String(data.length), '--chunk-size', chunk, '--json',
    ], { stdin: data });
    fakeDrive.addFault({ ...rule, once: true, delayMs: 1 });
    fakeDrive.addFault({ ...rule, once: true, status: 308 });
    const rewind = assertJsonCliContract(await upload('/rewind.bin', '1MiB'), { expectExitCode: 1 });
    assert.match(rewind.errorEnvelope!.error.message, /Cannot replay stdin/);
    const job = env.sqlite.prepare('SELECT id, status FROM transfer_jobs').get() as { id: string; status: string };
    assert.equal(job.status, 'cancelled');
    const cancel = await runCliHttp(['job', 'cancel', job.id]);
    assert.equal(cancel.exitCode, 0);
    assert.equal(cancel.stdout.trim(), `Cancelled job ${job.id}.`);

    fakeDrive.addFault({ ...rule, remaining: 5, delayMs: 1 });
    fakeDrive.addFault({ ...rule, remaining: 5, status: 308, headers: { Range: `bytes=0-${data.length - 1}` } });
    const stalled = assertJsonCliContract(await upload('/stalled.bin', '1MiB'), { expectExitCode: 1 });
    assert.match(stalled.errorEnvelope!.error.message, /did not confirm completion/);
    assert.deepEqual(env.sqlite.prepare('SELECT status FROM transfer_jobs').all(),
      [{ status: 'cancelled' }, { status: 'cancelled' }]);
  });

  it('exits 4 (LOCAL_FILE_CHANGED) when local file shrinks mid-upload', async () => {
    registerAccount('u-shrink-1', 'shrink@example.com');

    const payload = makePatternBuffer(5 * MIB + 512 * KIB, 71);
    const localFile = path.join(workDir, 'shrink.bin');
    fs.writeFileSync(localFile, payload);

    const barrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });

    const uploadPromise = runCliHttp([
      'upload',
      localFile,
      '/shrink/shrink.bin',
      '--chunk-size',
      '2MiB',
      '--json',
    ]);

    await Promise.race([
      fakeDrive.waitForBarrierHit(barrier),
      uploadPromise.then((early) => {
        throw new Error(
          `upload exited early (${early.exitCode}) before shrink barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
        );
      }),
    ]);
    fs.truncateSync(localFile, 1 * MIB);
    fakeDrive.releaseBarrier(barrier);

    const res = await uploadPromise;
    const contract = assertJsonCliContract(res, { expectExitCode: 4 });
    assert.equal(contract.errorEnvelope?.error.code, 'LOCAL_FILE_CHANGED');
  });

  it('Bug #10: stdin upload supports --size match, short stream error, and fail-fast overflow', async () => {
    registerAccount('u-stdin-1', 'stdin@example.com');

    const exactBuf = makePatternBuffer(5 * MIB + 512 * KIB, 83);
    const okRes = await runCliHttp(
      [
        'upload',
        '-',
        '/stdin/exact.bin',
        '--size',
        String(exactBuf.byteLength),
        '--chunk-size',
        '2MiB',
        '--json',
      ],
      { stdin: exactBuf }
    );
    const okContract = assertJsonCliContract<{
      status: string;
      sizeBytes: number;
      fastPath: boolean;
    }>(okRes, { expectExitCode: 0 });
    assert.equal(okContract.stdoutJson?.status, 'uploaded');
    assert.equal(okContract.stdoutJson?.fastPath, false);
    assert.equal(okContract.stdoutJson?.sizeBytes, exactBuf.byteLength);

    const storedExact = env.sqlite
      .prepare('SELECT drive_file_id as driveFileId, hash FROM files WHERE virtual_path = ?')
      .get('/stdin/exact.bin') as { driveFileId: string; hash: string } | undefined;
    assert.ok(storedExact);
    assert.equal(storedExact.hash, md5Hex(exactBuf));

    const shortBuf = makePatternBuffer(5 * MIB + 256 * KIB, 89);
    const shortRes = await runCliHttp(
      [
        'upload',
        '-',
        '/stdin/short.bin',
        '--size',
        String(exactBuf.byteLength),
        '--chunk-size',
        '2MiB',
        '--json',
      ],
      { stdin: shortBuf }
    );
    const shortContract = assertJsonCliContract(shortRes, { expectExitCode: 2 });
    assert.equal(shortContract.errorEnvelope?.error.code, 'VALIDATION_ERROR');

    const declaredOverflowSize = 5 * MIB + 256 * KIB;
    const chunkStep = 256 * KIB;
    const maxStreamBytes = 128 * MIB;
    let producedBytes = 0;
    const chunkData = Buffer.alloc(chunkStep, 0xab);

    const overflowStream = new Readable({
      read() {
        if (producedBytes >= maxStreamBytes) {
          this.push(null);
          return;
        }
        producedBytes += chunkStep;
        this.push(chunkData);
      },
    });

    const overflowRes = await runCliHttp(
      [
        'upload',
        '-',
        '/stdin/overflow.bin',
        '--size',
        String(declaredOverflowSize),
        '--chunk-size',
        '2MiB',
        '--json',
      ],
      { stdin: overflowStream }
    );
    overflowStream.destroy();

    const overflowContract = assertJsonCliContract(overflowRes, { expectExitCode: 2 });
    assert.equal(overflowContract.errorEnvelope?.error.code, 'VALIDATION_ERROR');
    assert.ok(
      producedBytes < 32 * MIB,
      `Expected fail-fast abort before buffering full 128 MiB stream, but stream produced ${producedBytes} bytes`
    );
  });

  it('checks the final file with --verify-only and skips only matching checksums', async () => {
    const account = registerAccount('verify', 'verify@example.com');
    const virtualPath = '/verify.bin';
    const content = makePatternBuffer(32 * KIB);
    const file = seedIndexedFile({ account, virtualPath, content });
    const dest = path.join(workDir, 'verify.bin');
    const verify = (target: string) => runCliHttp(['download', virtualPath, target, '--verify-only', '--json']);
    const missing = path.join(workDir, 'missing');
    assertJsonCliContract(await verify(path.join(missing, 'file.bin')), { expectExitCode: 6 });
    assert.equal(fs.existsSync(missing), false);
    assertJsonCliContract(await verify('-'), { expectExitCode: 2 });
    fs.writeFileSync(dest, content);
    fs.writeFileSync(`${dest}.part`, 'previous');
    fs.writeFileSync(`${dest}.part.meta.json`, 'untouched');
    const mtime = fs.statSync(dest).mtimeMs;
    const normal = await runCliHttp(['download', virtualPath, dest, '--json']);
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const updateHash = env.sqlite.prepare('UPDATE files SET hash = ? WHERE id = ?');
    updateHash.run(sha, file.fileId);
    for (const [result, algorithm] of [[normal, 'md5'], [await verify(workDir), 'sha256']] as const) {
      const { stdoutJson, stderrRecords } = assertJsonCliContract(result, { expectExitCode: 0 });
      assert.equal(stdoutJson?.hashVerified, true);
      assert.equal(stdoutJson?.hashAlgorithm, algorithm);
      assert.equal(stdoutJson?.skipped, true);
      assert.equal(stdoutJson?.resumedFromBytes, 0);
      assert.equal(getEventsByName(stderrRecords, 'download_start').length, 0);
      assert.equal(getEventsByName(stderrRecords, 'verify_complete')[0].partPath, dest);
    }
    assert.equal(fs.statSync(dest).mtimeMs, mtime);
    for (const hash of [null, 'unknown']) {
      updateHash.run(hash, file.fileId);
      const failure = assertJsonCliContract(await verify(dest), { expectExitCode: 1 });
      assert.match(failure.errorEnvelope?.error.message ?? '', /supported checksum/);
    }
    updateHash.run(file.hash, file.fileId);
    for (const local of [Buffer.alloc(12), Buffer.alloc(content.length)]) {
      fs.writeFileSync(dest, local);
      const failure = assertJsonCliContract(await verify(dest), { expectExitCode: 1 });
      assert.match(failure.errorEnvelope?.error.message ?? '', /mismatch/);
      assert.deepEqual(fs.readFileSync(dest), local);
    }
    assert.equal(fs.readFileSync(`${dest}.part`, 'utf8'), 'previous');
    assert.equal(fs.readFileSync(`${dest}.part.meta.json`, 'utf8'), 'untouched');
    const pathPrefix = `/drive/v3/files/${file.driveFileId}`;
    assert.equal(fakeDrive.getRequests({ pathPrefix }).length, 0);
    const replace = await runCliHttp(['download', virtualPath, dest, '--json']);
    assert.equal(assertJsonCliContract(replace, { expectExitCode: 0 }).stdoutJson?.skipped, false);
    assert.equal(fakeDrive.getRequests({ pathPrefix }).length, 1);
    assert.deepEqual(fs.readFileSync(dest), content);
  });

  it('resumes a dropped download from settled bytes and reports interval rates', async () => {
    const account = registerAccount('drop', 'drop@example.com');
    const content = makePatternBuffer(8 * MIB);
    const virtualPath = '/drop.bin';
    const file = seedIndexedFile({ account, virtualPath, content });
    const pathPrefix = `/drive/v3/files/${file.driveFileId}`;
    fakeDrive.addFault({ method: 'GET', pathPrefix, abortSocket: 'midStream', once: true });
    const dir = path.join(workDir, 'new-dir');
    const dest = path.join(dir, 'drop.bin');
    const result = await runCliHttp(
      ['download', '--stdin', dir, '--json', '--progress-interval=1ms'],
      { stdin: `${virtualPath}\n` }
    );
    const { stderrRecords, stdoutJson } = assertJsonCliContract(result, { expectExitCode: 0 });
    const retries = getEventsByName(stderrRecords, 'download_retry');
    assert.equal(retries.length, 1);
    const offset = Number(retries[0].resumedFromBytes);
    assert.ok(offset > 0 && offset < content.length);
    assert.equal(stdoutJson?.resumedFromBytes, offset);
    assert.equal(stdoutJson?.hashVerified, true);
    assert.equal(stdoutJson?.skipped, false);
    const requests = fakeDrive.getRequests({ method: 'GET', pathPrefix });
    assert.deepEqual(requests.map((r) => r.headers.range), [undefined, `bytes=${offset}-`]);
    assert.deepEqual(fs.readFileSync(dest), content);
    assert.deepEqual(fs.readdirSync(dir), ['drop.bin']);

    const starts = getEventsByName(stderrRecords, 'download_start');
    assert.equal(starts.length, 2);
    const samples = getEventsByName(stderrRecords.slice(stderrRecords.indexOf(starts[1])), 'download_progress');
    assert.ok(samples.length >= 2);
    for (let i = 1; i < samples.length; i++) {
      const bytes = Number(samples[i].currentBytes) - Number(samples[i - 1].currentBytes);
      const ms = Number(samples[i].ts) - Number(samples[i - 1].ts);
      assert.equal(samples[i].speedBytesPerSec, Math.round(bytes * 1000 / ms));
    }
  });

  it('bounds disk retries, preserves a resumable prefix, and never replays stdout', async () => {
    const account = registerAccount('retry-download', 'retry-download@example.com');
    const content = makePatternBuffer(4 * MIB);
    const virtualPath = '/retry-download.bin';
    const file = seedIndexedFile({ account, virtualPath, content });
    const pathPrefix = `/drive/v3/files/${file.driveFileId}`;
    const dest = path.join(workDir, 'retry-download.bin');
    const partPath = `${dest}.part`;
    fakeDrive.addFault({ method: 'GET', pathPrefix, abortSocket: 'midStream', remaining: 4 });
    const failed = await runCliHttp(['download', virtualPath, dest, '--json']);
    const { errorEnvelope, stderrRecords } = assertJsonCliContract(failed, { expectExitCode: 5 });
    assert.equal(errorEnvelope?.error.code, 'UPSTREAM_ERROR');
    assert.match(errorEnvelope?.error.hint ?? '', /resume/);
    const saved = fs.readFileSync(partPath);
    assert.ok(saved.length > 0 && saved.length < content.length);
    assert.deepEqual(saved, content.subarray(0, saved.length));
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(errorEnvelope?.error.details, {
      fileId: file.fileId, virtualPath, destPath: dest, partPath, totalBytes: content.length,
      resumedFromBytes: saved.length, attempts: 3,
    });
    assert.deepEqual(getEventsByName(stderrRecords, 'download_retry').map((e) =>
      [e.attempt, e.maxAttempts, e.delayMs]), [[2, 3, 250], [3, 3, 500]]);
    assert.equal(fakeDrive.getRequests({ pathPrefix }).length, 3);
    const stdout = await runCliHttp(['download', virtualPath, '-']);
    assert.equal(stdout.exitCode, 5);
    assert.ok(stdout.stdoutBuffer.length > 0 && stdout.stdoutBuffer.length < content.length);
    assert.deepEqual(stdout.stdoutBuffer, content.subarray(0, stdout.stdoutBuffer.length));
    assert.equal(fakeDrive.getRequests({ pathPrefix }).length, 4);
    const rerun = await runCliHttp(['download', virtualPath, dest, '--json']);
    assert.equal(assertJsonCliContract(rerun, { expectExitCode: 0 }).stdoutJson?.resumedFromBytes, saved.length);
    assert.deepEqual(fs.readFileSync(dest), content);
  });

  it('Bug #12: download HTTP 206 resume validates Content-Range start before appending to .part', async () => {
    const acc = registerAccount('d-206-1', 'dl206@example.com');

    const payload = makePatternBuffer(256 * KIB, 101);
    const seeded = seedIndexedFile({
      account: acc,
      virtualPath: '/downloads/resume.bin',
      content: payload,
    });

    const destPath = path.join(workDir, 'resume.bin');
    const partPath = `${destPath}.part`;
    const metaPath = `${destPath}.part.meta.json`;
    const prefixLen = 64 * KIB;
    fs.writeFileSync(partPath, payload.subarray(0, prefixLen));
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        fileId: seeded.fileId,
        driveFileId: seeded.driveFileId,
        sizeBytes: seeded.sizeBytes,
        hash: seeded.hash,
        poolId: 1,
      }),
      'utf8'
    );

    const resumeRes = await runCliHttp(['download', '/downloads/resume.bin', destPath, '--json']);
    const resumeContract = assertJsonCliContract<{
      resumedFromBytes: number;
      hashVerified: boolean;
      sizeBytes: number;
    }>(resumeRes, { expectExitCode: 0 });
    assert.equal(resumeContract.stdoutJson?.resumedFromBytes, prefixLen);
    assert.equal(resumeContract.stdoutJson?.hashVerified, true);
    assert.equal(resumeContract.stdoutJson?.sizeBytes, payload.byteLength);
    assert.ok(fs.readFileSync(destPath).equals(payload));
    assert.equal(fs.existsSync(partPath), false);
    assert.equal(fs.existsSync(metaPath), false);

    const mediaReqs = fakeDrive.getRequests({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${seeded.driveFileId}`,
    });
    assert.ok(
      mediaReqs.some((r) => r.headers.range === `bytes=${prefixLen}-`),
      'Expected Range header starting at .part offset'
    );

    const asciiBody = makeAsciiPattern(4096);
    const noHashSeeded = seedIndexedFile({
      account: acc,
      virtualPath: '/downloads/mismatched.txt',
      content: asciiBody,
      storeHash: false,
    });

    const badDest = path.join(workDir, 'mismatched.txt');
    const badPart = `${badDest}.part`;
    const badMeta = `${badDest}.part.meta.json`;
    const badPrefixLen = 1024;
    fs.writeFileSync(badPart, asciiBody.slice(0, badPrefixLen), 'utf8');
    fs.writeFileSync(
      badMeta,
      JSON.stringify({
        fileId: noHashSeeded.fileId,
        driveFileId: noHashSeeded.driveFileId,
        sizeBytes: noHashSeeded.sizeBytes,
        hash: null,
        poolId: 1,
      }),
      'utf8'
    );

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${noHashSeeded.driveFileId}`,
      queryMatch: { alt: 'media' },
      once: true,
      status: 206,
      headers: {
        'Content-Range': 'bytes 0-3071/4096',
      },
      body: asciiBody.slice(0, 3072),
    });

    const mismatchRes = await runCliHttp([
      'download',
      '/downloads/mismatched.txt',
      badDest,
      '--json',
    ]);
    const mismatchContract = assertJsonCliContract(mismatchRes, { expectExitCode: 1 });
    assert.equal(mismatchContract.errorEnvelope?.error.code, 'RUNTIME_ERROR');
    assert.equal(getEventsByName(mismatchContract.stderrRecords, 'download_retry').length, 0);
    assert.match(mismatchContract.errorEnvelope?.error.message ?? '', /Content-Range/i);
    assert.equal(
      fs.statSync(badPart).size,
      badPrefixLen,
      'Mismatched 206 Content-Range must not append bytes to .part'
    );
    assert.equal(fs.existsSync(badDest), false);

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${noHashSeeded.driveFileId}`,
      queryMatch: { alt: 'media' },
      once: true,
      status: 206,
      body: asciiBody.slice(badPrefixLen),
    });

    const missingCrRes = await runCliHttp([
      'download',
      '/downloads/mismatched.txt',
      badDest,
      '--json',
    ]);
    const missingCrContract = assertJsonCliContract(missingCrRes, { expectExitCode: 1 });
    assert.match(missingCrContract.errorEnvelope?.error.message ?? '', /Content-Range/i);
    assert.equal(fs.statSync(badPart).size, badPrefixLen);
  });

  it('handles HTTP 200 truncate-to-0 fallback, 0-byte no-Range download, and corrupt .part MD5 auto-recovery', async () => {
    const acc = registerAccount('d-edge-1', 'dledge@example.com');

    const fullAscii = makeAsciiPattern(8192);
    const seeded200 = seedIndexedFile({
      account: acc,
      virtualPath: '/edge/fallback200.txt',
      content: fullAscii,
    });

    const dest200 = path.join(workDir, 'fallback200.txt');
    fs.writeFileSync(`${dest200}.part`, 'Z'.repeat(1024), 'utf8');
    fs.writeFileSync(
      `${dest200}.part.meta.json`,
      JSON.stringify({
        fileId: seeded200.fileId,
        driveFileId: seeded200.driveFileId,
        sizeBytes: seeded200.sizeBytes,
        hash: seeded200.hash,
        poolId: 1,
      }),
      'utf8'
    );

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${seeded200.driveFileId}`,
      queryMatch: { alt: 'media' },
      once: true,
      status: 200,
      body: fullAscii,
    });

    const res200 = await runCliHttp(['download', '/edge/fallback200.txt', dest200, '--json']);
    const contract200 = assertJsonCliContract<{
      resumedFromBytes: number;
      hashVerified: boolean;
    }>(res200, { expectExitCode: 0 });
    assert.equal(contract200.stdoutJson?.resumedFromBytes, 0);
    assert.equal(contract200.stdoutJson?.hashVerified, true);
    assert.equal(fs.readFileSync(dest200, 'utf8'), fullAscii);

    fakeDrive.clearRequests();
    seedIndexedFile({
      account: acc,
      virtualPath: '/edge/empty.bin',
      content: Buffer.alloc(0),
    });
    const destEmpty = path.join(workDir, 'empty.bin');
    const emptyRes = await runCliHttp(['download', '/edge/empty.bin', destEmpty, '--json']);
    const emptyContract = assertJsonCliContract<{ sizeBytes: number }>(emptyRes, {
      expectExitCode: 0,
    });
    assert.equal(emptyContract.stdoutJson?.sizeBytes, 0);
    assert.equal(fs.statSync(destEmpty).size, 0);
    const anyRangeReq = fakeDrive
      .getRequests({ method: 'GET' })
      .some((r) => typeof r.headers.range === 'string');
    assert.equal(anyRangeReq, false, '0-byte download must never send a Range header');

    const goodPayload = makePatternBuffer(128 * KIB, 131);
    const seededCorrupt = seedIndexedFile({
      account: acc,
      virtualPath: '/edge/corrupt.bin',
      content: goodPayload,
    });
    const destCorrupt = path.join(workDir, 'corrupt.bin');
    fs.writeFileSync(`${destCorrupt}.part`, Buffer.alloc(goodPayload.byteLength, 0x00));
    fs.writeFileSync(
      `${destCorrupt}.part.meta.json`,
      JSON.stringify({
        fileId: seededCorrupt.fileId,
        driveFileId: seededCorrupt.driveFileId,
        sizeBytes: seededCorrupt.sizeBytes,
        hash: seededCorrupt.hash,
        poolId: 1,
      }),
      'utf8'
    );

    const corruptRes = await runCliHttp(['download', '/edge/corrupt.bin', destCorrupt, '--json']);
    const corruptContract = assertJsonCliContract<{
      resumedFromBytes: number;
      hashVerified: boolean;
    }>(corruptRes, { expectExitCode: 0 });
    assert.equal(corruptContract.stdoutJson?.resumedFromBytes, 0);
    assert.equal(corruptContract.stdoutJson?.hashVerified, true);
    assert.ok(fs.readFileSync(destCorrupt).equals(goodPayload));
    assert.equal(fs.existsSync(`${destCorrupt}.part`), false);
  });

  it('Bug #13: single-folder download honors localLooksLikeDir, stdout (-) verifies binary, and --progress-interval controls NDJSON', async () => {
    const acc = registerAccount('d-dir-1', 'dldir@example.com');

    seedIndexedFile({
      account: acc,
      virtualPath: '/reports/q1.txt',
      content: 'quarter-1',
    });
    seedIndexedFile({
      account: acc,
      virtualPath: '/reports/nested/q2.txt',
      content: 'quarter-2',
    });

    const existingDir = path.join(workDir, 'existing-target');
    fs.mkdirSync(existingDir, { recursive: true });
    const dirRes = await runCliHttp(['download', '/reports', existingDir, '--json']);
    assertJsonCliContract(dirRes, { expectExitCode: 0 });
    assert.equal(fs.readFileSync(path.join(existingDir, 'reports', 'q1.txt'), 'utf8'), 'quarter-1');
    assert.equal(
      fs.readFileSync(path.join(existingDir, 'reports', 'nested', 'q2.txt'), 'utf8'),
      'quarter-2'
    );
    assert.equal(fs.existsSync(path.join(existingDir, 'q1.txt')), false);

    const slashTarget = path.join(workDir, 'slash-target');
    const slashRes = await runCliHttp(['download', '/reports', `${slashTarget}/`, '--json']);
    assertJsonCliContract(slashRes, { expectExitCode: 0 });
    assert.equal(fs.readFileSync(path.join(slashTarget, 'reports', 'q1.txt'), 'utf8'), 'quarter-1');

    const renamedTarget = path.join(workDir, 'renamed-reports');
    const renamedRes = await runCliHttp(['download', '/reports', renamedTarget, '--json']);
    assertJsonCliContract(renamedRes, { expectExitCode: 0 });
    assert.equal(fs.readFileSync(path.join(renamedTarget, 'q1.txt'), 'utf8'), 'quarter-1');

    const binaryPayload = makePatternBuffer(96 * KIB, 211);
    binaryPayload[0] = 0x00;
    binaryPayload[1] = 0x80;
    binaryPayload[2] = 0xff;
    binaryPayload[3] = 0xfe;
    seedIndexedFile({
      account: acc,
      virtualPath: '/binary/raw.bin',
      content: binaryPayload,
    });

    const stdoutRes = await runCliHttp(['download', '/binary/raw.bin', '-']);
    assert.equal(stdoutRes.exitCode, 0, `stderr:\n${stdoutRes.stderr}`);
    assert.ok(stdoutRes.stdoutBuffer.equals(binaryPayload), 'stdout binary bytes must match exactly');

    const bigDownloadBuf = makePatternBuffer(2 * MIB, 223);
    seedIndexedFile({
      account: acc,
      virtualPath: '/binary/events.bin',
      content: bigDownloadBuf,
    });

    const zeroIntervalDest = path.join(workDir, 'events-zero.bin');
    const zeroIntervalRes = await runCliHttp([
      'download',
      '/binary/events.bin',
      zeroIntervalDest,
      '--progress-interval',
      '0',
      '--json',
    ]);
    const zeroIntervalContract = assertJsonCliContract(zeroIntervalRes, { expectExitCode: 0 });
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'download_start').length, 1);
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'download_progress').length, 0);
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'download_complete').length, 1);
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'verify_start').length, 1);
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'verify_progress').length, 0);
    assert.equal(getEventsByName(zeroIntervalContract.stderrRecords, 'verify_complete').length, 1);
  });

  it('account move-pool evacuation previews source-pool headroom, daily budgets, reservations, and file limits', async () => {
    const src = registerAccount('mp-plan-src', 'move-plan-source@example.com');
    const dst = registerAccount('mp-plan-dst', 'move-plan-target@example.com', {
      quotaUsedBytes: QUOTA_15GB - SAFETY_BUFFER_BYTES,
    });
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '.tsubasa-archive')").run();
    const file = seedIndexedFile({ account: src, virtualPath: '/preview.bin', content: 'preview-size' });
    const args = ['account', 'move-pool', src.accountId, '--to', 'archive', '--evacuate', '--dry-run', '--json'];
    const preview = async () => {
      const result = assertJsonCliContract<{
        canMove: boolean;
        blockedReason: string | null;
        willEvacuateFirst: boolean;
        evacuation: {
          canProceed: boolean;
          poolId: number;
          totalItems: number;
          dailyCapPauseExpected: boolean;
          willDisableSource: boolean;
          targetAccountSummary: Array<{ accountId: string | null }>;
        };
      }>(await runCliHttp(args), { expectExitCode: 0 });
      assert.ok(result.stdoutJson);
      assert.equal(result.stdoutJson.canMove, result.stdoutJson.evacuation.canProceed);
      assert.equal(result.stdoutJson.evacuation.poolId, 1);
      assert.equal(result.stdoutJson.evacuation.totalItems, 1);
      assert.equal(result.stdoutJson.evacuation.willDisableSource, true);
      return result.stdoutJson;
    };

    const noHeadroom = await preview();
    assert.equal(noHeadroom.canMove, false);
    assert.equal(noHeadroom.willEvacuateFirst, false);
    assert.match(noHeadroom.blockedReason ?? '', /headroom|storage/i);
    assertJsonCliContract(await runCliHttp(args.filter((arg) => arg !== '--dry-run')), { expectExitCode: 3 });

    env.sqlite.prepare('UPDATE accounts SET quota_used_bytes = 0 WHERE id = ?').run(dst.accountId);
    env.sqlite.prepare("INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp) VALUES ('move-daily', ?, 'upload', ?, ?)")
      .run(dst.accountId, DAILY_CAP_750GB, Date.now());
    const noDailyBudget = await preview();
    assert.equal(noDailyBudget.canMove, false);
    assert.equal(noDailyBudget.willEvacuateFirst, false);
    assert.equal(noDailyBudget.evacuation.dailyCapPauseExpected, true);
    assert.match(noDailyBudget.blockedReason ?? '', /daily|transfer|quota/i);
    env.sqlite.prepare("DELETE FROM transfer_logs WHERE id = 'move-daily'").run();

    const { reserveAccountCapacity } = await import('../../src/server/storage/quota.js');
    const release = reserveAccountCapacity(dst.accountId, QUOTA_15GB - SAFETY_BUFFER_BYTES);
    try {
      assert.equal((await preview()).canMove, false);
    } finally {
      release();
    }
    const allowed = await preview();
    assert.equal(allowed.canMove, true);
    assert.equal(allowed.blockedReason, null);
    assert.equal(allowed.willEvacuateFirst, true);
    assert.deepEqual(allowed.evacuation.targetAccountSummary.map((target) => target.accountId), [dst.accountId]);

    env.sqlite.prepare('UPDATE files SET size_bytes = ? WHERE id = ?').run(MAX_SINGLE_FILE_BYTES + 1, file.fileId);
    const tooLarge = await preview();
    assert.equal(tooLarge.canMove, false);
    assert.match(tooLarge.blockedReason ?? '', /ceiling|file size/i);
    assert.deepEqual(env.sqlite.prepare('SELECT pool_id, is_disabled FROM accounts WHERE id = ?').get(src.accountId), { pool_id: 1, is_disabled: 0 });
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM transfer_jobs').get() as { count: number }).count, 0);
    assert.equal(fakeDrive.getRequests({ method: 'POST' }).filter((request) => request.path.includes('/copy')).length, 0);
  });

  it('account move-pool rejects conflicting modes and avoids evacuating an account already in its destination pool', async () => {
    const src = registerAccount('mp-noop-src', 'move-noop@example.com');
    const file = seedIndexedFile({ account: src, virtualPath: '/keep.bin', content: 'keep-in-place' });
    const mixed = await runCliHttp(['account', 'move-pool', src.accountId, '--to', '1', '--with-files', '--evacuate', '--json']);
    const mixedContract = assertJsonCliContract(mixed, { expectExitCode: 2 });
    assert.match(mixedContract.errorEnvelope?.error.message ?? '', /--with-files.*--evacuate|--evacuate.*--with-files/);
    fakeDrive.clearRequests();
    for (const mode of ['--evacuate', '--with-files']) {
      for (const dryRun of [true, false]) {
        const result = await runCliHttp(['account', 'move-pool', src.accountId, '--to', '1', mode, ...(dryRun ? ['--dry-run'] : []), '--json']);
        const contract = assertJsonCliContract<{ unchanged: boolean; canMove: boolean; willEvacuateFirst: boolean }>(result, { expectExitCode: 0 });
        assert.equal(contract.stdoutJson?.unchanged, true);
        if (dryRun) {
          assert.equal(contract.stdoutJson?.canMove, true);
          assert.equal(contract.stdoutJson?.willEvacuateFirst, false);
        }
      }
    }
    assert.equal(fakeDrive.getRequests().length, 0);
    assert.deepEqual(env.sqlite.prepare('SELECT pool_id, is_disabled FROM accounts WHERE id = ?').get(src.accountId), { pool_id: 1, is_disabled: 0 });
    assert.equal((env.sqlite.prepare('SELECT account_id FROM files WHERE id = ?').get(file.fileId) as { account_id: string }).account_id, src.accountId);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM transfer_jobs').get() as { count: number }).count, 0);
  });

  it('account move-pool --with-files carries nested files and trash without copying bytes, and repeated account moves survive sync', async () => {
    const src = registerAccount('mp-carry-src', 'move-carry@example.com', { quotaUsedBytes: QUOTA_15GB });
    const sibling = registerAccount('mp-carry-sibling', 'move-sibling@example.com');
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')").run();
    const target = registerAccount('mp-carry-target', 'move-target@example.com', { poolId: 2 });
    for (const account of [src, sibling, target]) {
      fakeDrive.mutateFile(account.email, account.tsubasaRootFolderId, { name: `_Tsubasa~ Pool ${account === target ? 2 : 1}` });
    }
    env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(src.accountId);
    const nested = seedAccountMoveFile({ account: src, virtualPath: '/shared/nested/recording.bin', content: 'keep-drive-file-and-hash' });
    const trashed = seedAccountMoveFile({ account: src, virtualPath: '/trash/old.bin', content: 'keep-trashed-file', trashed: true });
    const remaining = seedAccountMoveFile({ account: sibling, virtualPath: '/shared/remaining.bin', content: 'sibling-stays-before-repeat' });
    const siblingParent = fakeDrive.getFile(remaining.driveFileId)?.parents[0];
    assert.ok(siblingParent);
    const siblingEmpty = fakeDrive.seedFolder(sibling.email, { name: 'nested', parents: [siblingParent] });
    const { setDriveFolderPath, getDriveFolderPath } = await import('../../src/server/db/driveFolderPaths.js');
    setDriveFolderPath(sibling.accountId, sibling.tsubasaRootFolderId, siblingParent, '/shared');
    setDriveFolderPath(sibling.accountId, sibling.tsubasaRootFolderId, siblingEmpty.id, '/shared/nested');
    const assertListings = async (poolId: number, dir: string, expected: string[]) => {
      const params = new URLSearchParams({ mode: 'dir', poolId: String(poolId), path: dir });
      const response = await fetch(`${server.url}/api/files?${params}`);
      assert.equal(response.status, 200);
      type Entry = { virtualPath: string };
      const api = await response.json() as { files: Entry[]; folders: Entry[] };
      const paths = [
        ...api.files.map((file) => `file:${file.virtualPath}`),
        ...api.folders.map((folder) => `folder:${folder.virtualPath}`),
      ].sort();
      assert.deepEqual(paths, expected);
      const cli = assertJsonCliContract<{ items: Array<Entry & { kind: string }> }>(
        await runCliHttp(['ls', dir, '--pool', String(poolId), '--json']), { expectExitCode: 0 }
      );
      assert.deepEqual(cli.stdoutJson?.items.map((item) => `${item.kind}:${item.virtualPath}`).sort(), paths);
    };
    const targetFile = seedAccountMoveFile({ account: target, poolId: 2, virtualPath: '/shared/target.bin', content: 'existing-target-file' });
    const unmanagedEmpty = fakeDrive.seedFolder(src.email, { name: 'unmanaged-empty', parents: [src.tsubasaRootFolderId] });
    const managedParent = fakeDrive.seedFolder(src.email, { name: 'managed-parent', parents: [src.tsubasaRootFolderId] });
    const managedEmpty = fakeDrive.seedFolder(src.email, {
      name: 'managed-empty',
      parents: [managedParent.id],
      appProperties: { tsubasa_managed: 'true' },
    });
    const assertEmptyFolderParity = () => {
      assert.equal(env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 2 AND virtual_path = '/unmanaged-empty'").get(), undefined);
      for (const [folder, virtualPath, parentId] of [
        [unmanagedEmpty, '/unmanaged-empty', src.tsubasaRootFolderId],
        [managedParent, '/managed-parent', src.tsubasaRootFolderId],
        [managedEmpty, '/managed-parent/managed-empty', managedParent.id],
      ] as const) {
        const remote = fakeDrive.getFile(folder.id);
        assert.ok(remote);
        assert.equal(remote.trashed, false);
        assert.deepEqual(remote.parents, [parentId]);
        assert.equal(remote.name, path.posix.basename(virtualPath));
        assert.equal(remote.appProperties.tsubasa_managed, folder === managedEmpty ? 'true' : undefined);
        assert.deepEqual(env.sqlite.prepare('SELECT virtual_path FROM drive_folder_paths WHERE account_id = ? AND root_folder_id = ? AND drive_folder_id = ?').get(src.accountId, src.tsubasaRootFolderId, folder.id), { virtual_path: virtualPath });
      }
      assert.ok(env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 2 AND virtual_path = '/managed-parent'").get());
      assert.ok(env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 2 AND virtual_path = '/managed-parent/managed-empty'").get());
    };
    const args = ['account', 'move-pool', src.accountId, '--to', 'archive', '--with-files', '--json'];
    fakeDrive.clearRequests();
    const dry = assertJsonCliContract<{ canMove: boolean; fileCount: number; trashedFileCount: number; totalBytes: number }>(await runCliHttp([...args, '--dry-run']), { expectExitCode: 0 });
    assert.equal(dry.stdoutJson?.canMove, true);
    assert.equal(dry.stdoutJson?.fileCount, 2);
    assert.equal(dry.stdoutJson?.trashedFileCount, 1);
    assert.equal(dry.stdoutJson?.totalBytes, nested.sizeBytes + trashed.sizeBytes);
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(src.accountId) as { pool_id: number }).pool_id, 1);
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 1');
    assert.equal(fakeDrive.getRequests().filter((request) => request.method !== 'GET').length, 0);

    const moved = assertJsonCliContract<{ fileCount: number; rootFolderId: string; poolId: number }>(await runCliHttp(args), { expectExitCode: 0 });
    assert.equal(moved.stdoutJson?.fileCount, 2);
    assert.equal(moved.stdoutJson?.rootFolderId, src.tsubasaRootFolderId);
    assert.equal(moved.stdoutJson?.poolId, 2);
    assertEmptyFolderParity();
    assert.deepEqual(env.sqlite.prepare('SELECT pool_id, is_disabled, root_folder_id FROM accounts WHERE id = ?').get(src.accountId), { pool_id: 2, is_disabled: 1, root_folder_id: src.tsubasaRootFolderId });
    for (const [file, virtualPath, isTrashed] of [[nested, '/shared/nested/recording.bin', 0], [trashed, '/trash/old.bin', 1]] as const) {
      const row = env.sqlite.prepare('SELECT pool_id, account_id, drive_file_id, hash, is_trashed, folder_id FROM files WHERE id = ?').get(file.fileId) as { pool_id: number; account_id: string; drive_file_id: string; hash: string; is_trashed: number; folder_id: string };
      assert.equal(row.pool_id, 2);
      assert.equal(row.account_id, src.accountId);
      assert.equal(row.drive_file_id, file.driveFileId);
      assert.equal(row.hash, file.hash);
      assert.equal(row.is_trashed, isTrashed);
      assert.deepEqual(env.sqlite.prepare('SELECT pool_id, virtual_path FROM folders WHERE id = ?').get(row.folder_id), { pool_id: 2, virtual_path: path.posix.dirname(virtualPath) });
      const remote = fakeDrive.getFile(file.driveFileId);
      assert.ok(remote);
      assert.equal(md5Hex(remote.content), file.hash);
      assert.equal(remote.trashed, Boolean(isTrashed));
      assert.equal(fakeDrive.getFile(remote.parents[0])?.trashed, false);
    }
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 2');
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM files WHERE id = ?').get(remaining.fileId) as { pool_id: number }).pool_id, 1);
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM files WHERE id = ?').get(targetFile.fileId) as { pool_id: number }).pool_id, 2);
    assert.ok(env.sqlite.prepare("SELECT id FROM folders WHERE pool_id = 1 AND virtual_path = '/shared'").get());
    for (const prunedPath of ['/shared/nested', '/trash', '/managed-parent', '/managed-parent/managed-empty']) {
      assert.equal(env.sqlite.prepare('SELECT id FROM folders WHERE pool_id = 1 AND virtual_path = ?').get(prunedPath), undefined);
    }
    assert.equal(fakeDrive.getRequests().filter((request) => request.method === 'DELETE' || request.path.includes('/copy') || request.path.includes('/upload/')).length, 0);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM transfer_logs').get() as { count: number }).count, 0);

    const { drainOutbox } = await import('../../src/server/drive/outbox/worker.js');
    const drained = await drainOutbox({ timeoutMs: 5_000 });
    assert.equal(drained.drained, true);
    assert.equal(drained.dead, 0);
    assert.equal(fakeDrive.getFile(siblingEmpty.id)?.trashed, true);
    assert.equal(getDriveFolderPath(sibling.accountId, sibling.tsubasaRootFolderId, siblingEmpty.id), undefined);
    assert.equal(getDriveFolderPath(sibling.accountId, sibling.tsubasaRootFolderId, siblingParent), '/shared');
    assert.equal(fakeDrive.getFile(siblingParent)?.trashed, false);
    assertEmptyFolderParity();
    await assertListings(1, '/', ['folder:/shared']);
    await assertListings(1, '/shared', ['file:/shared/remaining.bin']);
    await assertListings(2, '/', ['folder:/managed-parent', 'folder:/shared', 'folder:/trash']);
    await assertListings(2, '/shared', ['file:/shared/target.bin', 'folder:/shared/nested']);
    await assertListings(2, '/shared/nested', ['file:/shared/nested/recording.bin']);
    await assertListings(2, '/trash', []);

    assertJsonCliContract(await runCliHttp(['account', 'move-pool', sibling.accountId, '--to', 'archive', '--with-files', '--json']), { expectExitCode: 0 });
    const { runColdReconciliation } = await import('../../src/server/drive/sync/cold.js');
    const { runIncrementalSync } = await import('../../src/server/drive/sync/delta.js');
    await runColdReconciliation(src.accountId);
    assertEmptyFolderParity();
    await runIncrementalSync(src.accountId);
    assertEmptyFolderParity();
    await runColdReconciliation(sibling.accountId);
    for (const file of [nested, trashed, remaining, targetFile]) {
      const row = env.sqlite.prepare('SELECT pool_id, drive_file_id FROM files WHERE id = ?').get(file.fileId) as { pool_id: number; drive_file_id: string } | undefined;
      assert.ok(row);
      assert.equal(row.pool_id, 2);
      assert.equal(row.drive_file_id, file.driveFileId);
    }
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM files WHERE pool_id = 1').get() as { count: number }).count, 0);
    await assertListings(1, '/', []);
    await assertListings(2, '/shared', ['file:/shared/remaining.bin', 'file:/shared/target.bin', 'folder:/shared/nested']);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM folders WHERE pool_id = 1').get() as { count: number }).count, 0);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM transfer_logs').get() as { count: number }).count, 0);
  });

  it('account list and show report movePoolMode while keeping canSwitchPool empty-only', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool, sort_order) VALUES (2, 'Share Pool', 'share', '_Tsubasa~ Pool share', 1, 999)").run();
    const emptyAcc = registerAccount('mode-empty', 'mode-empty@example.com', { poolId: 1 });
    const populatedAcc = registerAccount('mode-populated', 'mode-populated@example.com', { poolId: 1 });
    const unauthAcc = registerAccount('mode-unauth', 'mode-unauth@example.com', { poolId: 1 });
    const shareAcc = registerAccount('mode-share', 'mode-share@example.com', { poolId: 2 });

    seedAccountMoveFile({ account: populatedAcc, virtualPath: '/docs/a.bin', content: 'populated-file' });
    seedAccountMoveFile({ account: unauthAcc, virtualPath: '/docs/b.bin', content: 'unauth-file' });
    seedIndexedFile({ account: shareAcc, poolId: 2, virtualPath: '/shared/link.bin', content: 'share-file' });
    fs.unlinkSync(path.join(env.homeDir, '.oauths', `${unauthAcc.accountId}.tokens.json`));
    const { authPool } = await import('../../src/server/drive/core/auth.js');
    authPool.scan();

    const listJson = assertJsonCliContract<{
      accounts: Array<{ accountId: string; canSwitchPool: boolean; movePoolMode: string }>;
    }>(await runCliHttp(['account', 'list', '--json']), { expectExitCode: 0 });
    const byId = new Map((listJson.stdoutJson?.accounts ?? []).map((row) => [row.accountId, row]));

    assert.equal(byId.get(emptyAcc.accountId)?.canSwitchPool, true);
    assert.equal(byId.get(emptyAcc.accountId)?.movePoolMode, 'empty');
    assert.equal(byId.get(populatedAcc.accountId)?.canSwitchPool, false);
    assert.equal(byId.get(populatedAcc.accountId)?.movePoolMode, 'with-files');
    assert.equal(byId.get(unauthAcc.accountId)?.canSwitchPool, false);
    assert.equal(byId.get(unauthAcc.accountId)?.movePoolMode, 'requires-auth');
    assert.equal(byId.get(shareAcc.accountId)?.canSwitchPool, false);
    assert.equal(byId.get(shareAcc.accountId)?.movePoolMode, 'share-pool');

    const listText = await runCliHttp(['account', 'list']);
    assert.equal(listText.exitCode, 0, listText.stderr);
    assert.match(listText.stdout, /\bMOVE\b/);
    assert.match(listText.stdout, /\bwith-files\b/);
    assert.match(listText.stdout, /\brequires-auth\b/);
    assert.match(listText.stdout, /\bshare-pool\b/);

    const showJson = assertJsonCliContract<{
      canSwitchPool: boolean;
      movePoolMode: string;
    }>(await runCliHttp(['account', 'show', populatedAcc.accountId, '--json']), { expectExitCode: 0 });
    assert.equal(showJson.stdoutJson?.canSwitchPool, false);
    assert.equal(showJson.stdoutJson?.movePoolMode, 'with-files');

    const showText = await runCliHttp(['account', 'show', populatedAcc.accountId]);
    assert.equal(showText.exitCode, 0, showText.stderr);
    assert.match(showText.stdout, /Move Pool:\s+with-files \(pass --with-files or --evacuate; preview with --dry-run\)/);
  });

  it('account move-pool supports --from-pool, multi-positional, and --stdin bulk moves with pre-flight guards and fail-fast details', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool, sort_order) VALUES (2, 'Recordings', 'recordings', '_Tsubasa~ Pool 2', 0, 2), (3, 'Staging', 'staging', '_Tsubasa~ Pool 3', 0, 3), (4, 'Empty Pool', 'empty-pool', '_Tsubasa~ Pool 4', 0, 4)").run();
    const recA = registerAccount('bulk-rec-a', 'bulk-rec-a@example.com', { poolId: 2 });
    const recB = registerAccount('bulk-rec-b', 'bulk-rec-b@example.com', { poolId: 2 });
    const stageA = registerAccount('bulk-stage-a', 'bulk-stage-a@example.com', { poolId: 3 });
    const stageB = registerAccount('bulk-stage-b', 'bulk-stage-b@example.com', { poolId: 3 });
    for (const acc of [recA, recB]) {
      fakeDrive.mutateFile(acc.email, acc.tsubasaRootFolderId, { name: '_Tsubasa~ Pool 2' });
    }
    for (const acc of [stageA, stageB]) {
      fakeDrive.mutateFile(acc.email, acc.tsubasaRootFolderId, { name: '_Tsubasa~ Pool 3' });
    }

    const fileA = seedAccountMoveFile({ account: recA, poolId: 2, virtualPath: '/Shows/Alpha/ep1.bin', content: 'rec-a-ep1' });
    const fileB = seedAccountMoveFile({ account: recB, poolId: 2, virtualPath: '/Shows/Beta/ep2.bin', content: 'rec-b-ep2', trashed: true });
    seedAccountMoveFile({ account: stageA, poolId: 3, virtualPath: '/Shows/Alpha/ep1.bin', content: 'colliding-stage-a' });
    seedAccountMoveFile({ account: stageB, poolId: 3, virtualPath: '/Clips/clip1.bin', content: 'stage-b-clip1' });

    const comboPos = assertJsonCliContract(await runCliHttp(['account', 'move-pool', recA.accountId, '--from-pool', 'recordings', '--to', '1', '--json']), { expectExitCode: 2 });
    assert.equal(comboPos.errorEnvelope?.error.code, 'USAGE_ERROR');
    const comboStdin = assertJsonCliContract(await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--stdin', '--to', '1', '--json'], { stdin: `${recA.accountId}\n` }), { expectExitCode: 2 });
    assert.equal(comboStdin.errorEnvelope?.error.code, 'USAGE_ERROR');
    const emptyFrom = assertJsonCliContract(await runCliHttp(['account', 'move-pool', '--from-pool=', '--to', '1', '--json']), { expectExitCode: 2 });
    assert.equal(emptyFrom.errorEnvelope?.error.code, 'USAGE_ERROR');
    const emptyTo = assertJsonCliContract(await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--to=', '--json']), { expectExitCode: 2 });
    assert.equal(emptyTo.errorEnvelope?.error.code, 'USAGE_ERROR');
    const globalPoolOnly = assertJsonCliContract(await runCliHttp(['--pool', 'recordings', 'account', 'move-pool', '--to', '1', '--with-files', '--json']), { expectExitCode: 2 });
    assert.equal(globalPoolOnly.errorEnvelope?.error.code, 'USAGE_ERROR');

    const emptyPoolMove = assertJsonCliContract<{ totalCount: number; movedCount: number; accounts: unknown[] }>(
      await runCliHttp(['account', 'move-pool', '--from-pool', 'empty-pool', '--to', '1', '--with-files', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(emptyPoolMove.stdoutJson?.totalCount, 0);
    assert.equal(emptyPoolMove.stdoutJson?.movedCount, 0);
    assert.deepEqual(emptyPoolMove.stdoutJson?.accounts, []);

    const fullEvacDry = assertJsonCliContract<{ canMove: boolean; blockedReason: string | null }>(
      await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--to', '1', '--evacuate', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(fullEvacDry.stdoutJson?.canMove, false);
    assert.match(fullEvacDry.stdoutJson?.blockedReason ?? '', /no receiving account/i);
    assertJsonCliContract(
      await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--to', '1', '--evacuate', '--json']),
      { expectExitCode: 4 }
    );

    const multiPoolEvacDry = assertJsonCliContract<{
      canMove: boolean;
      blockedCount: number;
      accounts: Array<{ accountId: string; fromPoolId: number; canMove: boolean; willEvacuateFirst?: boolean; blockedReason: string | null }>;
    }>(
      await runCliHttp(['account', 'move-pool', recA.accountId, recB.accountId, stageA.accountId, stageB.accountId, '--to', '1', '--evacuate', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(multiPoolEvacDry.stdoutJson?.canMove, false);
    assert.equal(multiPoolEvacDry.stdoutJson?.blockedCount, 4);
    for (const entry of multiPoolEvacDry.stdoutJson?.accounts ?? []) {
      assert.equal(entry.canMove, false);
      assert.equal(entry.willEvacuateFirst, false);
      assert.match(entry.blockedReason ?? '', new RegExp(`pool ${entry.fromPoolId}.*no receiving account`, 'i'));
    }
    const multiPoolEvacExec = assertJsonCliContract(
      await runCliHttp(['account', 'move-pool', recA.accountId, recB.accountId, stageA.accountId, stageB.accountId, '--to', '1', '--evacuate', '--json']),
      { expectExitCode: 4 }
    );
    assert.ok(multiPoolEvacExec.errorEnvelope);
    const evacDetails = multiPoolEvacExec.errorEnvelope.error.details as {
      blockedPools: Array<{ poolId: number }>;
    };
    assert.deepEqual(
      evacDetails.blockedPools.map((p) => p.poolId).sort(),
      [2, 3]
    );

    const crossCollisionDry = assertJsonCliContract<{
      canMove: boolean;
      blockedReason: string | null;
      accounts: Array<{ accountId: string; canMove: boolean; blockedReason: string | null }>;
    }>(
      await runCliHttp(['account', 'move-pool', recA.accountId, stageA.accountId, '--to', '1', '--with-files', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(crossCollisionDry.stdoutJson?.canMove, false);
    assert.match(crossCollisionDry.stdoutJson?.blockedReason ?? '', /\/Shows\/Alpha\/ep1\.bin/);
    const crossCollisionExec = assertJsonCliContract(
      await runCliHttp(['account', 'move-pool', recA.accountId, stageA.accountId, '--to', '1', '--with-files', '--json']),
      { expectExitCode: 4 }
    );
    assert.equal(crossCollisionExec.errorEnvelope?.error.code, 'ACCOUNT_POOL_LOCKED');
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(recA.accountId) as { pool_id: number }).pool_id, 2);
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(stageA.accountId) as { pool_id: number }).pool_id, 3);

    const dryFromPool = assertJsonCliContract<{
      dryRun: boolean;
      canMove: boolean;
      totalCount: number;
      movableCount: number;
      unchangedCount: number;
      blockedCount: number;
      fileCount: number;
      trashedFileCount: number;
      totalBytes: number;
      fromPoolId: number;
      fromPoolSlug: string;
    }>(
      await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--to', '1', '--with-files', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(dryFromPool.stdoutJson?.dryRun, true);
    assert.equal(dryFromPool.stdoutJson?.canMove, true);
    assert.equal(dryFromPool.stdoutJson?.fromPoolId, 2);
    assert.equal(dryFromPool.stdoutJson?.fromPoolSlug, 'recordings');
    assert.equal(dryFromPool.stdoutJson?.totalCount, 2);
    assert.equal(dryFromPool.stdoutJson?.movableCount, 2);
    assert.equal(dryFromPool.stdoutJson?.unchangedCount, 0);
    assert.equal(dryFromPool.stdoutJson?.blockedCount, 0);
    assert.equal(dryFromPool.stdoutJson?.fileCount, 2);
    assert.equal(dryFromPool.stdoutJson?.trashedFileCount, 1);
    assert.equal(dryFromPool.stdoutJson?.totalBytes, fileA.sizeBytes + fileB.sizeBytes);

    const fault = fakeDrive.addFault({ method: 'PATCH', pathPrefix: `/drive/v3/files/${recB.tsubasaRootFolderId}`, status: 503, message: 'Temporary Drive outage' });
    try {
      const failFast = assertJsonCliContract(
        await runCliHttp(['account', 'move-pool', '--from-pool', 'recordings', '--to', '1', '--with-files', '--json']),
        { expectExitCode: 5 }
      );
      const details = failFast.errorEnvelope?.error.details as {
        moved: Array<{ accountId: string }>;
        failed: { accountId: string };
        remaining: Array<{ accountId: string }>;
      };
      assert.equal(details.moved.length, 1);
      assert.equal(details.moved[0]?.accountId, recA.accountId);
      assert.equal(details.failed.accountId, recB.accountId);
      assert.deepEqual(details.remaining, []);
    } finally {
      fakeDrive.removeFault(fault);
    }

    const stdinMove = assertJsonCliContract<{
      totalCount: number;
      movedCount: number;
      unchangedCount: number;
    }>(
      await runCliHttp(['account', 'move-pool', '--stdin', '--to', '1', '--with-files', '--json'], {
        stdin: `${recA.accountId}\n${recB.accountId}\n${recB.accountId}\n${stageB.accountId}\n`,
      }),
      { expectExitCode: 0 }
    );
    assert.equal(stdinMove.stdoutJson?.totalCount, 3);
    assert.equal(stdinMove.stdoutJson?.movedCount, 2);
    assert.equal(stdinMove.stdoutJson?.unchangedCount, 1);

    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM files WHERE pool_id = 2').get() as { count: number }).count, 0);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM folders WHERE pool_id = 2').get() as { count: number }).count, 0);
    assert.equal((env.sqlite.prepare('SELECT COUNT(*) AS count FROM folders WHERE pool_id = 3 AND virtual_path = ?').get('/Clips') as { count: number }).count, 0);
  });

  it('account move-pool --with-files refuses destination collisions and unfinished account work without mutation', async () => {
    const src = registerAccount('mp-guard-src', 'move-guard-source@example.com');
    fakeDrive.mutateFile(src.email, src.tsubasaRootFolderId, { name: '_Tsubasa~ Pool 1' });
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')").run();
    const target = registerAccount('mp-guard-dst', 'move-guard-target@example.com', { poolId: 2 });
    const sourceFile = seedAccountMoveFile({ account: src, virtualPath: '/docs/item.bin', content: 'blocked-move-stays-here' });
    const collision = seedIndexedFile({ account: target, poolId: 2, virtualPath: '/docs/item.bin', content: 'destination-stays-here' });
    const args = ['account', 'move-pool', src.accountId, '--to', 'archive', '--with-files', '--json'];
    const assertBlocked = async (reason: RegExp) => {
      const plan = assertJsonCliContract<{ canMove: boolean; blockedReason: string | null }>(await runCliHttp([...args, '--dry-run']), { expectExitCode: 0 });
      assert.equal(plan.stdoutJson?.canMove, false);
      assert.match(plan.stdoutJson?.blockedReason ?? '', reason);
      const execution = assertJsonCliContract(await runCliHttp(args), { expectExitCode: 4 });
      assert.equal(execution.errorEnvelope?.error.code, 'ACCOUNT_POOL_LOCKED');
      assert.equal((env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(src.accountId) as { pool_id: number }).pool_id, 1);
      assert.equal((env.sqlite.prepare('SELECT pool_id FROM files WHERE id = ?').get(sourceFile.fileId) as { pool_id: number }).pool_id, 1);
      assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 1');
    };

    await assertBlocked(/conflict|exists|collision/i);
    env.sqlite.prepare('UPDATE files SET is_trashed = 1 WHERE id = ?').run(collision.fileId);
    await assertBlocked(/conflict|exists|collision/i);
    env.sqlite.prepare('DELETE FROM files WHERE id = ?').run(collision.fileId);
    env.sqlite.prepare("INSERT INTO folders (id, pool_id, virtual_path, name) VALUES ('carry-collision-folder', 2, '/docs/item.bin', 'item.bin')").run();
    await assertBlocked(/conflict|folder|exists|collision/i);
    env.sqlite.prepare("DELETE FROM folders WHERE id = 'carry-collision-folder'").run();
    const ancestor = seedIndexedFile({ account: target, poolId: 2, virtualPath: '/docs', content: 'ancestor-blocks-directory' });
    await assertBlocked(/conflict|file|exists|collision/i);
    env.sqlite.prepare('DELETE FROM files WHERE id = ?').run(ancestor.fileId);

    env.sqlite.prepare("UPDATE accounts SET sync_state = 'syncing' WHERE id = ?").run(src.accountId);
    await assertBlocked(/sync/i);
    env.sqlite.prepare("UPDATE accounts SET sync_state = 'idle' WHERE id = ?").run(src.accountId);
    env.sqlite.prepare("INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id) VALUES ('carry-active-job', 'account_evacuate', 'paused', 1, ?)").run(src.accountId);
    await assertBlocked(/job|transfer/i);
    env.sqlite.prepare("DELETE FROM transfer_jobs WHERE id = 'carry-active-job'").run();
    env.sqlite.prepare("INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status) VALUES ('carry-dead-outbox', ?, 1, 'set_app_properties', '{}', 'dead')").run(src.accountId);
    await assertBlocked(/outbox|pending|operation/i);
    env.sqlite.prepare("DELETE FROM drive_outbox WHERE id = 'carry-dead-outbox'").run();
    const { reserveAccountCapacity } = await import('../../src/server/storage/quota.js');
    const release = reserveAccountCapacity(src.accountId, 1);
    try {
      await assertBlocked(/reservation|flight|upload/i);
    } finally {
      release();
    }
    assert.equal(fakeDrive.getRequests().filter((request) => request.method === 'PATCH' || request.method === 'DELETE').length, 0);
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM accounts WHERE id = ?').get(target.accountId) as { pool_id: number }).pool_id, 2);
  });

  it('account move-pool --with-files rejects Share Pool and remote discrepancies, and keeps local state when root update fails', async () => {
    const src = registerAccount('mp-failure-src', 'move-failure-source@example.com');
    fakeDrive.mutateFile(src.email, src.tsubasaRootFolderId, { name: '_Tsubasa~ Pool 1' });
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Tsubasa~ Pool 2')").run();
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool) VALUES (3, 'Share Pool', 'share', '_Tsubasa~ Share', 1)").run();
    const file = seedAccountMoveFile({ account: src, virtualPath: '/nested/stays.bin', content: 'root-failure-preserves-file' });
    const args = ['account', 'move-pool', src.accountId, '--to', 'archive', '--with-files', '--json'];
    const share = assertJsonCliContract<{ canMove: boolean; blockedReason: string | null }>(await runCliHttp(['account', 'move-pool', src.accountId, '--to', 'share', '--with-files', '--dry-run', '--json']), { expectExitCode: 0 });
    assert.equal(share.stdoutJson?.canMove, false);
    assert.match(share.stdoutJson?.blockedReason ?? '', /Share Pool/i);
    assertJsonCliContract(await runCliHttp(['account', 'move-pool', src.accountId, '--to', 'share', '--with-files', '--json']), { expectExitCode: 4 });

    const unindexed = fakeDrive.seedFile(src.email, { name: 'unindexed.bin', content: 'not-in-catalog', parents: [src.tsubasaRootFolderId] });
    const discrepancy = assertJsonCliContract<{ canMove: boolean; blockedReason: string | null }>(await runCliHttp([...args, '--dry-run']), { expectExitCode: 0 });
    assert.equal(discrepancy.stdoutJson?.canMove, false);
    assert.match(discrepancy.stdoutJson?.blockedReason ?? '', /remote|index|sync/i);
    assertJsonCliContract(await runCliHttp(args), { expectExitCode: 4 });
    fakeDrive.deleteFile(src.email, unindexed.id);

    const unrecoverableMetadata: Array<Record<string, string | null>> = [
      { tsubasa_managed: null },
      { tsubasa_virtual_id: 'different-virtual-file' },
    ];
    for (const metadata of unrecoverableMetadata) {
      fakeDrive.mutateFile(src.email, file.driveFileId, { appProperties: metadata });
      assertJsonCliContract(await runCliHttp(args), { expectExitCode: 4 });
      fakeDrive.mutateFile(src.email, file.driveFileId, { appProperties: { tsubasa_managed: 'true', tsubasa_virtual_id: file.fileId } });
    }

    env.sqlite.prepare("UPDATE files SET virtual_path = '/nested/stays.bin.trashed-123', is_trashed = 1 WHERE id = ?").run(file.fileId);
    fakeDrive.mutateFile(src.email, file.driveFileId, { trashed: true });
    const displacedTrash = assertJsonCliContract<{ canMove: boolean; blockedReason: string | null }>(await runCliHttp([...args, '--dry-run']), { expectExitCode: 0 });
    assert.equal(displacedTrash.stdoutJson?.canMove, false);
    assert.match(displacedTrash.stdoutJson?.blockedReason ?? '', /trash restore/);
    assertJsonCliContract(await runCliHttp(args), { expectExitCode: 4 });
    env.sqlite.prepare("UPDATE files SET virtual_path = '/nested/stays.bin', is_trashed = 0 WHERE id = ?").run(file.fileId);
    fakeDrive.mutateFile(src.email, file.driveFileId, { trashed: false });

    const fault = fakeDrive.addFault({ method: 'PATCH', pathPrefix: `/drive/v3/files/${src.tsubasaRootFolderId}`, status: 503, message: 'Root rename unavailable' });
    try {
      assertJsonCliContract(await runCliHttp(args), { expectExitCode: 5 });
    } finally {
      fakeDrive.removeFault(fault);
    }
    assert.deepEqual(env.sqlite.prepare('SELECT pool_id, root_folder_id, is_disabled FROM accounts WHERE id = ?').get(src.accountId), { pool_id: 1, root_folder_id: src.tsubasaRootFolderId, is_disabled: 0 });
    assert.deepEqual(env.sqlite.prepare('SELECT pool_id, account_id, drive_file_id FROM files WHERE id = ?').get(file.fileId), { pool_id: 1, account_id: src.accountId, drive_file_id: file.driveFileId });
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 1');
    const remote = fakeDrive.getFile(file.driveFileId);
    assert.ok(remote);
    assert.equal(md5Hex(remote.content), file.hash);
    assert.equal(fakeDrive.getFile(remote.parents[0])?.trashed, false);

    const target = registerAccount('mp-race-target', 'move-race-target@example.com', { poolId: 2 });
    const barrier = fakeDrive.addBarrier({ method: 'PATCH', pathPrefix: `/drive/v3/files/${src.tsubasaRootFolderId}`, once: true });
    const racingMove = runCliHttp(args);
    let collision: ReturnType<typeof seedIndexedFile>;
    try {
      await Promise.race([
        fakeDrive.waitForBarrierHit(barrier),
        racingMove.then((early) => {
          throw new Error(`Move exited before root update barrier (${early.exitCode}): ${early.stderr}`);
        }),
      ]);
      collision = seedIndexedFile({ account: target, poolId: 2, virtualPath: '/nested/stays.bin', content: 'concurrent-destination-file' });
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    const raced = assertJsonCliContract(await racingMove, { expectExitCode: 4 });
    assert.equal(raced.errorEnvelope?.error.code, 'ACCOUNT_POOL_LOCKED');
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 1');
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM files WHERE id = ?').get(file.fileId) as { pool_id: number }).pool_id, 1);
    assert.equal((env.sqlite.prepare('SELECT pool_id FROM files WHERE id = ?').get(collision.fileId) as { pool_id: number }).pool_id, 2);
    env.sqlite.prepare('DELETE FROM files WHERE id = ?').run(collision.fileId);
    assertJsonCliContract(await runCliHttp(args), { expectExitCode: 0 });
    assert.equal(fakeDrive.getFile(src.tsubasaRootFolderId)?.name, '_Tsubasa~ Pool 2');
  });

  it('Bug #14: account move-pool --evacuate uses jobWaiter HTTP polling, email scrubbing, and error classification', async () => {
    const src = registerAccount('mp-src', 'secret-source@example.com', { poolId: 1 });
    const dst = registerAccount('mp-dst', 'secret-target@example.com', { poolId: 1 });

    env.sqlite
      .prepare(
        "INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool, sort_order) VALUES (2, 'Archive', 'archive', '.tsubasa-archive', 0, 1)"
      )
      .run();

    const seededMove = seedIndexedFile({
      account: src,
      poolId: 1,
      virtualPath: '/docs/move-me.txt',
      content: 'evacuate-before-pool-switch',
    });

    const copyBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${seededMove.driveFileId}/copy`,
      once: true,
    });

    const movePoolProc = spawnCli(
      ['account', 'move-pool', src.accountId, '--to', 'archive', '--evacuate', '--json'],
      {
        homeDir: env.homeDir,
        apiUrl: server.url,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.01',
        cwd: workDir,
      }
    );

    const earlyExit = movePoolProc.waitForExit(30_000).then((early) => {
      throw new Error(
        `move-pool exited early (${early.exitCode}) before copy barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
      );
    });
    earlyExit.catch(() => {});

    let movePoolRes: CliRunResult;
    try {
      try {
        await Promise.race([
          Promise.all([
            fakeDrive.waitForBarrierHit(copyBarrier),
            movePoolProc.waitForOutput('stderr', 'move_pool_evacuate_progress', 30_000),
          ]),
          earlyExit,
        ]);
      } finally {
        fakeDrive.releaseBarrier(copyBarrier);
      }
      movePoolRes = await movePoolProc.waitForExit(30_000);
    } finally {
      await movePoolProc.terminate();
    }
    const movePoolContract = assertJsonCliContract<{
      toPoolSlug: string;
      evacuation: {
        jobId: string;
        status: string;
        filesMoved: number;
        targetAccountSummary: Array<{ accountId: string | null }>;
      };
    }>(movePoolRes, { expectExitCode: 0 });

    assert.equal(movePoolContract.stdoutJson?.toPoolSlug, 'archive');
    assert.equal(movePoolContract.stdoutJson?.evacuation.status, 'completed');
    assert.equal(movePoolContract.stdoutJson?.evacuation.filesMoved, 1);
    assert.ok(
      getEventsByName(movePoolContract.stderrRecords, 'move_pool_evacuate_progress').length >= 1,
      'Expected move_pool_evacuate_progress NDJSON event during HTTP polling'
    );
    assert.equal(movePoolRes.stdout.includes('secret-source@example.com'), false);
    assert.equal(movePoolRes.stdout.includes('secret-target@example.com'), false);
    assert.equal(movePoolRes.stderr.includes('secret-source@example.com'), false);
    assert.equal(movePoolRes.stderr.includes('secret-target@example.com'), false);

    const movedAcc = env.sqlite
      .prepare('SELECT pool_id as poolId FROM accounts WHERE id = ?')
      .get(src.accountId) as { poolId: number };
    assert.equal(movedAcc.poolId, 2);
    const movedFile = env.sqlite
      .prepare('SELECT account_id as accountId FROM files WHERE virtual_path = ?')
      .get('/docs/move-me.txt') as { accountId: string };
    assert.equal(movedFile.accountId, dst.accountId);

    const failSrc = registerAccount('mp-fail-src', 'fail-source@example.com', { poolId: 1 });
    const seededFail = seedIndexedFile({
      account: failSrc,
      poolId: 1,
      virtualPath: '/docs/will-fail.txt',
      content: 'cannot-copy-503',
    });

    fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${seededFail.driveFileId}/copy`,
      status: 503,
      message: 'Google Drive API returned HTTP 503 for fail-source@example.com',
    });

    const failMoveRes = await runCliHttp([
      'account',
      'move-pool',
      failSrc.accountId,
      '--to',
      'archive',
      '--evacuate',
      '--json',
    ]);
    const failContract = assertJsonCliContract(failMoveRes, { expectExitCode: 5 });
    assert.equal(failContract.errorEnvelope?.error.code, 'UPSTREAM_ERROR');
    const details = failContract.errorEnvelope?.error.details as {
      failedItems?: Array<{ virtualPath: string }>;
      jobId?: string;
    };
    assert.ok(typeof details?.jobId === 'string');
    assert.equal(details?.failedItems?.length, 1);
    assert.equal(details?.failedItems?.[0]?.virtualPath, '/docs/will-fail.txt');
    assert.equal(failMoveRes.stderr.includes('fail-source@example.com'), false);

    const unmovedAcc = env.sqlite
      .prepare('SELECT pool_id as poolId FROM accounts WHERE id = ?')
      .get(failSrc.accountId) as { poolId: number };
    assert.equal(unmovedAcc.poolId, 1, 'Account must remain in source pool when evacuation fails');
  });

  it('jobWaiter exits 4 on cancelled job and exit 3 on paused DAILY_TRANSFER_CAP job', async () => {
    const src = registerAccount('jw-cancel-src', 'cancel-src@example.com', { poolId: 1 });
    registerAccount('jw-cancel-dst', 'cancel-dst@example.com', { poolId: 1 });
    const seededCancel = seedIndexedFile({
      account: src,
      poolId: 1,
      virtualPath: '/cancel/file.bin',
      content: makePatternBuffer(64 * KIB, 149),
    });

    const barrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${seededCancel.driveFileId}/copy`,
      once: true,
    });

    const evacPromise = runCliHttp(['account', 'evacuate', src.accountId, '--json']);
    await Promise.race([
      fakeDrive.waitForBarrierHit(barrier),
      evacPromise.then((early) => {
        throw new Error(
          `evacuate exited early (${early.exitCode}) before copy barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
        );
      }),
    ]);

    const activeJob = env.sqlite
      .prepare("SELECT id FROM transfer_jobs WHERE kind = 'account_evacuate' ORDER BY created_at DESC LIMIT 1")
      .get() as { id: string } | undefined;
    assert.ok(activeJob?.id);

    try {
      const requested = await runCliHttp(['job', 'cancel', activeJob.id]);
      assert.equal(requested.exitCode, 0);
      assert.equal(requested.stdout.trim(), `Cancellation requested for job ${activeJob.id} (status=running).`);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }

    const cancelledRes = await evacPromise;
    const cancelledContract = assertJsonCliContract(cancelledRes, { expectExitCode: 4 });
    assert.equal(cancelledContract.errorEnvelope?.error.code, 'CONFLICT');

    const capDst = registerAccount('jw-cap-dst', 'cap-dst@example.com', { poolId: 1 });
    env.sqlite
      .prepare('UPDATE accounts SET is_disabled = 1 WHERE id != ?')
      .run(capDst.accountId);

    const ext = registerExternalSourceAccount('external-cap@example.com');
    const srcFolder = fakeDrive.seedFolder(ext.handle.email, {
      name: 'cap-folder',
      parents: [ext.handle.rootFolderId],
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'first.bin',
      parents: [srcFolder.id],
      content: 'a'.repeat(100),
      sizeBytes: 100,
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'second.bin',
      parents: [srcFolder.id],
      content: 'b'.repeat(200),
      sizeBytes: 200,
    });

    env.sqlite
      .prepare(
        `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
         VALUES ('s4-4-cap-seed', ?, 'upload', ?, ?)`
      )
      .run(capDst.accountId, DAILY_CAP_750GB - 150, Date.now());

    const pausedRes = await runCliHttp([
      'import',
      'drive',
      srcFolder.id,
      '--dest',
      '/capped',
      '--source-auth',
      ext.credPath,
      '--mode',
      'copy',
      '--no-browser',
      '--json',
    ]);
    const pausedContract = assertJsonCliContract(pausedRes, { expectExitCode: 3 });
    assert.equal(pausedContract.errorEnvelope?.error.code, 'DAILY_TRANSFER_CAP');
    const pauseDetails = pausedContract.errorEnvelope?.error.details as {
      pauseReason?: string | null;
      status?: string;
    };
    assert.equal(pauseDetails?.status, 'paused');
    assert.equal(pauseDetails?.pauseReason, 'DAILY_TRANSFER_CAP');
  });

  it('Bug #15: classifyJobFailure ignores file paths containing google/drive/quota and preserves structured error codes', async () => {
    const quotaPathRes = classifyJobFailure({
      jobId: 'job-1',
      kind: 'account_evacuate',
      status: 'failed',
      totalItems: 1,
      completedItems: 0,
      failedItemsCount: 1,
      totalBytes: 1024,
      transferredBytes: 0,
      lastError: 'Failed to copy /quota/doc.pdf: unexpected EOF',
      failedItems: [
        {
          id: 'item-1',
          virtualPath: '/quota/doc.pdf',
          fileName: 'doc.pdf',
          sourceAccountId: 'a',
          targetAccountId: 'b',
          sizeBytes: 1024,
          lastError: 'Transfer aborted for /quota/doc.pdf: stream closed',
        },
      ],
    });
    assert.deepEqual(quotaPathRes, { code: 'RUNTIME_ERROR', exitCode: EXIT_CODES.RUNTIME });

    const googleDriveNameRes = classifyJobFailure({
      jobId: 'job-2',
      kind: 'cross_pool_move',
      status: 'failed',
      totalItems: 1,
      completedItems: 0,
      failedItemsCount: 1,
      totalBytes: 2048,
      transferredBytes: 0,
      lastError: 'Copy failed for google_drive_backup.zip: checksum mismatch',
      failedItems: [
        {
          id: 'item-2',
          virtualPath: '/backups/google_drive_backup.zip',
          fileName: 'google_drive_backup.zip',
          sourceAccountId: 'a',
          targetAccountId: 'b',
          sizeBytes: 2048,
          lastError: 'Checksum mismatch on /backups/google_drive_backup.zip',
        },
      ],
    });
    assert.deepEqual(googleDriveNameRes, { code: 'RUNTIME_ERROR', exitCode: EXIT_CODES.RUNTIME });

    assert.deepEqual(
      classifyJobFailure({
        jobId: 'job-3',
        kind: 'account_evacuate',
        status: 'failed',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 1,
        totalBytes: 100,
        transferredBytes: 0,
        errorCode: 'QUOTA_EXCEEDED',
        lastError: 'Generic failure on /google/drive/file.zip',
      }),
      { code: 'QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA }
    );
    assert.deepEqual(
      classifyJobFailure({
        jobId: 'job-4',
        kind: 'account_evacuate',
        status: 'failed',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 1,
        totalBytes: 100,
        transferredBytes: 0,
        lastError: 'Storage quota exceeded on destination',
      }),
      { code: 'QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA }
    );
    assert.deepEqual(
      classifyJobFailure({
        jobId: 'job-5',
        kind: 'account_evacuate',
        status: 'failed',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 1,
        totalBytes: 100,
        transferredBytes: 0,
        lastError: 'Google Drive API returned HTTP 503',
      }),
      { code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM }
    );
    assert.deepEqual(
      classifyJobFailure({
        jobId: 'job-6',
        kind: 'cross_pool_move',
        status: 'failed',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 1,
        totalBytes: 100,
        transferredBytes: 0,
        lastError: 'Destination already exists',
      }),
      { code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT }
    );

    const src = registerAccount('cls-src', 'cls-src@example.com', { poolId: 1 });
    registerAccount('cls-dst', 'cls-dst@example.com', { poolId: 1 });
    env.sqlite
      .prepare(
        "INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool, sort_order) VALUES (2, 'Archive', 'archive', '.tsubasa-archive', 0, 1)"
      )
      .run();

    const seededPathTrap = seedIndexedFile({
      account: src,
      poolId: 1,
      virtualPath: '/quota/google_drive_backup.zip',
      content: 'path-name-trap-payload',
    });

    fakeDrive.addFault({
      method: 'POST',
      pathPrefix: `/drive/v3/files/${seededPathTrap.driveFileId}/copy`,
      status: 400,
      reason: 'badRequest',
      message: 'Malformed metadata while copying /quota/google_drive_backup.zip',
    });

    const pathTrapRes = await runCliHttp([
      'account',
      'move-pool',
      src.accountId,
      '--to',
      'archive',
      '--evacuate',
      '--json',
    ]);
    const pathTrapContract = assertJsonCliContract(pathTrapRes, { expectExitCode: 1 });
    assert.equal(pathTrapContract.errorEnvelope?.error.code, 'RUNTIME_ERROR');
  });

  it('V3: import drive --clear-source-tokens --dry-run and plan import-drive --clear-source-tokens preserve cached tokens', async () => {
    const resetRes = await fetch(`${server.url}/api/transfers/source-tokens`, { method: 'DELETE' });
    assert.equal(resetRes.ok, true);

    const ext = registerExternalSourceAccount('clear-dry@example.com');
    const tokenPaths = (['drive', 'drive.readonly'] as const).map((scopeMode) =>
      getSourceTokenPath(ext.handle.clientId, scopeMode, env.homeDir)
    );
    for (const tokenPath of tokenPaths) {
      assert.equal(fs.existsSync(tokenPath), true);
    }

    const dryRunRes = await runCliHttp([
      'import',
      'drive',
      '--clear-source-tokens',
      '--dry-run',
      '--json',
    ]);
    const dryRunContract = assertJsonCliContract<{ dryRun: boolean; action: string }>(dryRunRes, {
      expectExitCode: 0,
    });
    assert.equal(dryRunContract.stdoutJson?.dryRun, true);
    for (const tokenPath of tokenPaths) {
      assert.equal(fs.existsSync(tokenPath), true, 'dry-run must not delete cached source tokens');
    }

    const planRes = await runCliHttp([
      'plan',
      'import-drive',
      '--clear-source-tokens',
      '--json',
    ]);
    const planContract = assertJsonCliContract<{ dryRun: boolean; action: string }>(planRes, {
      expectExitCode: 0,
    });
    assert.equal(planContract.stdoutJson?.dryRun, true);
    for (const tokenPath of tokenPaths) {
      assert.equal(fs.existsSync(tokenPath), true, 'plan import-drive must not delete cached source tokens');
    }

    const clearRes = await runCliHttp(['import', 'drive', '--clear-source-tokens', '--json']);
    const clearContract = assertJsonCliContract<{ removedCount: number }>(clearRes, {
      expectExitCode: 0,
    });
    assert.equal(clearContract.stdoutJson?.removedCount, tokenPaths.length);
    for (const tokenPath of tokenPaths) {
      assert.equal(fs.existsSync(tokenPath), false);
    }
  });

  it('V5: inline fallback non-completed job backfills pauseReason and lastError from GET /api/jobs/:id', async () => {
    const jobId = `v5-job-${crypto.randomUUID()}`;
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs
          (id, kind, status, pool_id, total_items, completed_items, failed_items, skipped_items, total_bytes, transferred_bytes, pause_reason, last_error)
         VALUES (?, 'import_drive', 'paused', 1, 2, 1, 0, 0, 300, 100, 'DAILY_TRANSFER_CAP', 'Rolling 24h cap reached')`
      )
      .run(jobId);

    const baseTransport = await createCliTransport({
      homeDir: env.homeDir,
      server: server.url,
    });
    const localModeTransport = { ...baseTransport, mode: 'local' as const };
    const ctx: CliContext = {
      flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
      transport: localModeTransport,
      stdout: process.stdout,
      stderr: process.stderr,
      isTTY: false,
    };

    try {
      await assert.rejects(
        () =>
          runAndWaitJob(ctx, {
            wait: true,
            start: async () => ({
              jobId,
              status: 'paused',
              totalItems: 2,
              completedItems: 1,
              failedItems: 0,
              totalBytes: 300,
              transferredBytes: 100,
              pauseReason: null,
              lastError: null,
            }),
            getJobId: (res) => res.jobId,
            kind: 'import_drive',
            eventName: 'import_progress',
            labelPrefix: 'import',
            getInlineFallback: buildInlineJobFallback,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.code, 'TRANSFER_QUOTA_EXCEEDED');
          assert.equal(err.exitCode, EXIT_CODES.QUOTA);
          assert.match(err.message, /Rolling 24h cap reached/);
          const details = err.details as { pauseReason?: string | null; lastError?: string | null };
          assert.equal(details.pauseReason, 'DAILY_TRANSFER_CAP');
          assert.equal(details.lastError, 'Rolling 24h cap reached');
          return true;
        }
      );
    } finally {
      await baseTransport.close();
    }
  });

  it('V6: uploadLocalCandidates settles sibling workers cleanly when one candidate fails', async () => {
    const acc = registerAccount('v6-acc', 'v6@example.com');
    seedIndexedFile({
      account: acc,
      virtualPath: '/v6-existing.txt',
      content: 'already-here',
    });

    const failingLocal = path.join(workDir, 'v6-existing.txt');
    const siblingLocal = path.join(workDir, 'v6-sibling.txt');
    fs.writeFileSync(failingLocal, 'new-content');
    fs.writeFileSync(siblingLocal, 'sibling-content');

    const uploadBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });

    const transport = await createCliTransport({
      homeDir: env.homeDir,
      server: server.url,
      write: true,
    });
    const ctx: CliContext = {
      flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
      transport,
      stdout: process.stdout,
      stderr: process.stderr,
      isTTY: false,
    };

    let settled = false;
    const uploadPromise = uploadLocalCandidates(ctx, {
      poolId: 1,
      candidates: [
        {
          localPath: failingLocal,
          relativePath: 'v6-existing.txt',
          virtualPath: '/v6-existing.txt',
          sizeBytes: fs.statSync(failingLocal).size,
          mtimeMs: fs.statSync(failingLocal).mtimeMs,
        },
        {
          localPath: siblingLocal,
          relativePath: 'v6-sibling.txt',
          virtualPath: '/v6-sibling.txt',
          sizeBytes: fs.statSync(siblingLocal).size,
          mtimeMs: fs.statSync(siblingLocal).mtimeMs,
        },
      ],
      conflictMode: 'reject',
      chunkSizeBytes: 2 * MIB,
      concurrency: 2,
    }).finally(() => {
      settled = true;
    });

    try {
      await fakeDrive.waitForBarrierHit(uploadBarrier);
      assert.equal(settled, false, 'uploadLocalCandidates must wait for sibling worker to settle');
    } finally {
      fakeDrive.releaseBarrier(uploadBarrier);
    }

    try {
      await assert.rejects(() => uploadPromise, (err: unknown) => err instanceof CliError);
      const siblingRow = env.sqlite
        .prepare('SELECT id FROM files WHERE virtual_path = ?')
        .get('/v6-sibling.txt') as { id: string } | undefined;
      assert.ok(siblingRow, 'Sibling upload must finish cleanly before rejection returns');
    } finally {
      await transport.close();
    }
  });

  it('V7: writeChunkToStream rejects on close before drain and downloadFileResumable surfaces disk errors', async () => {
    const stalledStream = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, _callback) {
        return;
      },
    });
    const writePromise = writeChunkToStream(stalledStream, Buffer.alloc(16, 0x41));
    setImmediate(() => stalledStream.destroy());
    await assert.rejects(() => writePromise, /closed before drain/i);

    const acc = registerAccount('v7-acc', 'v7@example.com');
    const payload = Buffer.from('download-stream-error-test', 'utf8');
    const seeded = seedIndexedFile({
      account: acc,
      virtualPath: '/v7/error.txt',
      content: payload,
    });
    const destPath = path.join(workDir, 'v7-error.txt');
    fs.mkdirSync(`${destPath}.part`, { recursive: true });

    const transport = await createCliTransport({
      homeDir: env.homeDir,
      server: server.url,
    });
    const ctx: CliContext = {
      flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
      transport,
      stdout: process.stdout,
      stderr: process.stderr,
      isTTY: false,
    };

    try {
      const nowMs = Date.now();
      await assert.rejects(
        () =>
          downloadFileResumable(
            ctx,
            {
              pool: {
                id: 1,
                name: 'Pool 1',
                slug: 'pool-1',
                sortOrder: 0,
                driveFolderName: '.tsubasa-pool-1',
                isSharePool: false,
                accountCount: 1,
                fileCount: 1,
                totalBytes: payload.byteLength,
              },
              file: {
                id: seeded.fileId,
                poolId: 1,
                virtualPath: '/v7/error.txt',
                name: 'error.txt',
                sizeBytes: payload.byteLength,
                mimeType: 'text/plain',
                hash: seeded.hash,
                driveFileId: seeded.driveFileId,
                accountId: acc.accountId,
                folderId: null,
                isTrashed: false,
                trashedAt: null,
                createdAt: nowMs,
                updatedAt: nowMs,
              },
              destPath,
            },
            0
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error && !(err instanceof CliError));
          return true;
        }
      );
      assert.equal(fakeDrive.getRequests({ pathPrefix: `/drive/v3/files/${seeded.driveFileId}` }).length, 1);
    } finally {
      await transport.close();
    }
  });

  it('V13: same-parent rename --dry-run to same path returns no conflict and canProceed=true', async () => {
    const acc = registerAccount('v13-acc', 'v13@example.com');
    seedIndexedFile({
      account: acc,
      virtualPath: '/docs/same.txt',
      content: 'same-path',
    });
    seedIndexedFile({
      account: acc,
      virtualPath: '/docs/other.txt',
      content: 'other-path',
    });

    const selfRes = await runCliHttp(['mv', '/docs/same.txt', '/docs/same.txt', '--dry-run', '--json']);
    const selfContract = assertJsonCliContract<{
      action: string;
      canProceed: boolean;
      conflicts: unknown[];
      pathLimitViolations: unknown[];
    }>(selfRes, { expectExitCode: 0 });
    assert.equal(selfContract.stdoutJson?.action, 'rename');
    assert.equal(selfContract.stdoutJson?.canProceed, true);
    assert.deepEqual(selfContract.stdoutJson?.conflicts, []);
    assert.deepEqual(selfContract.stdoutJson?.pathLimitViolations, []);

    const conflictRes = await runCliHttp([
      'mv',
      '/docs/same.txt',
      '/docs/other.txt',
      '--dry-run',
      '--json',
    ]);
    const conflictContract = assertJsonCliContract<{
      canProceed: boolean;
      conflicts: Array<{ destPath: string }>;
    }>(conflictRes, { expectExitCode: 0 });
    assert.equal(conflictContract.stdoutJson?.canProceed, false);
    assert.equal(conflictContract.stdoutJson?.conflicts.length, 1);
    assert.equal(conflictContract.stdoutJson?.conflicts[0]?.destPath, '/docs/other.txt');
  });

  it('V19: small stdin upload emits upload_complete NDJSON and rejects non-empty stream for --size 0', async () => {
    registerAccount('v19-acc', 'v19@example.com');

    const smallPayload = makePatternBuffer(64 * KIB, 191);
    const smallRes = await runCliHttp(
      [
        'upload',
        '-',
        '/stdin/small-v19.bin',
        '--size',
        String(smallPayload.byteLength),
        '--json',
      ],
      { stdin: smallPayload }
    );
    const smallContract = assertJsonCliContract<{
      fastPath: boolean;
      status: string;
      sizeBytes: number;
    }>(smallRes, { expectExitCode: 0 });
    assert.equal(smallContract.stdoutJson?.fastPath, true);
    assert.equal(smallContract.stdoutJson?.status, 'uploaded');
    assert.equal(smallContract.stdoutJson?.sizeBytes, smallPayload.byteLength);
    assert.equal(getEventsByName(smallContract.stderrRecords, 'upload_complete').length, 1);

    const stored = env.sqlite
      .prepare('SELECT hash FROM files WHERE virtual_path = ?')
      .get('/stdin/small-v19.bin') as { hash: string } | undefined;
    assert.equal(stored?.hash, md5Hex(smallPayload));

    const nonEmptyZeroRes = await runCliHttp(
      ['upload', '-', '/stdin/zero-v19.bin', '--size', '0', '--json'],
      { stdin: Buffer.from('unexpected-bytes', 'utf8') }
    );
    const nonEmptyZeroContract = assertJsonCliContract(nonEmptyZeroRes, { expectExitCode: 2 });
    assert.equal(nonEmptyZeroContract.errorEnvelope?.error.code, 'VALIDATION_ERROR');
  });

  it('Topic A: supports -o/--output, legacy multi-source, empty folders, collision rejection, and deduplication', async () => {
    const account = registerAccount('ta-acc', 'ta@example.com');
    const alphaBuf = Buffer.from('alpha-data', 'utf8');
    const betaBuf = Buffer.from('beta-data', 'utf8');
    const nestedBuf = Buffer.from('nested-data', 'utf8');
    seedIndexedFile({ account, virtualPath: '/alpha.txt', content: alphaBuf });
    seedIndexedFile({ account, virtualPath: '/beta.txt', content: betaBuf });
    seedIndexedFile({ account, virtualPath: '/bundle/nested.txt', content: nestedBuf });
    env.sqlite
      .prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES ('folder-1-/bundle/empty', 1, '/bundle/empty', 'empty', 'folder-1-/bundle'),
                ('folder-1-/empty-top', 1, '/empty-top', 'empty-top', NULL)`
      )
      .run();

    const outDir = path.join(workDir, 'out-flag');
    const outRes = await runCliHttp([
      'download',
      '/alpha.txt',
      '/bundle',
      '/empty-top',
      '-o',
      outDir,
      '--json',
    ]);
    const outContract = assertJsonCliContract<{
      count: number;
      folderCount: number;
      files: Array<{ virtualPath: string; destPath: string }>;
    }>(outRes, { expectExitCode: 0 });
    assert.equal(outContract.stdoutJson?.count, 2);
    assert.equal(outContract.stdoutJson?.folderCount, 3);
    assert.deepEqual(
      outContract.stdoutJson?.files.map((f) => f.virtualPath),
      ['/alpha.txt', '/bundle/nested.txt']
    );
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'alpha.txt')), alphaBuf);
    assert.deepEqual(fs.readFileSync(path.join(outDir, 'bundle', 'nested.txt')), nestedBuf);
    assert.equal(fs.statSync(path.join(outDir, 'bundle', 'empty')).isDirectory(), true);
    assert.equal(fs.statSync(path.join(outDir, 'empty-top')).isDirectory(), true);

    const legacyDir = path.join(workDir, 'legacy-dest');
    const legacyRes = await runCliHttp([
      'download',
      '/alpha.txt',
      '/alpha.txt',
      '/beta.txt',
      legacyDir,
      '--json',
    ]);
    const legacyContract = assertJsonCliContract<{
      count: number;
      files: Array<{ virtualPath: string }>;
    }>(legacyRes, { expectExitCode: 0 });
    assert.equal(legacyContract.stdoutJson?.count, 2);
    assert.deepEqual(
      legacyContract.stdoutJson?.files.map((f) => f.virtualPath),
      ['/alpha.txt', '/beta.txt']
    );

    seedIndexedFile({ account, virtualPath: '/collide/alpha.txt', content: Buffer.from('other', 'utf8') });
    const collideDir = path.join(workDir, 'collide-dest');
    const collideRes = await runCliHttp([
      'download',
      '/alpha.txt',
      '/collide/alpha.txt',
      '-o',
      collideDir,
      '--json',
    ]);
    const collideContract = assertJsonCliContract(collideRes, { expectExitCode: 4 });
    assert.ok(collideContract.errorEnvelope);
    assert.equal(collideContract.errorEnvelope.error.code, 'CONFLICT');
    const conflicts = (collideContract.errorEnvelope.error.details as {
      conflicts: Array<{ first: { remotePath: string }; second: { remotePath: string } }>;
    }).conflicts;
    assert.ok(conflicts.length >= 1);
    assert.equal(conflicts[0].first.remotePath, 'pool-1:/alpha.txt');
    assert.equal(conflicts[0].second.remotePath, 'pool-1:/collide/alpha.txt');
    assert.equal(fs.existsSync(collideDir), false);
  });

  it('Topic A: supports --zip naming, atomic overwrite, stdout streaming, dry-run, and temp cleanup', async () => {
    const account = registerAccount('zip-acc', 'zip@example.com');
    const singleBuf = makePatternBuffer(64 * KIB, 17);
    const folderBuf = makePatternBuffer(32 * KIB, 31);
    seedIndexedFile({ account, virtualPath: '/single.bin', content: singleBuf });
    const folderFile = seedIndexedFile({ account, virtualPath: '/docs/readme.txt', content: folderBuf });
    env.sqlite
      .prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
         VALUES ('folder-1-/docs/empty', 1, '/docs/empty', 'empty', 'folder-1-/docs')`
      )
      .run();

    const singleZipDir = path.join(workDir, 'single-zip');
    fs.mkdirSync(singleZipDir, { recursive: true });
    const singleZipRes = await runCliHttp(['download', '/single.bin', '--zip', '-o', singleZipDir, '--json']);
    const singleZipContract = assertJsonCliContract<{
      mode: string;
      filename: string;
      destPath: string;
      bytesWritten: number;
    }>(singleZipRes, { expectExitCode: 0 });
    assert.equal(singleZipContract.stdoutJson?.mode, 'zip');
    assert.equal(singleZipContract.stdoutJson?.filename, 'single.bin.zip');
    assert.ok(getEventsByName(singleZipContract.stderrRecords, 'archive_start').length === 1);
    assert.ok(getEventsByName(singleZipContract.stderrRecords, 'archive_complete').length === 1);
    const singleEntries = await readZipEntries(fs.readFileSync(path.join(singleZipDir, 'single.bin.zip')));
    assert.deepEqual(singleEntries.get('single.bin'), singleBuf);

    const folderZipDir = path.join(workDir, 'folder-zip');
    fs.mkdirSync(folderZipDir, { recursive: true });
    const folderZipRes = await runCliHttp(['download', '/docs', '--zip', '-o', folderZipDir, '--json']);
    const folderZipContract = assertJsonCliContract<{ filename: string }>(folderZipRes, { expectExitCode: 0 });
    assert.equal(folderZipContract.stdoutJson?.filename, 'docs.zip');
    const folderEntries = await readZipEntries(fs.readFileSync(path.join(folderZipDir, 'docs.zip')));
    assert.deepEqual(folderEntries.get('docs/readme.txt'), folderBuf);

    const multiZipDir = path.join(workDir, 'multi-zip');
    fs.mkdirSync(multiZipDir, { recursive: true });
    const multiZipRes = await runCliHttp(['download', '/single.bin', '/docs', '--zip', '-o', multiZipDir, '--json']);
    const multiZipContract = assertJsonCliContract<{ filename: string }>(multiZipRes, { expectExitCode: 0 });
    assert.match(multiZipContract.stdoutJson?.filename ?? '', /^Tsubasa~ Download \d{17}\.zip$/);

    const explicitZip = path.join(workDir, 'custom.zip');
    fs.writeFileSync(explicitZip, Buffer.from('stale-archive', 'utf8'));
    const overwriteRes = await runCliHttp(['download', '/single.bin', '--zip', '-o', explicitZip, '--json']);
    assertJsonCliContract(overwriteRes, { expectExitCode: 0 });
    const overwrittenEntries = await readZipEntries(fs.readFileSync(explicitZip));
    assert.deepEqual(overwrittenEntries.get('single.bin'), singleBuf);

    const stdoutZipRes = await runCliHttp(['download', '/single.bin', '--zip', '-o', '-']);
    assert.equal(stdoutZipRes.exitCode, 0);
    const stdoutEntries = await readZipEntries(stdoutZipRes.stdoutBuffer);
    assert.deepEqual(stdoutEntries.get('single.bin'), singleBuf);

    const dryDir = path.join(workDir, 'dry-zip');
    const reqsBeforeDry = fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${folderFile.driveFileId}` }).length;
    const dryRes = await runCliHttp(['download', '/docs', '--zip', '-o', dryDir, '--dry-run', '--json']);
    const dryContract = assertJsonCliContract<{ dryRun: boolean; mode: string }>(dryRes, { expectExitCode: 0 });
    assert.equal(dryContract.stdoutJson?.dryRun, true);
    assert.equal(dryContract.stdoutJson?.mode, 'zip');
    assert.equal(fs.existsSync(dryDir), false);
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${folderFile.driveFileId}` }).length,
      reqsBeforeDry
    );

    const failTargetDir = path.join(workDir, 'fail-zip');
    fs.mkdirSync(failTargetDir, { recursive: true });
    const failTarget = path.join(failTargetDir, 'keep.zip');
    const sentinel = Buffer.from('original-bytes', 'utf8');
    fs.writeFileSync(failTarget, sentinel);
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${folderFile.driveFileId}`,
      abortSocket: 'midStream',
      once: true,
    });
    const failRes = await runCliHttp(['download', '/docs', '--zip', '-o', failTarget, '--json']);
    assert.notEqual(failRes.exitCode, 0);
    assert.deepEqual(fs.readFileSync(failTarget), sentinel);
    assert.deepEqual(fs.readdirSync(failTargetDir), ['keep.zip']);
  });

  it('Topic B: dispatches --concurrency 2 in rolling FIFO order and keeps output order', async () => {
    const account = registerAccount('tb-fifo', 'tb-fifo@example.com');
    const f0Buf = makePatternBuffer(64 * KIB, 11);
    const f1Buf = makePatternBuffer(64 * KIB, 23);
    const f2Buf = makePatternBuffer(64 * KIB, 37);
    const f0 = seedIndexedFile({ account, virtualPath: '/q/0.bin', content: f0Buf });
    seedIndexedFile({ account, virtualPath: '/q/1.bin', content: f1Buf });
    const f2 = seedIndexedFile({ account, virtualPath: '/q/2.bin', content: f2Buf });

    const outDir = path.join(workDir, 'fifo-out');
    const prePath = path.join(outDir, '1.bin');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(prePath, f1Buf);

    const b0 = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${f0.driveFileId}`,
      once: true,
    });
    const b2 = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${f2.driveFileId}`,
      once: true,
    });

    const child = spawnCli(
      ['download', '/q/0.bin', '/q/1.bin', '/q/2.bin', '-o', outDir, '--concurrency', '2', '--json'],
      {
        homeDir: env.homeDir,
        apiUrl: server.url,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.01',
        cwd: workDir,
      }
    );
    let res: CliRunResult;
    try {
      await fakeDrive.waitForBarrierHit(b0);
      await fakeDrive.waitForBarrierHit(b2);
      fakeDrive.releaseBarrier(b2);
      await child.waitForOutput('stderr', /"event":"download_item_complete"[^\n]*"queueIndex":2/);
    } finally {
      fakeDrive.releaseBarrier(b2);
      fakeDrive.releaseBarrier(b0);
      res = await child.waitForExit(30_000);
    }
    const contract = assertJsonCliContract<{
      count: number;
      files: Array<{ virtualPath: string; skipped: boolean }>;
    }>(res, { expectExitCode: 0 });
    assert.equal(contract.stdoutJson?.count, 3);
    assert.deepEqual(
      contract.stdoutJson?.files.map((f) => ({ path: f.virtualPath, skipped: f.skipped })),
      [
        { path: '/q/0.bin', skipped: false },
        { path: '/q/1.bin', skipped: true },
        { path: '/q/2.bin', skipped: false },
      ]
    );

    const dispatched = getEventsByName(contract.stderrRecords, 'download_dispatched');
    assert.deepEqual(dispatched.map((e) => e.queueIndex), [0, 1, 2]);
    assert.ok(dispatched.every((e) => e.queueTotal === 3));

    const itemDone = getEventsByName(contract.stderrRecords, 'download_item_complete');
    assert.deepEqual(itemDone.map((e) => e.queueIndex), [1, 2, 0]);
    assert.deepEqual(
      itemDone.map((e) => e.status),
      ['skipped', 'downloaded', 'downloaded']
    );

    let active = 0;
    let maxActive = 0;
    for (const raw of contract.stderrRecords) {
      const rec = raw as NdjsonEventRecord;
      if (rec.event === 'download_dispatched') {
        active += 1;
        maxActive = Math.max(maxActive, active);
      } else if (rec.event === 'download_item_complete' || rec.event === 'download_item_failed') {
        active -= 1;
      }
    }
    assert.ok(maxActive <= 2, `Expected max active <= 2, got ${maxActive}`);

    const f0CompleteIdx = contract.stderrRecords.findIndex(
      (r) => (r as NdjsonEventRecord).event === 'download_complete' && (r as NdjsonEventRecord).queueIndex === 0
    );
    const f0VerifyIdx = contract.stderrRecords.findIndex(
      (r) => (r as NdjsonEventRecord).event === 'verify_start' && (r as NdjsonEventRecord).queueIndex === 0
    );
    assert.ok(f0CompleteIdx >= 0 && f0VerifyIdx > f0CompleteIdx);
  });

  it('Topic B: fail-fast stops admitting new items while --keep-going finishes remaining files', async () => {
    const account = registerAccount('tb-fail', 'tb-fail@example.com');
    const okBuf = Buffer.from('ok-data', 'utf8');
    const badFile = seedIndexedFile({ account, virtualPath: '/ff/bad.bin', content: Buffer.from('bad', 'utf8') });
    seedIndexedFile({ account, virtualPath: '/ff/second.bin', content: okBuf });
    seedIndexedFile({ account, virtualPath: '/ff/third.bin', content: okBuf });

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${badFile.driveFileId}`,
      status: 404,
      once: true,
    });
    const ffDir = path.join(workDir, 'ff-out');
    const ffRes = await runCliHttp([
      'download',
      '/ff/bad.bin',
      '/ff/second.bin',
      '/ff/third.bin',
      '-o',
      ffDir,
      '--json',
    ]);
    const ffContract = assertJsonCliContract(ffRes, { expectExitCode: 5 });
    const ffDetails = ffContract.errorEnvelope?.error.details as {
      requested: number;
      succeeded: number;
      skipped: number;
      failed: number;
      notStarted: number;
      failures: Array<{ queueIndex: number; remotePath: string }>;
    };
    assert.equal(ffContract.errorEnvelope?.error.code, 'UPSTREAM_ERROR');
    assert.equal(ffDetails.requested, 3);
    assert.equal(ffDetails.succeeded, 0);
    assert.equal(ffDetails.failed, 1);
    assert.equal(ffDetails.notStarted, 2);
    assert.equal(ffDetails.failures[0].queueIndex, 0);
    assert.equal(ffDetails.failures[0].remotePath, '/ff/bad.bin');
    assert.equal(getEventsByName(ffContract.stderrRecords, 'download_item_failed').length, 1);

    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${badFile.driveFileId}`,
      status: 404,
      once: true,
    });
    const kgDir = path.join(workDir, 'kg-out');
    const kgRes = await runCliHttp([
      'download',
      '/ff/bad.bin',
      '/ff/second.bin',
      '/ff/third.bin',
      '-o',
      kgDir,
      '--keep-going',
      '--json',
    ]);
    const kgContract = assertJsonCliContract(kgRes, { expectExitCode: 5 });
    assert.equal(kgContract.errorEnvelope?.error.code, 'UPSTREAM_ERROR');
    const kgDetails = kgContract.errorEnvelope?.error.details as {
      requested: number;
      succeeded: number;
      failed: number;
      notStarted: number;
      failures: Array<{ queueIndex: number }>;
    };
    assert.equal(kgDetails.requested, 3);
    assert.equal(kgDetails.succeeded, 2);
    assert.equal(kgDetails.failed, 1);
    assert.equal(kgDetails.notStarted, 0);
    assert.equal(kgDetails.failures[0].queueIndex, 0);
    assert.deepEqual(fs.readFileSync(path.join(kgDir, 'second.bin')), okBuf);
    assert.deepEqual(fs.readFileSync(path.join(kgDir, 'third.bin')), okBuf);
  });

  it('Topic B: reverse-order concurrent failure settles active sibling and exits with lowest failed queueIndex', async () => {
    const account = registerAccount('tb-rev', 'tb-rev@example.com');
    const f0 = seedIndexedFile({
      account,
      virtualPath: '/rv/0.bin',
      content: makePatternBuffer(64 * KIB, 41),
    });
    const f1 = seedIndexedFile({
      account,
      virtualPath: '/rv/1.bin',
      content: Buffer.from('missing-remote', 'utf8'),
    });
    seedIndexedFile({
      account,
      virtualPath: '/rv/2.bin',
      content: Buffer.from('never-started', 'utf8'),
    });
    env.sqlite.prepare('UPDATE files SET hash = ? WHERE id = ?').run('0'.repeat(32), f0.fileId);

    const b0 = fakeDrive.addBarrier({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${f0.driveFileId}`,
      once: true,
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${f1.driveFileId}`,
      status: 404,
      once: true,
    });

    const outDir = path.join(workDir, 'rv-out');
    const child = spawnCli(
      ['download', '/rv/0.bin', '/rv/1.bin', '/rv/2.bin', '-o', outDir, '--concurrency', '2', '--json'],
      {
        homeDir: env.homeDir,
        apiUrl: server.url,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.01',
        cwd: workDir,
      }
    );
    let res: CliRunResult;
    try {
      await fakeDrive.waitForBarrierHit(b0);
      await child.waitForOutput('stderr', '"event":"download_item_failed"');
    } finally {
      fakeDrive.releaseBarrier(b0);
      res = await child.waitForExit(30_000);
    }

    const contract = assertJsonCliContract(res, { expectExitCode: 1 });
    assert.equal(contract.errorEnvelope?.error.code, 'RUNTIME_ERROR');
    const details = contract.errorEnvelope?.error.details as {
      requested: number;
      succeeded: number;
      skipped: number;
      failed: number;
      notStarted: number;
      failures: Array<{ queueIndex: number; exitCode: number; code: string; remotePath: string }>;
    };
    assert.equal(details.requested, 3);
    assert.equal(details.succeeded, 0);
    assert.equal(details.skipped, 0);
    assert.equal(details.failed, 2);
    assert.equal(details.notStarted, 1);
    assert.deepEqual(
      details.failures.map((f) => ({
        queueIndex: f.queueIndex,
        exitCode: f.exitCode,
        code: f.code,
        remotePath: f.remotePath,
      })),
      [
        { queueIndex: 0, exitCode: 1, code: 'RUNTIME_ERROR', remotePath: '/rv/0.bin' },
        { queueIndex: 1, exitCode: 5, code: 'UPSTREAM_ERROR', remotePath: '/rv/1.bin' },
      ]
    );
    const dispatched = getEventsByName(contract.stderrRecords, 'download_dispatched');
    assert.deepEqual(dispatched.map((e) => e.queueIndex), [0, 1]);
    const failedEvents = getEventsByName(contract.stderrRecords, 'download_item_failed');
    assert.deepEqual(failedEvents.map((e) => e.queueIndex), [1, 0]);
  });

  it('Topic C: mid-chunk job pause handles 499 UPLOAD_ABORTED without probing, shows USER_PAUSED, and resumes', async () => {
    registerAccount('tc-pause-acc', 'tc-pause@example.com');
    const payload = makePatternBuffer(5 * MIB + 512 * KIB, 73);
    const localFile = path.join(workDir, 'pause-mid.bin');
    fs.writeFileSync(localFile, payload);

    const barrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
    });

    const uploadPromise = runCliHttp([
      'upload',
      localFile,
      '/paused/mid.bin',
      '--chunk-size',
      '256K',
      '--json',
    ]);

    await Promise.race([
      fakeDrive.waitForBarrierHit(barrier),
      uploadPromise.then((early) => {
        throw new Error(`Upload exited early (${early.exitCode}): ${early.stderr}`);
      }),
    ]);

    const jobRow = env.sqlite
      .prepare("SELECT id FROM transfer_jobs WHERE kind = 'upload' ORDER BY created_at DESC LIMIT 1")
      .get() as { id: string } | undefined;
    assert.ok(jobRow?.id);

    let pauseRes: CliRunResult;
    try {
      pauseRes = await runCliHttp(['job', 'pause', jobRow.id, '--json']);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    const pauseContract = assertJsonCliContract<{
      jobId: string;
      status: string;
      pauseReason: string | null;
      offsetBytes: number;
      totalBytes: number;
    }>(pauseRes, { expectExitCode: 0 });
    assert.equal(pauseContract.stdoutJson?.jobId, jobRow.id);
    assert.equal(pauseContract.stdoutJson?.status, 'paused');
    assert.equal(pauseContract.stdoutJson?.pauseReason, 'USER_PAUSED');

    const uploadRes = await uploadPromise;
    const uploadContract = assertJsonCliContract(uploadRes, { expectExitCode: 4 });
    assert.equal(uploadContract.errorEnvelope?.error.code, 'CONFLICT');
    const details = uploadContract.errorEnvelope?.error.details as {
      jobId: string;
      status: string;
      pauseReason: string | null;
      offsetBytes: number;
      totalBytes: number;
      resumeCommand: string;
    };
    assert.equal(details.jobId, jobRow.id);
    assert.equal(details.status, 'paused');
    assert.equal(details.pauseReason, 'USER_PAUSED');
    assert.equal(details.totalBytes, payload.byteLength);
    assert.equal(details.resumeCommand, `tsubasa job resume ${jobRow.id}`);
    assert.match(uploadContract.errorEnvelope?.error.hint ?? '', new RegExp(`job resume ${jobRow.id}`));

    const probeRequests = fakeDrive
      .getRequests({ method: 'PUT', pathPrefix: '/upload/drive/v3/files' })
      .filter((r) => String(r.headers['content-range'] ?? '').startsWith('bytes */'));
    assert.equal(probeRequests.length, 0);

    const idempotentPaused = await runCliHttp(['job', 'pause', jobRow.id, '--json']);
    const idempotentPausedContract = assertJsonCliContract<{ status: string; pauseReason: string | null }>(
      idempotentPaused,
      { expectExitCode: 0 }
    );
    assert.equal(idempotentPausedContract.stdoutJson?.status, 'paused');
    assert.equal(idempotentPausedContract.stdoutJson?.pauseReason, 'USER_PAUSED');

    const listRes = await runCliHttp(['job', 'list', '--status', 'paused']);
    assert.equal(listRes.exitCode, 0);
    assert.match(listRes.stdout, /paused \(USER_PAUSED\)/);

    const resumeRes = await runCliHttp(['job', 'resume', jobRow.id, '--json']);
    const resumeContract = assertJsonCliContract<{ status: string; offsetBytes: number }>(
      resumeRes,
      { expectExitCode: 0 }
    );
    assert.equal(resumeContract.stdoutJson?.status, 'completed');
    assert.equal(resumeContract.stdoutJson?.offsetBytes, payload.byteLength);

    const idempotentDone = await runCliHttp(['job', 'pause', jobRow.id, '--json']);
    const idempotentDoneContract = assertJsonCliContract<{ status: string; pauseReason: null }>(
      idempotentDone,
      { expectExitCode: 0 }
    );
    assert.equal(idempotentDoneContract.stdoutJson?.status, 'completed');
    assert.equal(idempotentDoneContract.stdoutJson?.pauseReason, null);
  });

  it('Topic C: between-chunk pause (409 JOB_NOT_ACTIVE) checks job state without auto-unpausing via /probe', async () => {
    registerAccount('tc-between-acc', 'tc-between@example.com');
    const payload = makePatternBuffer(5 * MIB + 512 * KIB, 89);
    const localFile = path.join(workDir, 'pause-between.bin');
    fs.writeFileSync(localFile, payload);
    const stats = fs.statSync(localFile);

    const baseTransport = await createCliTransport({
      homeDir: env.homeDir,
      server: server.url,
      write: true,
    });
    let pausedJobId: string | null = null;
    let probeCalls = 0;

    const wrappedTransport: typeof baseTransport = {
      ...baseTransport,
      requestJson: async <T>(urlPath: string, init?: RequestInit): Promise<T> => {
        if (urlPath.includes('/probe')) {
          probeCalls += 1;
        }
        const res = await baseTransport.requestJson<T>(urlPath, init);
        if (!pausedJobId && urlPath.endsWith('/chunk') && init?.method === 'PUT') {
          const match = /^\/api\/transfers\/([^/]+)\/chunk$/.exec(urlPath);
          if (match) {
            pausedJobId = decodeURIComponent(match[1]);
            await baseTransport.requestJson(`/api/jobs/${encodeURIComponent(pausedJobId)}/pause`, {
              method: 'POST',
            });
          }
        }
        return res;
      },
    };

    const ctx: CliContext = {
      flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
      transport: wrappedTransport,
      stdout: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
      stderr: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
      isTTY: false,
    };

    try {
      await assert.rejects(
        () =>
          uploadLocalCandidates(ctx, {
            poolId: 1,
            candidates: [
              {
                localPath: localFile,
                relativePath: 'pause-between.bin',
                virtualPath: '/paused/between.bin',
                sizeBytes: stats.size,
                mtimeMs: stats.mtimeMs,
              },
            ],
            conflictMode: 'reject',
            chunkSizeBytes: 256 * KIB,
            concurrency: 1,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.code, 'CONFLICT', err.message);
          assert.equal(err.exitCode, EXIT_CODES.CONFLICT);
          const details = err.details as {
            jobId: string;
            status: string;
            pauseReason: string | null;
            offsetBytes: number;
            resumeCommand: string;
          };
          assert.equal(details.jobId, pausedJobId);
          assert.equal(details.status, 'paused');
          assert.equal(details.pauseReason, 'USER_PAUSED');
          assert.equal(details.offsetBytes, 256 * KIB);
          assert.equal(details.resumeCommand, `tsubasa job resume ${pausedJobId}`);
          return true;
        }
      );

      assert.ok(pausedJobId);
      assert.equal(probeCalls, 0);
      const row = env.sqlite
        .prepare('SELECT status, pause_reason as pauseReason FROM transfer_jobs WHERE id = ?')
        .get(pausedJobId) as { status: string; pauseReason: string | null };
      assert.deepEqual(row, { status: 'paused', pauseReason: 'USER_PAUSED' });
    } finally {
      await baseTransport.close();
    }
  });

  it('Topic C: jobWaiter emits pauseReason-specific exit codes and hints', async () => {
    const noopStream = new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream;
    const cases = [
      {
        reason: 'DAILY_TRANSFER_CAP',
        code: 'TRANSFER_QUOTA_EXCEEDED',
        exitCode: EXIT_CODES.QUOTA,
        hintRe: /24h transfer window resets/,
      },
      {
        reason: 'USER_PAUSED',
        code: 'USER_PAUSED',
        exitCode: EXIT_CODES.CONFLICT,
        hintRe: /job resume job-test.*to continue/,
      },
      {
        reason: 'SESSION_EXPIRED',
        code: 'CONFLICT',
        exitCode: EXIT_CODES.CONFLICT,
        hintRe: /restart the expired Drive session/,
      },
    ];

    for (const tc of cases) {
      const ctx: CliContext = {
        flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
        transport: {
          mode: 'local',
          serverUrl: null,
          homeDir: env.homeDir,
          dbPath: env.dbPath,
          oauthsDir: path.join(env.homeDir, '.oauths'),
          dbFingerprint: 'test',
          request: () => {
            throw new Error('unexpected request');
          },
          requestJson: async <T>() =>
            ({
              job: { pauseReason: tc.reason, lastError: null },
              targetAccountSummary: [],
              failedItems: [],
              failedItemsTotal: 0,
            }) as T,
          handleOAuthCallback: () => {
            throw new Error('unexpected handleOAuthCallback');
          },
          backupDatabase: () => {
            throw new Error('unexpected backupDatabase');
          },
          close: async () => {},
        },
        stdout: noopStream,
        stderr: noopStream,
        isTTY: false,
      };
      await assert.rejects(
        () =>
          runAndWaitJob(ctx, {
            wait: true,
            start: async () => ({
              jobId: 'job-test',
              status: 'paused',
              totalItems: 2,
              completedItems: 1,
              failedItems: 0,
              totalBytes: 200,
              transferredBytes: 100,
              pauseReason: tc.reason,
            }),
            getJobId: (s) => s.jobId,
            kind: 'upload',
            eventName: 'job_progress',
            labelPrefix: 'upload',
            getInlineFallback: (s) => buildInlineJobFallback(s),
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.code, tc.code);
          assert.equal(err.exitCode, tc.exitCode);
          assert.match(err.hint ?? '', tc.hintRe);
          return true;
        }
      );
    }
  });

  it('Topic C: non-retryable local chunked upload failure surfaces jobId, offsetBytes, and resumeCommand', async () => {
    registerAccount('tc-err-acc', 'tc-err@example.com');
    const payload = makePatternBuffer(5 * MIB + 512 * KIB, 101);
    const localFile = path.join(workDir, 'chunk-fail.bin');
    fs.writeFileSync(localFile, payload);

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      status: 400,
      once: true,
    });
    const res = await runCliHttp([
      'upload',
      localFile,
      '/errors/chunk-fail.bin',
      '--chunk-size',
      '256K',
      '--json',
    ]);
    const contract = assertJsonCliContract(res, { expectExitCode: 1 });
    const details = contract.errorEnvelope?.error.details as {
      jobId?: string;
      virtualPath?: string;
      offsetBytes?: number;
      totalBytes?: number;
      resumeCommand?: string;
    };
    assert.ok(details.jobId);
    assert.equal(details.virtualPath, '/errors/chunk-fail.bin');
    assert.equal(details.offsetBytes, 0);
    assert.equal(details.totalBytes, payload.byteLength);
    assert.equal(details.resumeCommand, `tsubasa job resume ${details.jobId}`);
    assert.match(contract.errorEnvelope?.error.hint ?? '', new RegExp(`job resume ${details.jobId}`));
  });

  it('Slice 4: import auth reuses cache, stays off writer.lock in --local mode, and handles pending/failed sessions cleanly', async () => {
    const ext = registerExternalSourceAccount('s4-auth-reuse@example.com');
    const lockPath = path.join(env.homeDir, 'data', 'tsubasa.writer.lock');
    const hadLock = fs.existsSync(lockPath);
    const savedLock = hadLock ? fs.readFileSync(lockPath, 'utf8') : null;
    try {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, command: 'fake-holder', cwd: workDir, startedAt: Date.now() }),
        'utf8'
      );
      const localRes = await runCli(
        ['--local', 'import', 'auth', '--source-auth', ext.credPath, '--json'],
        {
          homeDir: env.homeDir,
          env: {
            TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
            TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          },
        }
      );
      const localContract = assertJsonCliContract<{
        authorized: boolean;
        reused: boolean;
        cacheKey: string;
      }>(localRes, { expectExitCode: 0 });
      assert.equal(localContract.stdoutJson?.authorized, true);
      assert.equal(localContract.stdoutJson?.reused, true);
      assert.equal(
        localContract.stdoutJson?.cacheKey,
        getSourceTokenCacheKey(ext.handle.clientId, 'drive')
      );
    } finally {
      if (hadLock && savedLock !== null) {
        fs.writeFileSync(lockPath, savedLock, 'utf8');
      } else if (fs.existsSync(lockPath)) {
        fs.unlinkSync(lockPath);
      }
    }

    const { default: http } = await import('node:http');
    let pollCount = 0;
    let mode: 'authorize' | 'expire' = 'authorize';
    const authStub = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const url = req.url ?? '/';
      if (url === '/api/health') {
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'stub' }));
        return;
      }
      if (req.method === 'GET' && url === '/api/pools') {
        res.end(
          JSON.stringify({
            pools: [
              {
                id: 1,
                name: 'Pool 1',
                slug: 'pool-1',
                sortOrder: 0,
                driveFolderName: '.tsubasa-pool-1',
                isSharePool: false,
                accountCount: 0,
                fileCount: 0,
                totalBytes: 0,
              },
            ],
          })
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/transfers/source-auth/start') {
        pollCount = 0;
        res.end(
          JSON.stringify({
            sessionId: 'sess-s4',
            status: 'pending',
            authUrl: 'https://accounts.example.test/oauth?state=abc',
            reused: false,
            cacheKey: 'drive_stub',
            expiresAt: Date.now() + 60_000,
          })
        );
        return;
      }
      if (req.method === 'GET' && url === '/api/transfers/source-auth/sess-s4') {
        pollCount += 1;
        if (pollCount < 2) {
          res.end(
            JSON.stringify({
              sessionId: 'sess-s4',
              status: 'pending',
              cacheKey: 'drive_stub',
              expiresAt: Date.now() + 60_000,
              email: null,
              sourcePermissionId: null,
            })
          );
          return;
        }
        res.end(
          JSON.stringify(
            mode === 'authorize'
              ? {
                  sessionId: 'sess-s4',
                  status: 'authorized',
                  cacheKey: 'drive_stub',
                  expiresAt: Date.now() + 60_000,
                  email: 'pending@example.com',
                  sourcePermissionId: 'perm-1',
                }
              : {
                  sessionId: 'sess-s4',
                  status: 'expired',
                  cacheKey: 'drive_stub',
                  expiresAt: Date.now() - 1000,
                  email: null,
                  sourcePermissionId: null,
                  errorCode: 'SOURCE_AUTH_REQUIRED',
                }
          )
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
    });
    await new Promise<void>((resolve) => authStub.listen(0, '127.0.0.1', () => resolve()));
    const addr = authStub.address();
    assert.ok(addr && typeof addr !== 'string');
    const stubUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const okRes = await runCli(
        ['--server', stubUrl, 'import', 'auth', '--source-auth', ext.credPath, '--no-browser', '--json'],
        { homeDir: env.homeDir }
      );
      const okContract = assertJsonCliContract<{
        authorized: boolean;
        reused: boolean;
        sessionId: string;
      }>(okRes, { expectExitCode: 0 });
      assert.equal(okContract.stdoutJson?.authorized, true);
      assert.equal(okContract.stdoutJson?.reused, false);
      assert.equal(okContract.stdoutJson?.sessionId, 'sess-s4');
      assert.ok(getEventsByName(okContract.stderrRecords, 'source_auth_url').length >= 1);

      mode = 'expire';
      const expRes = await runCli(
        ['--server', stubUrl, 'import', 'auth', '--source-auth', ext.credPath, '--no-browser', '--json'],
        { homeDir: env.homeDir }
      );
      const expContract = assertJsonCliContract(expRes, { expectExitCode: 5 });
      assert.equal(expContract.errorEnvelope?.error.code, 'SOURCE_AUTH_REQUIRED');
    } finally {
      await new Promise<void>((resolve) => authStub.close(() => resolve()));
    }
  });

  it('Slice 4: plan import-drive --items-limit surfaces packability, skipped bytes, and truncation', async () => {
    registerAccount('s4-plan-dst', 's4-plan-dst@example.com');
    const ext = registerExternalSourceAccount('s4-plan-src@example.com');
    const folder = fakeDrive.seedFolder(ext.handle.email, { name: 'Slice4Plan' });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'a.bin',
      parents: [folder.id],
      content: makePatternBuffer(128, 3),
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'b.bin',
      parents: [folder.id],
      content: makePatternBuffer(256, 7),
    });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'doc',
      parents: [folder.id],
      mimeType: 'application/vnd.google-apps.document',
      content: Buffer.alloc(0),
    });

    const summaryOnly = await runCliHttp([
      'plan',
      'import-drive',
      folder.id,
      '--dest',
      '/planned',
      '--source-auth',
      ext.credPath,
      '--items-limit',
      '0',
      '--json',
    ]);
    const summaryContract = assertJsonCliContract<{
      feasible: boolean;
      canPack: boolean;
      packingStrategy: string;
      unplaceableCount: number;
      unplaceableBytes: number;
      skippedBytesByReason: Record<string, number>;
      totalSkippedBytes: number;
      projectedAccountSummary: Array<{ accountRef: string }>;
      itemsLimit: number;
      itemsTotal: number;
      itemsTruncated: boolean;
      items: unknown[];
    }>(summaryOnly, { expectExitCode: 0 });
    assert.equal(summaryContract.stdoutJson?.feasible, true);
    assert.equal(summaryContract.stdoutJson?.canPack, true);
    assert.ok(summaryContract.stdoutJson?.packingStrategy);
    assert.equal(summaryContract.stdoutJson?.unplaceableCount, 0);
    assert.equal(summaryContract.stdoutJson?.unplaceableBytes, 0);
    assert.equal(summaryContract.stdoutJson?.itemsLimit, 0);
    assert.equal(summaryContract.stdoutJson?.itemsTotal, 3);
    assert.equal(summaryContract.stdoutJson?.itemsTruncated, true);
    assert.deepEqual(summaryContract.stdoutJson?.items, []);
    assert.equal(typeof summaryContract.stdoutJson?.totalSkippedBytes, 'number');
    assert.ok(summaryContract.stdoutJson?.skippedBytesByReason);
    assert.ok((summaryContract.stdoutJson?.projectedAccountSummary.length ?? 0) >= 1);

    const bounded = await runCliHttp([
      'plan',
      'import-drive',
      folder.id,
      '--dest',
      '/planned',
      '--source-auth',
      ext.credPath,
      '--items-limit',
      '1',
    ]);
    assert.equal(bounded.exitCode, 0, bounded.stderr);
    assert.match(bounded.stdout, /FEASIBLE:\s+YES/);
    assert.match(bounded.stdout, /Showing 1 of 3 item\(s\)/);
  });

  it('Slice 4: import drive starts async with idempotencyKey and polls summary in HTTP and --local modes', async () => {
    registerAccount('s4-imp-dst', 's4-imp-dst@example.com');
    const ext = registerExternalSourceAccount('s4-imp-src@example.com');
    const folder = fakeDrive.seedFolder(ext.handle.email, { name: 'Slice4Import' });
    fakeDrive.seedFile(ext.handle.email, {
      name: 'item.bin',
      parents: [folder.id],
      content: makePatternBuffer(512, 11),
    });

    const httpRes = await runCliHttp([
      'import',
      'drive',
      folder.id,
      '--dest',
      '/s4-http',
      '--source-auth',
      ext.credPath,
      '--idempotency-key',
      's4-idem-http-1',
      '--progress-interval',
      '50',
      '--json',
    ]);
    const httpContract = assertJsonCliContract<{
      jobId: string;
      status: string;
      phase: string | null;
      idempotencyKey: string;
      completedItems: number;
      activeShareCount: number;
      warnings: string[];
      copiedBytes: number;
      streamedBytes: number;
    }>(httpRes, { expectExitCode: 0 });
    assert.equal(httpContract.stdoutJson?.status, 'completed');
    assert.equal(httpContract.stdoutJson?.idempotencyKey, 's4-idem-http-1');
    assert.equal(httpContract.stdoutJson?.completedItems, 1);
    assert.equal(httpContract.stdoutJson?.activeShareCount, 0);
    assert.ok(Array.isArray(httpContract.stdoutJson?.warnings));
    assert.equal(httpContract.stdoutJson?.copiedBytes, 512);
    assert.equal(httpContract.stdoutJson?.streamedBytes, 0);
    const httpEvents = getEventsByName(httpContract.stderrRecords, 'import_progress');
    assert.ok(httpEvents.length >= 1);
    assert.equal(httpEvents[0].jobId, httpContract.stdoutJson?.jobId);

    const { default: os } = await import('node:os');
    const localHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tsubasa-s4-local-'));
    try {
      const localDst = fakeDrive.addAccount({
        accountId: 's4-local-dst',
        email: 's4-local-dst@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      const localRoot = fakeDrive.seedFolder(localDst.email, {
        name: '.tsubasa-pool-1',
        parents: [localDst.rootFolderId],
      });
      const localOauth = path.join(localHome, '.oauths');
      fs.mkdirSync(localOauth, { recursive: true });
      fs.writeFileSync(
        path.join(localOauth, `${localDst.accountId}.json`),
        JSON.stringify({
          installed: {
            client_id: localDst.clientId,
            client_secret: localDst.clientSecret,
            redirect_uris: ['http://127.0.0.1/api/auth/callback'],
          },
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(localOauth, `${localDst.accountId}.tokens.json`),
        JSON.stringify({
          access_token: localDst.accessToken,
          refresh_token: localDst.refreshToken,
          expiry_date: Date.now() + 3_600_000,
        }),
        'utf8'
      );
      const localTokenPath = getSourceTokenPath(ext.handle.clientId, 'drive', localHome);
      fs.mkdirSync(path.dirname(localTokenPath), { recursive: true });
      fs.copyFileSync(
        getSourceTokenPath(ext.handle.clientId, 'drive', env.homeDir),
        localTokenPath
      );

      const localEnvVars = {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      };
      const initRes = await runCli(['--local', 'status', '--json'], {
        homeDir: localHome,
        env: localEnvVars,
      });
      assert.equal(initRes.exitCode, 0, initRes.stderr);
      const { default: Database } = await import('better-sqlite3');
      const localDb = new Database(path.join(localHome, 'data', 'tsubasa.db'));
      try {
        localDb
          .prepare(
            `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
             VALUES (?, ?, ?, 1, ?, 0, ?, 'idle')`
          )
          .run(localDst.accountId, localDst.email, localDst.displayName, localDst.quotaLimitBytes, localRoot.id);
      } finally {
        localDb.close();
      }

      const localRes = await runCli(
        [
          '--local',
          'import',
          'drive',
          folder.id,
          '--dest',
          '/s4-local',
          '--source-auth',
          ext.credPath,
          '--idempotency-key',
          's4-idem-local-1',
          '--progress-interval',
          '50',
          '--json',
        ],
        { homeDir: localHome, env: localEnvVars }
      );
      const localContract = assertJsonCliContract<{
        jobId: string;
        status: string;
        completedItems: number;
        activeShareCount: number;
      }>(localRes, { expectExitCode: 0 });
      assert.equal(localContract.stdoutJson?.status, 'completed');
      assert.equal(localContract.stdoutJson?.completedItems, 1);
      assert.equal(localContract.stdoutJson?.activeShareCount, 0);
      const localEvents = getEventsByName(localContract.stderrRecords, 'import_progress');
      assert.ok(localEvents.length >= 1);
      assert.equal(localEvents[0].jobId, localContract.stdoutJson?.jobId);
    } finally {
      fs.rmSync(localHome, { recursive: true, force: true });
    }
  });

  it('Slice 4: job pause supports import_drive, and job status --follow exits nonzero on terminal failure/pause/cancel/unrevoked shares', async () => {
    registerAccount('s4-job-dst', 's4-job-dst@example.com');
    const ext = registerExternalSourceAccount('s4-job-src@example.com');
    const insertJob = env.sqlite.prepare(
      `INSERT INTO transfer_jobs
        (id, kind, status, pool_id, mode, conflict_policy, total_items, completed_items, failed_items, skipped_items, total_bytes, transferred_bytes, pause_reason, last_error, metadata_json)
       VALUES (?, 'import_drive', ?, 1, 'copy', 'skip', 2, ?, ?, 0, 200, 100, ?, ?, ?)`
    );
    insertJob.run(
      's4-paused-imp',
      'paused',
      1,
      0,
      'USER_PAUSED',
      null,
      JSON.stringify({ phase: 'paused', errorCode: 'USER_PAUSED', warnings: ['warn-a'] })
    );
    insertJob.run(
      's4-failed-imp',
      'failed',
      0,
      1,
      null,
      'rate limit hit',
      JSON.stringify({ phase: 'failed', errorCode: 'DRIVE_RATE_LIMITED', retryAfterMs: 2000 })
    );
    insertJob.run(
      's4-cancel-imp',
      'cancelled',
      0,
      0,
      null,
      null,
      JSON.stringify({ phase: 'cancelled' })
    );
    insertJob.run(
      's4-shares-imp',
      'completed',
      2,
      0,
      null,
      null,
      JSON.stringify({
        phase: 'completed',
        errorCode: 'SHARES_NOT_REVOKED',
        sourceAuthPath: ext.credPath,
        sourceScopeMode: 'drive',
        sourceFolderId: 'missing-folder',
        destPath: '/s4',
        mode: 'copy',
        conflictMode: 'skip',
        scanCompleted: true,
        warnings: ['1 temporary Drive share(s) could not be revoked'],
      })
    );
    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, created_at, revoked_at)
         VALUES ('s4-shares-imp', 'missing-folder', 's4-job-dst', 'perm-1', unixepoch(), NULL)`
      )
      .run();

    const dryPause = await runCliHttp(['job', 'pause', 's4-paused-imp', '--dry-run', '--json']);
    assertJsonCliContract<{ action: string; kind: string }>(dryPause, { expectExitCode: 0 });

    const pausedRes = await runCliHttp(['job', 'pause', 's4-paused-imp', '--json']);
    const pausedContract = assertJsonCliContract<{
      jobId: string;
      status: string;
      activeShareCount: number;
      warnings: string[];
    }>(pausedRes, { expectExitCode: 0 });
    assert.equal(pausedContract.stdoutJson?.status, 'paused');
    assert.equal(pausedContract.stdoutJson?.activeShareCount, 0);
    assert.deepEqual(pausedContract.stdoutJson?.warnings, ['warn-a']);

    const snap = await runCliHttp(['job', 'status', 's4-shares-imp', '--json']);
    assertJsonCliContract<{ activeShareCount: number }>(snap, { expectExitCode: 0 });

    const cases: Array<{ id: string; code: string; exitCode: number; hintRe: RegExp }> = [
      { id: 's4-paused-imp', code: 'USER_PAUSED', exitCode: 4, hintRe: /job resume s4-paused-imp/ },
      { id: 's4-failed-imp', code: 'DRIVE_RATE_LIMITED', exitCode: 5, hintRe: /job resume s4-failed-imp/ },
      { id: 's4-cancel-imp', code: 'CONFLICT', exitCode: 4, hintRe: /.*/ },
      { id: 's4-shares-imp', code: 'SHARES_NOT_REVOKED', exitCode: 4, hintRe: /job resume s4-shares-imp/ },
    ];
    for (const tc of cases) {
      const followRes = await runCliHttp(['job', 'status', tc.id, '--follow', '--json']);
      const followContract = assertJsonCliContract(followRes, { expectExitCode: tc.exitCode });
      assert.equal(followContract.errorEnvelope?.error.code, tc.code);
      if (tc.id !== 's4-cancel-imp') {
        assert.match(followContract.errorEnvelope?.error.hint ?? '', tc.hintRe);
      }
    }

    const resumeShares = await runCliHttp(['job', 'resume', 's4-shares-imp', '--json']);
    const resumeContract = assertJsonCliContract(resumeShares, { expectExitCode: 0 });
    assert.equal((resumeContract.stdoutJson as { activeShareCount?: number })?.activeShareCount, 0);
  });

  it('Slice 4: classifyJobFailure, transient poll retry, and HTTP vs --local Ctrl+C signal handling', async () => {
    const structuredCases: Array<{
      errorCode?: string;
      status: string;
      pauseReason?: string | null;
      activeShareCount?: number;
      expectedCode: string;
      expectedExit: number;
    }> = [
      { status: 'paused', errorCode: 'DAILY_TRANSFER_CAP', expectedCode: 'DAILY_TRANSFER_CAP', expectedExit: 3 },
      { status: 'paused', errorCode: 'TARGET_STORAGE_EXCEEDED', expectedCode: 'TARGET_STORAGE_EXCEEDED', expectedExit: 3 },
      { status: 'failed', errorCode: 'INSUFFICIENT_STORAGE', expectedCode: 'INSUFFICIENT_STORAGE', expectedExit: 3 },
      { status: 'paused', errorCode: 'DRIVE_RATE_LIMITED', expectedCode: 'DRIVE_RATE_LIMITED', expectedExit: 5 },
      { status: 'paused', errorCode: 'SHARE_RATE_LIMITED', expectedCode: 'SHARE_RATE_LIMITED', expectedExit: 5 },
      { status: 'failed', errorCode: 'SHARING_RATE_LIMIT_EXCEEDED', expectedCode: 'SHARING_RATE_LIMIT_EXCEEDED', expectedExit: 5 },
      { status: 'failed', errorCode: 'SOURCE_QUOTA_EXCEEDED', expectedCode: 'SOURCE_QUOTA_EXCEEDED', expectedExit: 5 },
      { status: 'failed', errorCode: 'SOURCE_AUTH_REQUIRED', expectedCode: 'SOURCE_AUTH_REQUIRED', expectedExit: 5 },
      { status: 'failed', errorCode: 'SOURCE_IDENTITY_MISMATCH', expectedCode: 'SOURCE_IDENTITY_MISMATCH', expectedExit: 4 },
      { status: 'failed', errorCode: 'STREAM_FALLBACK_REQUIRED', expectedCode: 'STREAM_FALLBACK_REQUIRED', expectedExit: 4 },
      { status: 'paused', errorCode: 'SERVER_RESTART_RECOVERY', expectedCode: 'SERVER_RESTART_RECOVERY', expectedExit: 4 },
      { status: 'paused', errorCode: 'USER_PAUSED', expectedCode: 'USER_PAUSED', expectedExit: 4 },
      { status: 'completed', activeShareCount: 2, expectedCode: 'SHARES_NOT_REVOKED', expectedExit: 4 },
    ];
    for (const tc of structuredCases) {
      assert.deepEqual(
        classifyJobFailure({
          jobId: 'cls-s4',
          kind: 'import_drive',
          status: tc.status,
          errorCode: tc.errorCode,
          pauseReason: tc.pauseReason,
          activeShareCount: tc.activeShareCount,
          totalItems: 1,
          completedItems: tc.status === 'completed' ? 1 : 0,
          failedItemsCount: tc.status === 'failed' ? 1 : 0,
          totalBytes: 100,
          transferredBytes: 0,
        }),
        { code: tc.expectedCode, exitCode: tc.expectedExit }
      );
    }

    const noopStream = new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream;
    const requestedUrls: string[] = [];
    let transientCalls = 0;
    const retryTransport = {
      mode: 'http' as const,
      serverUrl: 'http://127.0.0.1:9999',
      homeDir: env.homeDir,
      dbPath: env.dbPath,
      oauthsDir: path.join(env.homeDir, '.oauths'),
      dbFingerprint: 'fp',
      request: async () => new Response(),
      requestJson: async <T,>(url: string): Promise<T> => {
        requestedUrls.push(url);
        transientCalls += 1;
        if (transientCalls <= 2) {
          throw new CliError('SERVER_UNREACHABLE', 'temporary blip', { exitCode: EXIT_CODES.AUTH_UPSTREAM });
        }
        return {
          job: {
            id: 'poll-retry-1',
            kind: 'import_drive',
            status: 'completed',
            poolId: 1,
            totalItems: 1,
            completedItems: 1,
            failedItems: 0,
            skippedItems: 0,
            totalBytes: 10,
            transferredBytes: 10,
            pauseReason: null,
            lastError: null,
            metadata: { phase: 'completed' },
            createdAt: 1,
            updatedAt: 2,
            completedAt: 2,
          },
          activeShareCount: 0,
        } as T;
      },
      handleOAuthCallback: async () => { throw new Error('unused'); },
      backupDatabase: async () => {},
      close: async () => {},
    };
    const polled = await pollJobUntilTerminal(
      { flags: { ...createDefaultGlobalFlags(), quiet: true }, transport: retryTransport, stdout: noopStream, stderr: noopStream, isTTY: false },
      'poll-retry-1',
      { pollIntervalMs: 1, pollRetryBaseMs: 1, pollRetryMaxMs: 2 }
    );
    assert.equal(polled.job.status, 'completed');
    assert.ok(requestedUrls[0].includes('summary=1'));
    assert.equal(requestedUrls.at(-1), '/api/jobs/poll-retry-1');

    const failTransport = {
      ...retryTransport,
      requestJson: async () => {
        throw new CliError('SERVER_UNREACHABLE', 'down', { exitCode: EXIT_CODES.AUTH_UPSTREAM });
      },
    };
    await assert.rejects(
      () =>
        pollJobUntilTerminal(
          { flags: { ...createDefaultGlobalFlags(), quiet: true }, transport: failTransport, stdout: noopStream, stderr: noopStream, isTTY: false },
          'poll-fail-9',
          { pollIntervalMs: 1, pollRetryLimit: 1, pollRetryBaseMs: 1, pollRetryMaxMs: 2 }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.match(err.message, /poll-fail-9/);
        assert.match(err.hint ?? '', /job status poll-fail-9/);
        return true;
      }
    );

    let httpPauseCalls = 0;
    const httpAbort = new AbortController();
    httpAbort.abort();
    await assert.rejects(
      () =>
        pollJobUntilTerminal(
          {
            flags: { ...createDefaultGlobalFlags(), quiet: true },
            transport: {
              ...retryTransport,
              mode: 'http',
              requestJson: async (url: string) => {
                if (url.endsWith('/pause')) httpPauseCalls += 1;
                throw new Error('should not be called');
              },
            },
            stdout: noopStream,
            stderr: noopStream,
            isTTY: false,
            signal: httpAbort.signal,
          },
          'sig-http-1',
          { pollIntervalMs: 1 }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'INTERRUPTED');
        assert.equal((err.details as { serverStillRunning?: boolean }).serverStillRunning, true);
        assert.match(err.hint ?? '', /job status sig-http-1/);
        return true;
      }
    );
    assert.equal(httpPauseCalls, 0);

    let localPauseCalls = 0;
    const localAbort = new AbortController();
    localAbort.abort();
    await assert.rejects(
      () =>
        pollJobUntilTerminal(
          {
            flags: { ...createDefaultGlobalFlags(), quiet: true },
            transport: {
              ...retryTransport,
              mode: 'local',
              requestJson: async <T,>(url: string): Promise<T> => {
                if (url === '/api/jobs/sig-local-1/pause') {
                  localPauseCalls += 1;
                  return {
                    jobId: 'sig-local-1',
                    status: 'paused',
                    pauseReason: 'USER_PAUSED',
                    activeShareCount: 1,
                    warnings: ['share retry needed'],
                  } as T;
                }
                throw new Error(`unexpected ${url}`);
              },
            },
            stdout: noopStream,
            stderr: noopStream,
            isTTY: false,
            signal: localAbort.signal,
          },
          'sig-local-1',
          { pollIntervalMs: 1, pauseOnInterrupt: true }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'INTERRUPTED');
        const details = err.details as { paused?: boolean; activeShareCount?: number };
        assert.equal(details.paused, true);
        assert.equal(details.activeShareCount, 1);
        assert.match(err.hint ?? '', /job resume sig-local-1/);
        return true;
      }
    );
    assert.equal(localPauseCalls, 1);

    let readOnlyLocalPauseCalls = 0;
    const readOnlyAbort = new AbortController();
    readOnlyAbort.abort();
    await assert.rejects(
      () =>
        pollJobUntilTerminal(
          {
            flags: { ...createDefaultGlobalFlags(), quiet: true },
            transport: {
              ...retryTransport,
              mode: 'local',
              requestJson: async (url: string) => {
                if (url.endsWith('/pause')) readOnlyLocalPauseCalls += 1;
                throw new Error(`unexpected ${url}`);
              },
            },
            stdout: noopStream,
            stderr: noopStream,
            isTTY: false,
            signal: readOnlyAbort.signal,
          },
          'sig-local-ro-1',
          { pollIntervalMs: 1, pauseOnInterrupt: false }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'INTERRUPTED');
        const details = err.details as { paused?: boolean; serverStillRunning?: boolean };
        assert.equal(details.paused, false);
        assert.equal(details.serverStillRunning, false);
        assert.match(err.hint ?? '', /job status sig-local-ro-1 --items-limit 0/);
        return true;
      }
    );
    assert.equal(readOnlyLocalPauseCalls, 0);

    assert.deepEqual(
      classifyJobFailure({
        jobId: 'legacy-up',
        kind: 'import_drive',
        status: 'paused',
        pauseReason: 'USER_PAUSED',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 0,
        totalBytes: 100,
        transferredBytes: 0,
      }),
      { code: 'USER_PAUSED', exitCode: EXIT_CODES.CONFLICT }
    );
    assert.deepEqual(
      classifyJobFailure({
        jobId: 'target-unavail',
        kind: 'import_drive',
        status: 'failed',
        errorCode: 'TARGET_UNAVAILABLE',
        totalItems: 1,
        completedItems: 0,
        failedItemsCount: 1,
        totalBytes: 100,
        transferredBytes: 0,
      }),
      { code: 'TARGET_UNAVAILABLE', exitCode: EXIT_CODES.AUTH_UPSTREAM }
    );

    const stderrChunks: string[] = [];
    const captureStderr = new Writable({
      write(chunk, _enc, cb) {
        stderrChunks.push(chunk.toString('utf8'));
        cb();
      },
    }) as unknown as NodeJS.WriteStream;
    let pollHits = 0;
    const pollTimestamps: number[] = [];
    const zeroIntervalRes = await pollJobUntilTerminal(
      {
        flags: { ...createDefaultGlobalFlags(), json: true },
        transport: {
          ...retryTransport,
          requestJson: async <T,>(): Promise<T> => {
            pollHits += 1;
            pollTimestamps.push(Date.now());
            const status = pollHits === 1 ? 'running' : 'completed';
            return {
              job: {
                id: 'zero-iv-1',
                kind: 'import_drive',
                status,
                poolId: 1,
                totalItems: 1,
                completedItems: status === 'completed' ? 1 : 0,
                failedItems: 0,
                skippedItems: 0,
                totalBytes: 10,
                transferredBytes: status === 'completed' ? 10 : 0,
                pauseReason: null,
                lastError: null,
                metadata: { phase: status === 'completed' ? 'completed' : 'transferring' },
                createdAt: 1,
                updatedAt: 2,
                completedAt: status === 'completed' ? 2 : null,
              },
              activeShareCount: 0,
            } as T;
          },
        },
        stdout: noopStream,
        stderr: captureStderr,
        isTTY: false,
      },
      'zero-iv-1',
      { pollIntervalMs: 0 }
    );
    assert.equal(zeroIntervalRes.job.status, 'completed');
    assert.equal(stderrChunks.join(''), '');
    assert.ok(pollTimestamps.length >= 2);
    assert.ok(
      pollTimestamps[1] - pollTimestamps[0] >= 850,
      `Expected --progress-interval 0 to wait ~1000ms instead of tight-looping (delta=${pollTimestamps[1] - pollTimestamps[0]}ms)`
    );
  });

  it('Fix Slice D: --quiet --no-browser --json emits authUrl, quotes spaces in hints, and exits promptly on interrupted --local import auth', async () => {
    const spacedDir = path.join(workDir, 'dir with spaces');
    fs.mkdirSync(spacedDir, { recursive: true });
    const spacedCred = path.join(spacedDir, 'source creds.json');
    const uncachedHandle = fakeDrive.addAccount({
      accountId: 's4d-uncached',
      email: 's4d-uncached@example.com',
      quotaLimitBytes: QUOTA_15GB,
    });
    fs.writeFileSync(
      spacedCred,
      JSON.stringify({
        installed: {
          client_id: uncachedHandle.clientId,
          client_secret: uncachedHandle.clientSecret,
          redirect_uris: ['http://127.0.0.1'],
        },
      }),
      'utf8'
    );

    const { default: http } = await import('node:http');
    const stub = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const url = req.url ?? '/';
      if (url === '/api/health') {
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'stub' }));
        return;
      }
      if (req.method === 'GET' && url === '/api/pools') {
        res.end(
          JSON.stringify({
            pools: [
              {
                id: 1,
                name: 'Pool 1',
                slug: 'pool-1',
                sortOrder: 0,
                driveFolderName: '.tsubasa-pool-1',
                isSharePool: false,
                accountCount: 0,
                fileCount: 0,
                totalBytes: 0,
              },
            ],
          })
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/transfers/source-auth/start') {
        res.end(
          JSON.stringify({
            sessionId: 'sess-quiet',
            status: 'pending',
            authUrl: 'https://accounts.example.test/oauth?quiet=1',
            reused: false,
            cacheKey: 'drive_quiet',
            expiresAt: Date.now() + 60_000,
          })
        );
        return;
      }
      if (req.method === 'GET' && url === '/api/transfers/source-auth/sess-quiet') {
        res.end(
          JSON.stringify({
            sessionId: 'sess-quiet',
            status: 'expired',
            cacheKey: 'drive_quiet',
            expiresAt: Date.now() - 1000,
            email: null,
            sourcePermissionId: null,
            errorCode: 'SOURCE_AUTH_REQUIRED',
          })
        );
        return;
      }
      if (req.method === 'POST' && url === '/api/transfers/import-drive/plan') {
        res.writeHead(401).end(
          JSON.stringify({ error: 'Source auth needed', code: 'SOURCE_AUTH_REQUIRED' })
        );
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
    });
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
    const addr = stub.address();
    assert.ok(addr && typeof addr !== 'string');
    const stubUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const quietAuth = await runCli(
        ['--server', stubUrl, '--quiet', 'import', 'auth', '--source-auth', spacedCred, '--no-browser', '--json'],
        { homeDir: env.homeDir }
      );
      const quietContract = assertJsonCliContract(quietAuth, { expectExitCode: 5 });
      const authEvents = getEventsByName(quietContract.stderrRecords, 'source_auth_url');
      assert.equal(authEvents.length, 1);
      assert.equal(authEvents[0].authUrl, 'https://accounts.example.test/oauth?quiet=1');
      assert.ok(
        (quietContract.errorEnvelope?.error.hint ?? '').includes(`"${spacedCred}"`),
        `Expected quoted credential path in hint, got: ${quietContract.errorEnvelope?.error.hint}`
      );

      const planAuth = await runCli(
        ['--server', stubUrl, 'plan', 'import-drive', 'folder123', '--dest', '/x', '--source-auth', spacedCred, '--json'],
        { homeDir: env.homeDir }
      );
      const planContract = assertJsonCliContract(planAuth, { expectExitCode: 5 });
      assert.ok(
        (planContract.errorEnvelope?.error.hint ?? '').includes(`"${spacedCred}"`),
        `Expected quoted credential path in plan hint, got: ${planContract.errorEnvelope?.error.hint}`
      );
    } finally {
      await new Promise<void>((resolve) => stub.close(() => resolve()));
    }

    const spawned = spawnCli(
      ['--local', 'import', 'auth', '--source-auth', spacedCred, '--no-browser', '--json'],
      {
        homeDir: env.homeDir,
        env: {
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
        },
      }
    );
    const startMs = Date.now();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for source_auth_url')), 10_000);
      spawned.child.stderr?.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('source_auth_url')) {
          clearTimeout(timer);
          resolve();
        }
      });
      spawned.child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early with code ${code} before source_auth_url`));
      });
    });
    spawned.child.kill('SIGTERM');
    const exitRes = await withCliTimeout(spawned.waitForExit(), 8_000, 'Timed out waiting for --local import auth to exit after SIGTERM');
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 8_000, `Expected prompt exit after SIGTERM, took ${elapsedMs}ms`);
    assert.notEqual(exitRes.exitCode, 0);
  });

  it('Slice C: reports temporaryAccess on dry-run, strips internal job metadata, and projects verifiedHashSource', async () => {
    env.sqlite
      .prepare("INSERT INTO pools (id, name, slug, sort_order, drive_folder_name) VALUES (2, 'Archive', 'archive', 2, '_Archive')")
      .run();
    const src = registerAccount('sc-src', 'sc-src@example.com');
    const dst1 = registerAccount('sc-dst1', 'sc-dst1@example.com', { poolId: 2 });
    const dst2 = registerAccount('sc-dst2', 'sc-dst2@example.com', { poolId: 2 });
    seedAccountMoveFile({ account: src, virtualPath: '/docs/a.txt', content: 'alpha' });
    seedAccountMoveFile({ account: src, virtualPath: '/docs/b.txt', content: 'beta' });
    seedAccountMoveFile({ account: dst1, poolId: 2, virtualPath: '/keep/1.txt', content: 'k1' });
    seedAccountMoveFile({ account: dst2, poolId: 2, virtualPath: '/keep/2.txt', content: 'k2' });

    const expectedZero = {
      role: 'reader',
      scope: 'source_pool_root',
      pairCount: 0,
      sourceAccountCount: 0,
      targetAccountCount: 0,
    };

    const sameCopyJson = assertJsonCliContract<{ temporaryAccess: typeof expectedZero }>(
      await runCliHttp(['cp', '/docs/a.txt', '/', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.deepEqual(sameCopyJson.stdoutJson?.temporaryAccess, expectedZero);
    const sameCopyText = await runCliHttp(['cp', '/docs/a.txt', '/', '--dry-run']);
    assert.equal(sameCopyText.exitCode, 0);
    assert.doesNotMatch(sameCopyText.stdout, /Temporary access:|No temporary access/i);

    const sameRenameJson = assertJsonCliContract<{ temporaryAccess: typeof expectedZero }>(
      await runCliHttp(['mv', '/docs/a.txt', '/docs/a-renamed.txt', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.deepEqual(sameRenameJson.stdoutJson?.temporaryAccess, expectedZero);

    const sameMoveJson = assertJsonCliContract<{ temporaryAccess: typeof expectedZero }>(
      await runCliHttp(['mv', '/docs/a.txt', '/', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.deepEqual(sameMoveJson.stdoutJson?.temporaryAccess, expectedZero);

    const sameMultiMoveJson = assertJsonCliContract<{ temporaryAccess: typeof expectedZero }>(
      await runCliHttp(['mv', '/docs/a.txt', '/docs/b.txt', '/', '--dry-run', '--json']),
      { expectExitCode: 0 }
    );
    assert.deepEqual(sameMultiMoveJson.stdoutJson?.temporaryAccess, expectedZero);

    const singlePairJson = assertJsonCliContract<{
      temporaryAccess: {
        role: string;
        scope: string;
        pairCount: number;
        sourceAccountCount: number;
        targetAccountCount: number;
      };
    }>(await runCliHttp(['cp', 'pool-1:/docs/a.txt', 'archive:/', '--dry-run', '--json']), { expectExitCode: 0 });
    assert.deepEqual(singlePairJson.stdoutJson?.temporaryAccess, {
      role: 'reader',
      scope: 'source_pool_root',
      pairCount: 1,
      sourceAccountCount: 1,
      targetAccountCount: 1,
    });
    const singlePairText = await runCliHttp(['cp', 'pool-1:/docs/a.txt', 'archive:/', '--dry-run']);
    assert.equal(singlePairText.exitCode, 0);
    assert.match(
      singlePairText.stdout,
      /Temporary access: reader on source pool folders \(1 account pair\), revoked when the job ends/
    );

    const metaJobId = 'sc-meta-strip';
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, conflict_policy, total_items, completed_items, metadata_json)
         VALUES (?, 'cross_pool_copy', 'completed', 2, 1, 'reject', 3, 3, ?)`
      )
      .run(
        metaJobId,
        JSON.stringify({
          conflictMode: 'reject',
          phase: null,
          errorCode: null,
          sourceFolderPaths: [],
          destFolderPaths: ['/docs', '/docs/sub'],
        })
      );
    const insItem = env.sqlite.prepare(
      `INSERT INTO transfer_job_items (id, job_id, status, virtual_path, file_name, expected_hash, verified_hash, verified_hash_source)
       VALUES (?, ?, 'completed', ?, ?, ?, ?, ?)`
    );
    insItem.run('sc-vi-1', metaJobId, '/docs/1.txt', '1.txt', '111', '111', 'drive_md5');
    insItem.run('sc-vi-2', metaJobId, '/docs/2.txt', '2.txt', '222', null, 'not_observed');
    insItem.run('sc-vi-3', metaJobId, '/docs/3.txt', '3.txt', '333', '333', null);

    const zeroStatus = assertJsonCliContract<{ job: { metadata: Record<string, unknown> } }>(
      await runCliHttp(['job', 'status', metaJobId, '--limit', '0', '--json']),
      { expectExitCode: 0 }
    );
    assert.equal('destFolderPaths' in (zeroStatus.stdoutJson?.job.metadata ?? {}), false);
    assert.equal('sourceFolderPaths' in (zeroStatus.stdoutJson?.job.metadata ?? {}), false);
    assert.equal(zeroStatus.stdoutJson?.job.metadata.conflictMode, 'reject');

    const fullStatus = assertJsonCliContract<{
      items: Array<{ id: string; verifiedHash: string | null; verifiedHashSource: string | null }>;
    }>(await runCliHttp(['job', 'status', metaJobId, '--limit', '10', '--json']), { expectExitCode: 0 });
    const itemMap = new Map((fullStatus.stdoutJson?.items ?? []).map((it) => [it.id, it]));
    assert.equal(itemMap.get('sc-vi-1')?.verifiedHashSource, 'drive_md5');
    assert.equal(itemMap.get('sc-vi-2')?.verifiedHashSource, 'not_observed');
    assert.equal(itemMap.get('sc-vi-2')?.verifiedHash, null);
    assert.equal(itemMap.get('sc-vi-3')?.verifiedHashSource, null);
  });

  it('Slice C: displays phase and sharesOpen in TTY/non-TTY progress and emits immediately on phase change', async () => {
    const snapshots = [
      { status: 'running', phase: 'preparing_shares', completedItems: 0, totalItems: 2, transferredBytes: 0, totalBytes: 20, activeShareCount: 2 },
      { status: 'running', phase: 'transferring', completedItems: 0, totalItems: 2, transferredBytes: 0, totalBytes: 20, activeShareCount: 2 },
      { status: 'running', phase: null, completedItems: 1, totalItems: 2, transferredBytes: 10, totalBytes: 20, activeShareCount: 0 },
      { status: 'completed', phase: null, completedItems: 2, totalItems: 2, transferredBytes: 20, totalBytes: 20, activeShareCount: 0 },
    ];
    for (const isTTY of [false, true]) {
      let idx = 0;
      let errBuf = '';
      const stderrStream = {
        isTTY,
        write(chunk: string | Uint8Array) {
          errBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          return true;
        },
      } as unknown as NodeJS.WriteStream;
      const ctx: CliContext = {
        stdout: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
        stderr: stderrStream,
        isTTY,
        flags: { ...createDefaultGlobalFlags(), json: false, quiet: false },
        transport: {
          mode: 'http',
          serverUrl: 'http://127.0.0.1:1',
          homeDir: env.homeDir,
          dbPath: env.dbPath,
          oauthsDir: path.join(env.homeDir, '.oauths'),
          dbFingerprint: 'test',
          async request() { throw new Error('unused'); },
          async requestJson<T>() {
            const snap = snapshots[Math.min(idx, snapshots.length - 1)];
            idx += 1;
            return {
              job: {
                id: 'prog-1',
                kind: 'cross_pool_copy',
                status: snap.status,
                phase: snap.phase,
                poolId: 2,
                totalItems: snap.totalItems,
                completedItems: snap.completedItems,
                failedItems: 0,
                skippedItems: 0,
                totalBytes: snap.totalBytes,
                transferredBytes: snap.transferredBytes,
                pauseReason: null,
                lastError: null,
                metadata: { phase: snap.phase },
                createdAt: 0,
                updatedAt: 0,
                completedAt: null,
              },
              activeShareCount: snap.activeShareCount,
            } as T;
          },
          handleOAuthCallback: () => { throw new Error('unexpected handleOAuthCallback'); },
          backupDatabase: () => { throw new Error('unexpected backupDatabase'); },
          async close() {},
        },
      };

      await pollJobUntilTerminal(ctx, 'prog-1', { labelPrefix: 'cp', pollIntervalMs: 1 });
      if (isTTY) {
        assert.match(errBuf, /cp prog-1:0\/2 preparing_shares sharesOpen=2/);
        assert.match(errBuf, /cp prog-1:0\/2 transferring sharesOpen=2/);
        assert.match(errBuf, /cp prog-1:1\/2\s/);
        assert.doesNotMatch(errBuf, /cp prog-1:1\/2.*sharesOpen=/);
      } else {
        assert.match(errBuf, /\[cp\] prog-1 running \(preparing_shares\): 0\/2 completed, 0 failed \(0 B \/ 20 B\) sharesOpen=2/);
        assert.match(errBuf, /\[cp\] prog-1 running \(transferring\): 0\/2 completed, 0 failed \(0 B \/ 20 B\) sharesOpen=2/);
        assert.match(errBuf, /\[cp\] prog-1 running: 1\/2 completed, 0 failed \(10 B \/ 20 B\)\n/);
        assert.doesNotMatch(errBuf, /1\/2 completed.*sharesOpen=/);
      }
    }
  });

  it('Slice C: exits 4 SHARES_NOT_REVOKED with kind-specific message and hint across foreground cp, resume, and follow', async () => {
    env.sqlite
      .prepare("INSERT INTO pools (id, name, slug, sort_order, drive_folder_name) VALUES (2, 'Archive', 'archive', 2, '_Archive')")
      .run();
    const src = registerAccount('sh-src', 'sh-src@example.com');
    registerAccount('sh-dst', 'sh-dst@example.com', { poolId: 2 });
    seedAccountMoveFile({ account: src, virtualPath: '/share-test/a.txt', content: 'hello' });

    const faultId = fakeDrive.addFault({
      method: 'DELETE',
      pathRegex: '/permissions/',
      status: 403,
      message: 'cannot revoke',
    });
    let copyJobId: string | undefined;
    try {
      const cpRes = assertJsonCliContract(
        await runCliHttp(['cp', 'pool-1:/share-test/a.txt', 'archive:/', '--json']),
        { expectExitCode: 4 }
      );
      assert.equal(cpRes.errorEnvelope?.error.code, 'SHARES_NOT_REVOKED');
      assert.match(
        cpRes.errorEnvelope?.error.message ?? '',
        /Copy completed, but \d+ temporary Drive share\(s\) are still open\./
      );
      copyJobId = (cpRes.errorEnvelope?.error.details as { jobId?: string })?.jobId;
      assert.ok(copyJobId);
      assert.match(
        cpRes.errorEnvelope?.error.hint ?? '',
        new RegExp(`Run 'tsubasa job resume ${copyJobId}' to retry cleanup\\. Files will not be copied again\\.`)
      );

      const followRes = assertJsonCliContract(
        await runCliHttp(['job', 'status', copyJobId, '--follow', '--json']),
        { expectExitCode: 4 }
      );
      assert.equal(followRes.errorEnvelope?.error.code, 'SHARES_NOT_REVOKED');

      const detachResume = assertJsonCliContract<{ activeShareCount: number; status: string }>(
        await runCliHttp(['job', 'resume', copyJobId, '--detach', '--json']),
        { expectExitCode: 0 }
      );
      assert.equal(detachResume.stdoutJson?.status, 'completed');
      assert.ok((detachResume.stdoutJson?.activeShareCount ?? 0) > 0);
    } finally {
      fakeDrive.removeFault(faultId);
    }

    assert.ok(copyJobId);
    const cleaned = assertJsonCliContract<{ status: string; activeShareCount: number }>(
      await runCliHttp(['job', 'resume', copyJobId, '--json']),
      { expectExitCode: 0 }
    );
    assert.equal(cleaned.stdoutJson?.status, 'completed');
    assert.equal(cleaned.stdoutJson?.activeShareCount, 0);

    await assert.rejects(
      () =>
        runAndWaitJob(
          {
            stdout: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
            stderr: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
            isTTY: false,
            flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
            transport: {
              mode: 'local',
              serverUrl: null,
              homeDir: env.homeDir,
              dbPath: env.dbPath,
              oauthsDir: path.join(env.homeDir, '.oauths'),
              dbFingerprint: 'test',
              async request() { throw new Error('unused'); },
              async requestJson() { throw new Error('unused'); },
              handleOAuthCallback: () => { throw new Error('unexpected handleOAuthCallback'); },
              backupDatabase: () => { throw new Error('unexpected backupDatabase'); },
              async close() {},
            },
          },
          {
            wait: true,
            kind: 'account_evacuate',
            eventName: 'evacuate_progress',
            labelPrefix: 'evacuate',
            getJobId: () => 'local-evac-1',
            getInlineFallback: buildInlineJobFallback,
            start: async () => ({
              status: 'completed',
              phase: null,
              errorCode: 'SHARES_NOT_REVOKED',
              activeShareCount: 2,
              totalItems: 1,
              completedItems: 1,
              failedItems: 0,
              totalBytes: 10,
              transferredBytes: 10,
              lastError: 'Evacuation completed, but 2 temporary Drive share(s) are still open. Account removal deferred until shares are revoked.',
            }),
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.code, 'SHARES_NOT_REVOKED');
        assert.equal(err.exitCode, 4);
        assert.match(err.message, /Evacuation completed, but 2 temporary Drive share\(s\) are still open\. Account removal deferred until shares are revoked\./);
        assert.match(err.hint ?? '', /Run 'tsubasa job resume local-evac-1' to retry cleanup\. Files will not be copied again\./);
        return true;
      }
    );

    const statusHintCases: Array<{
      status: string;
      hintRe: RegExp;
      forbidRe?: RegExp;
    }> = [
      {
        status: 'completed',
        hintRe: /Run 'tsubasa job resume sh-hint-1' to retry cleanup\. Files will not be copied again\./,
      },
      {
        status: 'cancelled',
        hintRe: /Cancelled jobs cannot be resumed\..*Restart the server/i,
        forbidRe: /job resume/i,
      },
      {
        status: 'failed',
        hintRe: /Run 'tsubasa job resume sh-hint-1' to retry failed items and share cleanup\./,
        forbidRe: /will not be copied again/i,
      },
      {
        status: 'paused',
        hintRe: /Run 'tsubasa job resume sh-hint-1' to resume pending items and retry share cleanup\./,
        forbidRe: /will not be copied again/i,
      },
    ];
    for (const tc of statusHintCases) {
      await assert.rejects(
        () =>
          runAndWaitJob(
            {
              stdout: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
              stderr: new Writable({ write(_c, _e, cb) { cb(); } }) as unknown as NodeJS.WriteStream,
              isTTY: false,
              flags: { ...createDefaultGlobalFlags(), json: true, quiet: true },
              transport: {
                mode: 'local',
                serverUrl: null,
                homeDir: env.homeDir,
                dbPath: env.dbPath,
                oauthsDir: path.join(env.homeDir, '.oauths'),
                dbFingerprint: 'test',
                async request() { throw new Error('unused'); },
                async requestJson<T>() {
                  return {
                    job: {
                      id: 'sh-hint-1',
                      kind: 'import_drive',
                      status: tc.status,
                      phase: null,
                      errorCode: 'SHARES_NOT_REVOKED',
                      pauseReason: null,
                      lastError: null,
                      metadata: { errorCode: 'SHARES_NOT_REVOKED', warnings: [] },
                      totalItems: 2,
                      completedItems: 1,
                      failedItems: tc.status === 'failed' ? 1 : 0,
                      skippedItems: 0,
                      totalBytes: 20,
                      transferredBytes: 10,
                      poolId: 1,
                      createdAt: 0,
                      updatedAt: 0,
                      completedAt: null,
                    },
                    activeShareCount: 1,
                    failedItems: [],
                    failedItemsTotal: tc.status === 'failed' ? 1 : 0,
                    targetAccountSummary: [],
                  } as T;
                },
                handleOAuthCallback: () => { throw new Error('unexpected handleOAuthCallback'); },
                backupDatabase: () => { throw new Error('unexpected backupDatabase'); },
                async close() {},
              },
            },
            {
              wait: true,
              kind: 'import_drive',
              eventName: 'import_progress',
              labelPrefix: 'import',
              getJobId: () => 'sh-hint-1',
              getInlineFallback: buildInlineJobFallback,
              start: async () => ({
                status: tc.status,
                phase: null,
                errorCode: 'SHARES_NOT_REVOKED',
                activeShareCount: 1,
                totalItems: 2,
                completedItems: 1,
                failedItems: tc.status === 'failed' ? 1 : 0,
                totalBytes: 20,
                transferredBytes: 10,
              }),
            }
          ),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.code, 'SHARES_NOT_REVOKED');
          assert.equal(err.exitCode, 4);
          assert.match(err.hint ?? '', tc.hintRe);
          if (tc.forbidRe) {
            assert.doesNotMatch(err.hint ?? '', tc.forbidRe);
          }
          return true;
        }
      );
    }
  });
});
