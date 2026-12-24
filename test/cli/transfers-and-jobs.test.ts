import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createDefaultGlobalFlags, type CliContext } from '../../src/cli/context.js';
import { toZeroCopyUint8ArrayView } from '../../src/cli/lib/chunks.js';
import { downloadFileResumable } from '../../src/cli/lib/downloadEngine.js';
import { CliError, EXIT_CODES } from '../../src/cli/lib/errors.js';
import {
  buildInlineJobFallback,
  classifyJobFailure,
  runAndWaitJob,
} from '../../src/cli/lib/jobWaiter.js';
import { writeChunkToStream } from '../../src/cli/lib/streamWrite.js';
import { uploadLocalCandidates } from '../../src/cli/lib/uploadEngine.js';
import { createCliTransport } from '../../src/cli/transport.js';
import type { StartedTsubasaServer } from '../../src/server/index.js';
import {
  assertJsonCliContract,
  runCli,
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
        const fId = `folder-${poolId}-${currentPath}`;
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

    const badStdoutJson = await runCliHttp(['download', '/binary/raw.bin', '-', '--json']);
    const badStdoutContract = assertJsonCliContract(badStdoutJson, { expectExitCode: 2 });
    assert.equal(badStdoutContract.errorEnvelope?.error.code, 'USAGE_ERROR');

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

    const defaultIntervalDest = path.join(workDir, 'events-default.bin');
    const defaultIntervalRes = await runCliHttp([
      'download',
      '/binary/events.bin',
      defaultIntervalDest,
      '--json',
    ]);
    const defaultIntervalContract = assertJsonCliContract(defaultIntervalRes, { expectExitCode: 0 });
    assert.equal(getEventsByName(defaultIntervalContract.stderrRecords, 'download_start').length, 1);
    assert.equal(getEventsByName(defaultIntervalContract.stderrRecords, 'download_complete').length, 1);
    assert.equal(getEventsByName(defaultIntervalContract.stderrRecords, 'verify_start').length, 1);
    assert.equal(getEventsByName(defaultIntervalContract.stderrRecords, 'verify_complete').length, 1);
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

    const movePoolPromise = runCliHttp([
      'account',
      'move-pool',
      src.accountId,
      '--to',
      'archive',
      '--evacuate',
      '--json',
    ]);

    await Promise.race([
      fakeDrive.waitForBarrierHit(copyBarrier),
      movePoolPromise.then((early) => {
        throw new Error(
          `move-pool exited early (${early.exitCode}) before copy barrier.\nstdout:\n${early.stdout}\nstderr:\n${early.stderr}`
        );
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fakeDrive.releaseBarrier(copyBarrier);

    const movePoolRes = await movePoolPromise;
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
    assert.equal(pausedContract.errorEnvelope?.error.code, 'TRANSFER_QUOTA_EXCEEDED');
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
});
