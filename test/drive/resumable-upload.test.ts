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

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const RESERVE_512MB = 512 * 1024 * 1024;
const DAILY_UPLOAD_CAP_750GB = 750 * 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const KIB_256 = 256 * 1024;

function md5Hex(buf: Buffer): string {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function makePatternBuffer(sizeBytes: number, seed = 17): Buffer<ArrayBuffer> {
  const buf = Buffer.allocUnsafe(sizeBytes);
  for (let i = 0; i < sizeBytes; i++) {
    buf[i] = (i * 31 + seed) & 0xff;
  }
  return buf;
}

function bufferToStream(buf: Buffer, pieceBytes = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= buf.byteLength) {
        controller.close();
        return;
      }
      const next = Math.min(offset + pieceBytes, buf.byteLength);
      controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset + offset, next - offset));
      offset = next;
    },
  });
}

function partialFailStream(buf: Buffer, err: Error): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        return;
      }
      controller.error(err);
    },
  });
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  description: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for condition: ${description}`);
}

describe('S2-5: Resumable upload and streaming transfer', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let getDriveDebugState: typeof import('../../src/server/drive/debugState.js').getDriveDebugState;
  let executeVerifiedSmallUpload: typeof import('../../src/server/drive/transfers/resumableUpload.js').executeVerifiedSmallUpload;
  let initChunkedResumableUpload: typeof import('../../src/server/drive/transfers/resumableUpload.js').initChunkedResumableUpload;
  let uploadResumableChunk: typeof import('../../src/server/drive/transfers/resumableUpload.js').uploadResumableChunk;
  let probeOrResumeUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').probeOrResumeUploadJob;
  let pauseUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').pauseUploadJob;
  let pauseUploadJobsForInstance: typeof import('../../src/server/drive/transfers/resumableUpload.js').pauseUploadJobsForInstance;
  let sweepStaleRunningUploadJobs: typeof import('../../src/server/drive/transfers/resumableUpload.js').sweepStaleRunningUploadJobs;
  let startUploadJobSweeper: typeof import('../../src/server/drive/transfers/resumableUpload.js').startUploadJobSweeper;
  let cancelUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').cancelUploadJob;
  let acquireChunkMemoryBudget: typeof import('../../src/server/drive/transfers/uploadBudget.js').acquireChunkMemoryBudget;
  let getActiveUploadCountForInstance: typeof import('../../src/server/drive/transfers/uploadBudget.js').getActiveUploadCountForInstance;
  let getResumableUploadDebugSnapshot: typeof import('../../src/server/drive/transfers/uploadBudget.js').getResumableUploadDebugSnapshot;
  let resetResumableUploadStateForTests: typeof import('../../src/server/drive/transfers/uploadBudget.js').resetResumableUploadStateForTests;
  let stopUploadJobSweeper: typeof import('../../src/server/drive/transfers/uploadBudget.js').stopUploadJobSweeper;
  let UploadAbortedError: typeof import('../../src/server/drive/core/errors.js').UploadAbortedError;
  let UploadIntegrityError: typeof import('../../src/server/drive/core/errors.js').UploadIntegrityError;
  let UploadSessionExpiredError: typeof import('../../src/server/drive/core/errors.js').UploadSessionExpiredError;
  let UploadJobStateError: typeof import('../../src/server/drive/core/errors.js').UploadJobStateError;
  let UploadOwnerMismatchError: typeof import('../../src/server/drive/core/errors.js').UploadOwnerMismatchError;
  let executeStreamingUpload: typeof import('../../src/server/drive/transfers/streaming.js').executeStreamingUpload;
  let getStreamingDownload: typeof import('../../src/server/drive/transfers/streaming.js').getStreamingDownload;
  let getTransferInFlightUploadPathsSnapshot: typeof import('../../src/server/drive/core/localIndex.js').getInFlightUploadPathsSnapshot;
  let UploadConflictError: typeof import('../../src/server/drive/core/errors.js').UploadConflictError;
  let UploadValidationError: typeof import('../../src/server/drive/core/errors.js').UploadValidationError;
  let InsufficientStorageError: typeof import('../../src/server/storage/index.js').InsufficientStorageError;

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [authMod, debugMod, errorsMod, localIndexMod, budgetMod, resumableMod, transferMod, storageMod] = await Promise.all([
      import('../../src/server/drive/core/auth.js'),
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/core/errors.js'),
      import('../../src/server/drive/core/localIndex.js'),
      import('../../src/server/drive/transfers/uploadBudget.js'),
      import('../../src/server/drive/transfers/resumableUpload.js'),
      import('../../src/server/drive/transfers/streaming.js'),
      import('../../src/server/storage/index.js'),
    ]);

    authPool = authMod.authPool;
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    getDriveDebugState = debugMod.getDriveDebugState;
    executeVerifiedSmallUpload = resumableMod.executeVerifiedSmallUpload;
    initChunkedResumableUpload = resumableMod.initChunkedResumableUpload;
    uploadResumableChunk = resumableMod.uploadResumableChunk;
    probeOrResumeUploadJob = resumableMod.probeOrResumeUploadJob;
    pauseUploadJob = resumableMod.pauseUploadJob;
    pauseUploadJobsForInstance = resumableMod.pauseUploadJobsForInstance;
    sweepStaleRunningUploadJobs = resumableMod.sweepStaleRunningUploadJobs;
    startUploadJobSweeper = resumableMod.startUploadJobSweeper;
    cancelUploadJob = resumableMod.cancelUploadJob;
    acquireChunkMemoryBudget = budgetMod.acquireChunkMemoryBudget;
    getActiveUploadCountForInstance = budgetMod.getActiveUploadCountForInstance;
    getResumableUploadDebugSnapshot = budgetMod.getResumableUploadDebugSnapshot;
    resetResumableUploadStateForTests = budgetMod.resetResumableUploadStateForTests;
    stopUploadJobSweeper = budgetMod.stopUploadJobSweeper;
    UploadAbortedError = errorsMod.UploadAbortedError;
    UploadIntegrityError = errorsMod.UploadIntegrityError;
    UploadSessionExpiredError = errorsMod.UploadSessionExpiredError;
    UploadJobStateError = errorsMod.UploadJobStateError;
    UploadOwnerMismatchError = errorsMod.UploadOwnerMismatchError;
    executeStreamingUpload = transferMod.executeStreamingUpload;
    getStreamingDownload = transferMod.getStreamingDownload;
    getTransferInFlightUploadPathsSnapshot = localIndexMod.getInFlightUploadPathsSnapshot;
    UploadConflictError = errorsMod.UploadConflictError;
    UploadValidationError = errorsMod.UploadValidationError;
    InsufficientStorageError = storageMod.InsufficientStorageError;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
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
  ): FakeDriveAccountHandle {
    const poolId = options.poolId ?? 1;
    const quotaLimitBytes = options.quotaLimitBytes ?? QUOTA_15GB;
    const quotaUsedBytes = options.quotaUsedBytes ?? 0;

    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes,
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
        handle.quotaLimitBytes,
        quotaUsedBytes,
        handle.rootFolderId
      );

    return handle;
  }

  function getRemoteNonFolderFiles(): ReturnType<FakeDriveServer['getState']>['files'] {
    return fakeDrive
      .getState()
      .files.filter((f) => f.mimeType !== 'application/vnd.google-apps.folder');
  }

  function getJobSessionUploadId(jobId: string): string {
    const row = env.sqlite
      .prepare('SELECT drive_session_uri as uri FROM transfer_job_items WHERE job_id = ? LIMIT 1')
      .get(jobId) as { uri: string } | undefined;
    assert.ok(row?.uri, `Expected drive_session_uri for job ${jobId}`);
    const parsed = new URL(row.uri);
    const uploadId = parsed.searchParams.get('upload_id');
    assert.ok(uploadId, `Expected upload_id query param in ${row.uri}`);
    return uploadId;
  }

  function sumUploadTransferLogs(accountId: string): number {
    const row = env.sqlite
      .prepare(
        `SELECT COALESCE(SUM(byte_count), 0) as total
         FROM transfer_logs
         WHERE account_id = ? AND transfer_type = 'upload'`
      )
      .get(accountId) as { total: number };
    return row.total;
  }

  it('frames multipart uploads around the original payload and counts UTF-8 metadata bytes', async () => {
    const { buildDriveMultipartBody } = await import('../../src/server/drive/transfers/uploadCommit.js');
    const payload = makePatternBuffer(KIB_256);
    const metadata = { name: '文件.bin' };
    const { boundary, body, contentLength } = buildDriveMultipartBody(metadata, 'application/octet-stream', payload);
    const prefix = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const suffix = Buffer.from(`\r\n--${boundary}--`);
    assert.equal(contentLength, prefix.length + payload.length + suffix.length);
    const reader = body.getReader();
    try {
      assert.deepEqual((await reader.read()).value, prefix);
      assert.equal((await reader.read()).value, payload);
      assert.deepEqual((await reader.read()).value, suffix);
      assert.equal((await reader.read()).done, true);
    } finally {
      reader.releaseLock();
    }
  });

  it('verifies small multipart (<= 5 MiB) and streaming/chunked (> 5 MiB) uploads with real MD5 and cleans up remote files on mismatch', async () => {
    const acc = registerAccount('acc-verify', 'verify@example.com');

    const smallPayload = makePatternBuffer(128 * 1024, 3);
    const smallMd5 = md5Hex(smallPayload);
    const smallSaved = await executeVerifiedSmallUpload(
      {
        virtualPath: '/docs/small.bin',
        sizeBytes: smallPayload.byteLength,
        mimeType: 'application/octet-stream',
        poolId: 1,
      },
      bufferToStream(smallPayload)
    );
    assert.equal(smallSaved.virtualPath, '/docs/small.bin');
    assert.equal(smallSaved.sizeBytes, smallPayload.byteLength);
    assert.equal(smallSaved.hash, smallMd5);
    assert.equal(fakeDrive.getFile(smallSaved.driveFileId)?.content.equals(smallPayload), true);

    const badSmallPayload = makePatternBuffer(32 * 1024, 5);
    fakeDrive.addFault({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { uploadType: 'multipart' },
      once: true,
      corruptMd5: '00000000000000000000000000000000',
    });
    await assert.rejects(
      executeVerifiedSmallUpload(
        {
          virtualPath: '/docs/bad-small.bin',
          sizeBytes: badSmallPayload.byteLength,
          poolId: 1,
        },
        bufferToStream(badSmallPayload)
      ),
      (err: unknown) => err instanceof UploadIntegrityError && err.code === 'CHECKSUM_MISMATCH'
    );
    assert.equal(
      getRemoteNonFolderFiles().filter((f) => f.name === 'bad-small.bin').length,
      0,
      'mismatched multipart upload must be deleted from Drive'
    );

    const largePayload = makePatternBuffer(5 * MIB + 64 * 1024, 9);
    const largeMd5 = md5Hex(largePayload);
    const largeSaved = await executeStreamingUpload(
      {
        virtualPath: '/media/large.bin',
        sizeBytes: largePayload.byteLength,
        mimeType: 'application/octet-stream',
        poolId: 1,
      },
      bufferToStream(largePayload, 256 * 1024)
    );
    assert.equal(largeSaved.sizeBytes, largePayload.byteLength);
    assert.equal(largeSaved.hash, largeMd5);
    assert.equal(fakeDrive.getFile(largeSaved.driveFileId)?.content.equals(largePayload), true);

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
      corruptSize: largePayload.byteLength - 1,
    });
    await assert.rejects(
      executeStreamingUpload(
        {
          virtualPath: '/media/bad-large.bin',
          sizeBytes: largePayload.byteLength,
          poolId: 1,
        },
        bufferToStream(largePayload, 256 * 1024)
      ),
      (err: unknown) => err instanceof UploadIntegrityError
    );
    assert.equal(
      getRemoteNonFolderFiles().filter((f) => f.name === 'bad-large.bin').length,
      0,
      'mismatched streaming upload must be deleted from Drive'
    );

    const chunkedPayload = makePatternBuffer(5 * MIB + KIB_256, 13);
    const chunkedMd5 = md5Hex(chunkedPayload);
    const chunkSize = 2 * MIB;
    const initRes = await initChunkedResumableUpload({
      virtualPath: '/chunked/archive.bin',
      sizeBytes: chunkedPayload.byteLength,
      chunkSizeBytes: chunkSize,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initRes.skipped, false);

    let offset = 0;
    let finalRes;
    while (offset < chunkedPayload.byteLength) {
      const end = Math.min(offset + chunkSize, chunkedPayload.byteLength) - 1;
      const slice = chunkedPayload.subarray(offset, end + 1);
      finalRes = await uploadResumableChunk({
        jobId: initRes.jobId,
        contentRangeHeader: `bytes ${offset}-${end}/${chunkedPayload.byteLength}`,
        bodyStream: bufferToStream(slice, 128 * 1024),
      });
      offset = finalRes.offsetBytes;
    }
    assert.equal(finalRes?.completed, true);
    assert.equal(finalRes?.file?.hash, chunkedMd5);
    assert.equal(fakeDrive.getFile(finalRes!.file!.driveFileId)?.content.equals(chunkedPayload), true);
  });

  it('Finding #12: HTTP 308 without Range header resumes at byte 0 (not end + 1) and partial Range resumes at confirmed offset', async () => {
    const acc = registerAccount('acc-f12', 'f12@example.com');
    const payload = makePatternBuffer(3 * KIB_256, 21);
    const expectedMd5 = md5Hex(payload);

    const initA = await initChunkedResumableUpload({
      virtualPath: '/f12/missing-range.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initA.skipped, false);

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
      status: 308,
      headers: {},
    });

    const missingRangeRes = await uploadResumableChunk({
      jobId: initA.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    assert.equal(missingRangeRes.completed, false);
    assert.equal(missingRangeRes.offsetBytes, 0, '308 without Range header must resume at offset 0');

    const dbOffsetA = env.sqlite
      .prepare('SELECT transferred_bytes as tb FROM transfer_jobs WHERE id = ?')
      .get(initA.jobId) as { tb: number };
    assert.equal(dbOffsetA.tb, 0);

    let off = 0;
    let doneA;
    while (off < payload.byteLength) {
      const end = Math.min(off + KIB_256, payload.byteLength) - 1;
      doneA = await uploadResumableChunk({
        jobId: initA.jobId,
        contentRangeHeader: `bytes ${off}-${end}/${payload.byteLength}`,
        bodyStream: bufferToStream(payload.subarray(off, end + 1)),
      });
      off = doneA.offsetBytes;
    }
    assert.equal(doneA?.completed, true);
    assert.equal(doneA?.file?.hash, expectedMd5);
    assert.equal(fakeDrive.getFile(doneA!.file!.driveFileId)?.content.equals(payload), true);

    const initB = await initChunkedResumableUpload({
      virtualPath: '/f12/partial-range.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: 2 * KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initB.skipped, false);

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
      status: 308,
      headers: { Range: `bytes=0-${KIB_256 - 1}` },
    });

    const partialRes = await uploadResumableChunk({
      jobId: initB.jobId,
      contentRangeHeader: `bytes 0-${2 * KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, 2 * KIB_256)),
    });
    assert.equal(partialRes.completed, false);
    assert.equal(partialRes.offsetBytes, KIB_256, 'partial 308 Range must report exact confirmed offset');

    const dbOffsetB = env.sqlite
      .prepare('SELECT transferred_bytes as tb FROM transfer_jobs WHERE id = ?')
      .get(initB.jobId) as { tb: number };
    assert.equal(dbOffsetB.tb, KIB_256);
    assert.equal(
      getResumableUploadDebugSnapshot().activeHashJobIds.includes(initB.jobId),
      false,
      'partial mid-chunk confirmation must drop out-of-sync sequential hasher instead of poisoning it'
    );
  });

  it('Finding #13: mid-chunk socket drop and retry do not poison incremental MD5 hasher', async () => {
    const acc = registerAccount('acc-f13', 'f13@example.com');
    const payload = makePatternBuffer(3 * KIB_256, 37);
    const expectedMd5 = md5Hex(payload);

    const init = await initChunkedResumableUpload({
      virtualPath: '/f13/retry-md5.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init.skipped, false);

    const c0 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    assert.equal(c0.offsetBytes, KIB_256);

    const failingChunk1Stream = partialFailStream(
      payload.subarray(KIB_256, KIB_256 + 64 * 1024),
      Object.assign(new Error('Simulated mid-chunk ECONNRESET'), { code: 'ECONNRESET' })
    );
    await assert.rejects(
      uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${2 * KIB_256 - 1}/${payload.byteLength}`,
        bodyStream: failingChunk1Stream,
      })
    );

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
      abortSocket: 'beforeHeaders',
    });
    await assert.rejects(
      uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${2 * KIB_256 - 1}/${payload.byteLength}`,
        bodyStream: bufferToStream(payload.subarray(KIB_256, 2 * KIB_256)),
      })
    );

    const c1 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes ${KIB_256}-${2 * KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(KIB_256, 2 * KIB_256)),
    });
    assert.equal(c1.offsetBytes, 2 * KIB_256);

    const c2 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes ${2 * KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(2 * KIB_256)),
    });
    assert.equal(c2.completed, true);
    assert.equal(c2.file?.hash, expectedMd5);
    assert.equal(fakeDrive.getFile(c2.file!.driveFileId)?.content.equals(payload), true);
  });

  it('Finding #14: aborting a large head waiter in chunk memory budget immediately unblocks smaller queued waiters', async () => {
    const acc = registerAccount('acc-f14', 'f14@example.com');

    const chunk1Bytes = 20 * MIB;
    const chunk2Bytes = 16 * MIB;
    const chunk3Bytes = KIB_256;

    const job1 = await initChunkedResumableUpload({
      virtualPath: '/f14/job1.bin',
      sizeBytes: chunk1Bytes,
      chunkSizeBytes: chunk1Bytes,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    const job2 = await initChunkedResumableUpload({
      virtualPath: '/f14/job2.bin',
      sizeBytes: chunk2Bytes,
      chunkSizeBytes: chunk2Bytes,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    const job3 = await initChunkedResumableUpload({
      virtualPath: '/f14/job3.bin',
      sizeBytes: chunk3Bytes,
      chunkSizeBytes: chunk3Bytes,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(job1.skipped, false);
    assert.equal(job2.skipped, false);
    assert.equal(job3.skipped, false);

    const uploadId1 = getJobSessionUploadId(job1.jobId);
    const barrier1 = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId1 },
      once: true,
    });

    const p1 = uploadResumableChunk({
      jobId: job1.jobId,
      contentRangeHeader: `bytes 0-${chunk1Bytes - 1}/${chunk1Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk1Bytes, 1), MIB),
    });
    await fakeDrive.waitForBarrierHit(barrier1);
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, chunk1Bytes);

    const ac2 = new AbortController();
    const p2 = uploadResumableChunk({
      jobId: job2.jobId,
      contentRangeHeader: `bytes 0-${chunk2Bytes - 1}/${chunk2Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk2Bytes, 2), MIB),
      signal: ac2.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 1);

    const p3 = uploadResumableChunk({
      jobId: job3.jobId,
      contentRangeHeader: `bytes 0-${chunk3Bytes - 1}/${chunk3Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk3Bytes, 3)),
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 2);

    ac2.abort(new Error('head waiter cancelled'));
    await assert.rejects(p2, /head waiter cancelled/);

    const res3 = await Promise.race([
      p3,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Deadlock: smaller queued waiter did not unblock after head abort')), 2000)
      ),
    ]);
    assert.equal(res3.completed, true);
    assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 0);

    fakeDrive.releaseBarrier(barrier1);
    const res1 = await p1;
    assert.equal(res1.completed, true);
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
  });

  it('pauses at the confirmed offset, frees the path and account, and resumes the same session', async () => {
    const data = makePatternBuffer(6 * MIB);
    const acc = registerAccount('pause', 'pause@example.com', {
      quotaUsedBytes: QUOTA_15GB - RESERVE_512MB - data.length,
    });
    const options = { virtualPath: '/pause.bin', sizeBytes: data.length, targetAccountId: acc.accountId };
    const init = await initChunkedResumableUpload(options);
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const uploadId = getJobSessionUploadId(jobId);
    const first = await uploadResumableChunk({
      jobId, contentRangeHeader: `bytes 0-${KIB_256 - 1}/${data.length}`,
      bodyStream: bufferToStream(data.subarray(0, KIB_256)),
    });
    const paused = await pauseUploadJob(jobId);
    assert.equal(first.offsetBytes, KIB_256);
    assert.deepEqual(paused, {
      jobId, status: 'paused', pauseReason: 'USER_PAUSED', offsetBytes: KIB_256, totalBytes: data.length,
    });
    assert.deepEqual(await pauseUploadJob(jobId), paused);
    assert.equal(sumUploadTransferLogs(acc.accountId), KIB_256);
    assert.equal(getJobSessionUploadId(jobId), uploadId);
    assert.deepEqual(fakeDrive.getRequests({ method: 'DELETE' }), []);
    const progress = env.sqlite.prepare(
      `SELECT j.status, j.pause_reason, j.transferred_bytes, i.status AS itemStatus, i.transferred_bytes AS itemBytes
       FROM transfer_jobs j JOIN transfer_job_items i ON i.job_id = j.id WHERE j.id = ?`
    );
    assert.deepEqual(progress.get(jobId), {
      status: 'paused', pause_reason: 'USER_PAUSED', transferred_bytes: KIB_256, itemStatus: 'paused', itemBytes: KIB_256,
    });
    assert.deepEqual(getResumableUploadDebugSnapshot(), {
      activeUploadReservations: {}, activeHashJobIds: [], inFlightUploadPaths: [],
      inFlightChunkBytesTotal: 0, chunkBudgetWaiterCount: 0,
    });

    const other = await initChunkedResumableUpload(options);
    assert.equal(other.skipped, false);
    await assert.rejects(probeOrResumeUploadJob(jobId), UploadConflictError);
    await cancelUploadJob(other.jobId);
    const localMd5 = md5Hex(data);
    const probe = await probeOrResumeUploadJob(jobId, { localMd5 });
    assert.equal(probe.offsetBytes, KIB_256);
    assert.equal(probe.sessionRestarted, false);
    assert.equal(getJobSessionUploadId(jobId), uploadId);
    assert.deepEqual(progress.get(jobId), {
      status: 'running', pause_reason: null, transferred_bytes: KIB_256, itemStatus: 'running', itemBytes: KIB_256,
    });
    const active = getResumableUploadDebugSnapshot();
    assert.equal(active.activeUploadReservations[jobId], '1:/pause.bin');
    assert.deepEqual(active.inFlightUploadPaths, ['1:/pause.bin']);
    assert.deepEqual(active.activeHashJobIds, []);
    const result = await uploadResumableChunk({
      jobId, contentRangeHeader: `bytes ${probe.offsetBytes}-${data.length - 1}/${data.length}`,
      localMd5Header: localMd5, bodyStream: bufferToStream(data.subarray(probe.offsetBytes)),
    });
    assert.ok(result.file);
    assert.equal(result.file.id, init.fileId);
    assert.equal(result.file.hash, localMd5);
    assert.equal(fakeDrive.getFile(result.file.driveFileId)?.content.equals(data), true);
    assert.equal(sumUploadTransferLogs(acc.accountId), data.length);
  });

  it('aborts an in-flight mid-file chunk PUT blocked at Drive on pause without waiting for the barrier', async () => {
    const acc = registerAccount('pause-mid-barrier', 'pause-mid-barrier@example.com');
    const data = makePatternBuffer(3 * KIB_256, 29);
    const localMd5 = md5Hex(data);
    const init = await initChunkedResumableUpload({
      virtualPath: '/pause-mid-barrier.bin',
      sizeBytes: data.length,
      chunkSizeBytes: KIB_256,
      targetAccountId: acc.accountId,
    });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const uploadId = getJobSessionUploadId(jobId);

    const first = await uploadResumableChunk({
      jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${data.length}`,
      bodyStream: bufferToStream(data.subarray(0, KIB_256)),
    });
    assert.equal(first.offsetBytes, KIB_256);

    const barrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId },
      once: true,
    });
    const stalledChunkPromise = uploadResumableChunk({
      jobId,
      contentRangeHeader: `bytes ${KIB_256}-${2 * KIB_256 - 1}/${data.length}`,
      bodyStream: bufferToStream(data.subarray(KIB_256, 2 * KIB_256)),
    });

    try {
      await fakeDrive.waitForBarrierHit(barrier);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, KIB_256);

      const [, paused] = await Promise.all([
        assert.rejects(stalledChunkPromise, { name: 'AbortError' }),
        pauseUploadJob(jobId),
      ]);
      assert.deepEqual(paused, {
        jobId,
        status: 'paused',
        pauseReason: 'USER_PAUSED',
        offsetBytes: KIB_256,
        totalBytes: data.length,
      });
      assert.equal(fakeDrive.getState().barriers.find((b) => b.id === barrier)?.released, false);
      assert.deepEqual(getResumableUploadDebugSnapshot(), {
        activeUploadReservations: {},
        activeHashJobIds: [],
        inFlightUploadPaths: [],
        inFlightChunkBytesTotal: 0,
        chunkBudgetWaiterCount: 0,
      });
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }

    const probe = await probeOrResumeUploadJob(jobId, { localMd5 });
    assert.ok(probe.offsetBytes >= KIB_256 && probe.offsetBytes < data.length);
    const completed = await uploadResumableChunk({
      jobId,
      contentRangeHeader: `bytes ${probe.offsetBytes}-${data.length - 1}/${data.length}`,
      localMd5Header: localMd5,
      bodyStream: bufferToStream(data.subarray(probe.offsetBytes)),
    });
    assert.equal(completed.completed, true);
    assert.equal(completed.file?.hash, localMd5);
    assert.equal(fakeDrive.getFile(completed.file!.driveFileId)?.content.equals(data), true);
    assert.equal(sumUploadTransferLogs(acc.accountId), data.length);
  });

  for (const action of ['pause', 'cancel'] as const) {
    it(`returns an upload interruption for an active HTTP chunk on ${action}`, async (t) => {
      const acc = registerAccount(`http-${action}`, `${action}@example.com`);
      const data = makePatternBuffer(2 * KIB_256, 37);
      const init = await initChunkedResumableUpload({
        virtualPath: `/http-${action}.bin`, sizeBytes: data.length, targetAccountId: acc.accountId,
      });
      assert.equal(init.skipped, false);
      const uploadId = getJobSessionUploadId(init.jobId);
      const barrier = fakeDrive.addBarrier({ method: 'PUT', queryMatch: { upload_id: uploadId }, once: true });
      const server = await env.startServer();
      const errors: unknown[][] = [];
      t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
      const chunk = fetch(`${server.url}/api/transfers/${init.jobId}/chunk`, {
        method: 'PUT', body: data.subarray(0, KIB_256),
        headers: { 'Content-Range': `bytes 0-${KIB_256 - 1}/${data.length}` },
      });
      try {
        await fakeDrive.waitForBarrierHit(barrier);
        const control = await fetch(`${server.url}/api/jobs/${init.jobId}/${action}`, { method: 'POST' });
        assert.equal(control.status, 200);
        assert.equal((await control.json() as { status: string }).status, action === 'pause' ? 'paused' : 'cancelled');
        const interrupted = await chunk;
        assert.equal(interrupted.status, 499);
        assert.equal((await interrupted.json() as { code: string }).code, 'UPLOAD_ABORTED');
        assert.equal(fakeDrive.getState().barriers.find((entry) => entry.id === barrier)?.released, false);
        assert.deepEqual(getResumableUploadDebugSnapshot(), {
          activeUploadReservations: {}, activeHashJobIds: [], inFlightUploadPaths: [],
          inFlightChunkBytesTotal: 0, chunkBudgetWaiterCount: 0,
        });
        assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
        assert.deepEqual(errors, []);
        fakeDrive.releaseBarrier(barrier);
        if (action === 'pause') {
          const probe = await probeOrResumeUploadJob(init.jobId, { localMd5: md5Hex(data) });
          assert.ok(probe.offsetBytes >= 0 && probe.offsetBytes < data.length);
          const completed = await uploadResumableChunk({
            jobId: init.jobId, contentRangeHeader: `bytes ${probe.offsetBytes}-${data.length - 1}/${data.length}`,
            localMd5Header: md5Hex(data), bodyStream: bufferToStream(data.subarray(probe.offsetBytes)),
          });
          assert.ok(completed.file);
          assert.equal(completed.file.hash, md5Hex(data));
          assert.equal(fakeDrive.getFile(completed.file.driveFileId)?.content.equals(data), true);
          assert.equal(sumUploadTransferLogs(acc.accountId), data.length);
        } else {
          await assert.rejects(probeOrResumeUploadJob(init.jobId), UploadJobStateError);
          assert.equal(fakeDrive.getState().uploadSessions.find((entry) => entry.uploadId === uploadId)?.status, 'cancelled');
          assert.deepEqual(getRemoteNonFolderFiles(), []);
        }
      } finally {
        fakeDrive.releaseBarrier(barrier);
        try {
          await chunk;
          await cancelUploadJob(init.jobId);
        } finally {
          await server.close();
        }
      }
    });
  }

  it('handles a real HTTP client disconnect without reporting a server failure', async (t) => {
    registerAccount('http-disconnect', 'disconnect@example.com');
    const init = await initChunkedResumableUpload({ virtualPath: '/disconnect.bin', sizeBytes: 2 * KIB_256 });
    assert.equal(init.skipped, false);
    const barrier = fakeDrive.addBarrier({ method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(init.jobId) } });
    const server = await env.startServer();
    const errors: unknown[][] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
    const abort = new AbortController();
    const requestInit: RequestInit & { duplex: 'half' } = {
      method: 'PUT', duplex: 'half', signal: abort.signal,
      body: new ReadableStream({ start(controller) { controller.enqueue(Buffer.alloc(64 * 1024)); } }),
      headers: { 'Content-Range': `bytes 0-${KIB_256 - 1}/${2 * KIB_256}` },
    };
    const request = fetch(`${server.url}/api/transfers/${init.jobId}/chunk`, requestInit);
    const disconnected = assert.rejects(request, { name: 'AbortError' });
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      abort.abort();
      await disconnected;
      for (let attempt = 0; attempt < 100 && getResumableUploadDebugSnapshot().inFlightChunkBytesTotal !== 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
      assert.equal(fakeDrive.getState().barriers.find((entry) => entry.id === barrier)?.released, false);
      assert.deepEqual(errors, []);
      assert.deepEqual(env.sqlite.prepare('SELECT status, transferred_bytes FROM transfer_jobs WHERE id = ?').get(init.jobId), {
        status: 'running', transferred_bytes: 0,
      });
      await cancelUploadJob(init.jobId);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
    } finally {
      abort.abort();
      fakeDrive.releaseBarrier(barrier);
      try {
        await disconnected;
        await cancelUploadJob(init.jobId);
      } finally {
        await server.close();
      }
    }
  });

  it('keeps Drive failures and unrelated stream AbortErrors visible as server failures', async (t) => {
    registerAccount('visible-errors', 'errors@example.com');
    const app = env.createApp({ enableHttpLogger: false });
    const errors: unknown[][] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
    for (const failure of ['drive', 'body'] as const) {
      const init = await initChunkedResumableUpload({ virtualPath: `/${failure}-failure.bin`, sizeBytes: 2 * KIB_256 });
      assert.equal(init.skipped, false);
      if (failure === 'drive') {
        fakeDrive.addFault({
          method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(init.jobId) },
          status: 500, message: 'Drive storage failure', once: true,
        });
      }
      const requestInit: RequestInit & { duplex: 'half' } = {
        method: 'PUT', duplex: 'half',
        headers: { 'Content-Range': `bytes 0-${KIB_256 - 1}/${2 * KIB_256}` },
        body: failure === 'drive'
          ? Buffer.alloc(KIB_256)
          : partialFailStream(Buffer.alloc(64 * 1024), new DOMException('Unrelated stream failure', 'AbortError')),
      };
      try {
        const response = await app.request(new Request(`http://localhost/api/transfers/${init.jobId}/chunk`, requestInit));
        assert.equal(response.status, 500);
        assert.equal((await response.json() as { code?: string }).code, undefined);
        assert.equal(errors.length, failure === 'drive' ? 1 : 2);
        assert.equal(errors.at(-1)?.[0], '[server] Unhandled route error:');
        assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
      } finally {
        await cancelUploadJob(init.jobId);
      }
    }
  });

  it('aborts initChunkedResumableUpload during session open or folder prep without leaking reservations, path claims, or transfer_jobs rows', async () => {
    const acc = registerAccount('init-abort', 'init-abort@example.com');
    const sizeBytes = 2 * KIB_256;
    const countJobs = () =>
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM transfer_jobs').get() as { cnt: number }).cnt;
    const countItems = () =>
      (env.sqlite.prepare('SELECT COUNT(*) as cnt FROM transfer_job_items').get() as { cnt: number }).cnt;
    const countItemsForPath = (virtualPath: string) =>
      (
        env.sqlite
          .prepare('SELECT COUNT(*) as cnt FROM transfer_job_items WHERE virtual_path = ?')
          .get(virtualPath) as { cnt: number }
      ).cnt;

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      initChunkedResumableUpload({
        virtualPath: '/pre-aborted/init.bin',
        sizeBytes,
        chunkSizeBytes: KIB_256,
        targetAccountId: acc.accountId,
        signal: preAborted.signal,
      }),
      { name: 'AbortError' }
    );
    assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, []);
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
    assert.equal(countJobs(), 0);

    const sessionBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { uploadType: 'resumable' },
      once: true,
    });
    const sessionAbort = new AbortController();
    const blockedSessionInit = initChunkedResumableUpload({
      virtualPath: '/session-abort/init.bin',
      sizeBytes,
      chunkSizeBytes: KIB_256,
      targetAccountId: acc.accountId,
      signal: sessionAbort.signal,
    });

    let retriedDirectJobId: string | undefined;
    try {
      await fakeDrive.waitForBarrierHit(sessionBarrier);
      assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, ['1:/session-abort/init.bin']);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {
        [acc.accountId]: sizeBytes,
      });

      sessionAbort.abort();
      await assert.rejects(blockedSessionInit, { name: 'AbortError' });
      assert.equal(fakeDrive.getState().barriers.find((b) => b.id === sessionBarrier)?.released, false);
      assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, []);
      assert.deepEqual(getResumableUploadDebugSnapshot().activeUploadReservations, {});
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      assert.equal(countJobs(), 0);
      assert.equal(countItems(), 0);

      const retryPromise = initChunkedResumableUpload({
        virtualPath: '/session-abort/init.bin',
        sizeBytes,
        chunkSizeBytes: KIB_256,
        targetAccountId: acc.accountId,
      });
      assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, ['1:/session-abort/init.bin']);
      fakeDrive.releaseBarrier(sessionBarrier);
      const retried = await retryPromise;
      assert.equal(retried.skipped, false);
      retriedDirectJobId = retried.jobId;
    } finally {
      sessionAbort.abort();
      fakeDrive.releaseBarrier(sessionBarrier);
      if (retriedDirectJobId) {
        await cancelUploadJob(retriedDirectJobId);
      }
    }

    const jobsBeforeRouteAbort = countJobs();
    const app = env.createApp({ enableHttpLogger: false });
    const folderBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/drive/v3/files',
      once: true,
    });
    const routeAbort = new AbortController();
    const requestBody = JSON.stringify({
      virtualPath: '/route-folder-abort/init.bin',
      sizeBytes,
      chunkSizeBytes: KIB_256,
      targetAccountId: acc.accountId,
    });
    const blockedRouteInit = app.request('/api/transfers/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: requestBody,
      signal: routeAbort.signal,
    });

    let retriedRouteJobId: string | undefined;
    try {
      await fakeDrive.waitForBarrierHit(folderBarrier);
      assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, ['1:/route-folder-abort/init.bin']);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {
        [acc.accountId]: sizeBytes,
      });

      routeAbort.abort('Client connection prematurely closed.');
      const abortedRouteInit = await blockedRouteInit;
      assert.equal(abortedRouteInit.status, 499);
      assert.deepEqual(await abortedRouteInit.json(), {
        error: 'Upload request aborted', code: 'UPLOAD_ABORTED',
      });
      assert.equal(fakeDrive.getState().barriers.find((b) => b.id === folderBarrier)?.released, false);
      assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, []);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      assert.equal(countJobs(), jobsBeforeRouteAbort);
      assert.equal(countItemsForPath('/route-folder-abort/init.bin'), 0);

      const retryPromise = app.request('/api/transfers/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });
      fakeDrive.releaseBarrier(folderBarrier);
      const retryRes = await retryPromise;
      assert.equal(retryRes.status, 201);
      const retryData = (await retryRes.json()) as { skipped: false; jobId: string };
      assert.equal(retryData.skipped, false);
      retriedRouteJobId = retryData.jobId;
    } finally {
      routeAbort.abort();
      fakeDrive.releaseBarrier(folderBarrier);
      if (retriedRouteJobId) {
        await cancelUploadJob(retriedRouteJobId);
      }
    }
  });

  it('keeps the last confirmed offset when a queued pause follows an aborted PUT', async () => {
    const acc = registerAccount('partial', 'partial@example.com');
    const data = makePatternBuffer(2 * KIB_256);
    const init = await initChunkedResumableUpload({ virtualPath: '/partial.bin', sizeBytes: data.length });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const barrier = fakeDrive.addBarrier({ method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(jobId) } });
    const abort = new AbortController();
    const partial = data.subarray(0, 64 * 1024);
    const chunk = uploadResumableChunk({
      jobId, contentRangeHeader: `bytes 0-${KIB_256 - 1}/${data.length}`,
      bodyStream: new ReadableStream({ start(controller) { controller.enqueue(partial); } }),
      signal: abort.signal,
    });
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      const pause = pauseUploadJob(jobId);
      abort.abort();
      const [, paused] = await Promise.all([assert.rejects(chunk, { name: 'AbortError' }), pause]);
      assert.equal(paused.offsetBytes, 0);
    } finally {
      abort.abort();
      fakeDrive.releaseBarrier(barrier);
    }
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
    assert.equal(sumUploadTransferLogs(acc.accountId), partial.length);
    assert.equal((await uploadDirectly(jobId, acc.accessToken, data.subarray(0, KIB_256), data.length)).status, 308);
    const probe = await probeOrResumeUploadJob(jobId, { localMd5: md5Hex(data) });
    assert.equal(probe.offsetBytes, KIB_256);
    assert.equal(sumUploadTransferLogs(acc.accountId), KIB_256);
    await cancelUploadJob(jobId);
  });

  it('Finding #15a: serializes probeOrResumeUploadJob and cancelUploadJob with active chunk PUTs', async () => {
    const acc = registerAccount('acc-f15a', 'f15a@example.com');
    const payload = makePatternBuffer(2 * KIB_256, 41);

    const init1 = await initChunkedResumableUpload({
      virtualPath: '/f15a/cancel-after-chunk0.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init1.skipped, false);

    const uploadId1 = getJobSessionUploadId(init1.jobId);
    const barrierChunk0 = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId1 },
      once: true,
    });

    const chunk0Promise = uploadResumableChunk({
      jobId: init1.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    await fakeDrive.waitForBarrierHit(barrierChunk0);

    const probePromise = probeOrResumeUploadJob(init1.jobId);
    await new Promise((r) => setTimeout(r, 25));

    const reqsWhileBlocked = fakeDrive
      .getRequests({ pathPrefix: '/upload/drive/v3/files' })
      .filter((r) => r.query.upload_id === uploadId1);
    assert.equal(reqsWhileBlocked.length, 1, 'probe must wait behind in-flight chunk PUT');

    fakeDrive.releaseBarrier(barrierChunk0);
    const [chunk0Res, probeRes] = await Promise.all([chunk0Promise, probePromise]);
    assert.equal(chunk0Res.offsetBytes, KIB_256);
    assert.equal(probeRes.offsetBytes, KIB_256);

    const barrierChunk1 = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId1 },
      once: true,
    });
    const chunk1Promise = uploadResumableChunk({
      jobId: init1.jobId,
      contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(KIB_256)),
    });
    try {
      await fakeDrive.waitForBarrierHit(barrierChunk1);
      const [, cancelRes] = await Promise.all([
        assert.rejects(chunk1Promise, { name: 'AbortError' }),
        cancelUploadJob(init1.jobId),
      ]);
      assert.equal(cancelRes.status, 'cancelled');
      assert.equal(fakeDrive.getState().barriers.find((b) => b.id === barrierChunk1)?.released, false);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
    } finally {
      fakeDrive.releaseBarrier(barrierChunk1);
    }

    await assert.rejects(
      uploadResumableChunk({
        jobId: init1.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
        bodyStream: bufferToStream(payload.subarray(KIB_256)),
      }),
      (err: unknown) => err instanceof UploadJobStateError
    );

    const init2 = await initChunkedResumableUpload({
      virtualPath: '/f15a/final-chunk-race.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init2.skipped, false);
    const uploadId2 = getJobSessionUploadId(init2.jobId);
    const barrierInFlightFinal = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId2 },
      once: true,
    });

    const inFlightFinalPromise = uploadResumableChunk({
      jobId: init2.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${KIB_256}`,
      bodyStream: new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 64 * 1024));
        },
      }),
    });
    try {
      await fakeDrive.waitForBarrierHit(barrierInFlightFinal);
      const [, pausedBeforeCommit] = await Promise.all([
        assert.rejects(inFlightFinalPromise, { name: 'AbortError' }),
        pauseUploadJob(init2.jobId),
      ]);
      assert.deepEqual(pausedBeforeCommit, {
        jobId: init2.jobId,
        status: 'paused',
        offsetBytes: 0,
        totalBytes: KIB_256,
        pauseReason: 'USER_PAUSED',
      });
    } finally {
      fakeDrive.releaseBarrier(barrierInFlightFinal);
    }

    assert.equal(
      (await uploadDirectly(init2.jobId, acc.accessToken, payload.subarray(0, KIB_256), KIB_256)).status,
      200
    );
    const barrierFinalCommit = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId2 },
      once: true,
    });
    const finalCommitPromise = probeOrResumeUploadJob(init2.jobId, {
      localMd5: md5Hex(payload.subarray(0, KIB_256)),
    });
    await fakeDrive.waitForBarrierHit(barrierFinalCommit);

    const racingPausePromise = pauseUploadJob(init2.jobId);
    const racingCancelPromise = cancelUploadJob(init2.jobId);
    await new Promise((r) => setTimeout(r, 25));
    fakeDrive.releaseBarrier(barrierFinalCommit);

    const [finalRes, latePause, lateCancel] = await Promise.all([
      finalCommitPromise,
      racingPausePromise,
      racingCancelPromise,
    ]);
    assert.deepEqual(latePause, {
      jobId: init2.jobId, status: 'completed', offsetBytes: KIB_256, totalBytes: KIB_256, pauseReason: null,
    });
    assert.ok(finalRes.file);
    assert.ok(fakeDrive.getFile(finalRes.file.driveFileId));
    assert.equal(fakeDrive.getRequests({ method: 'DELETE' }).some((req) => req.query.upload_id === uploadId2), false);
    assert.equal(lateCancel.status, 'completed');
    assert.equal(finalRes.status, 'completed');

    const job2Row = env.sqlite
      .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
      .get(init2.jobId) as { status: string };
    assert.equal(job2Row.status, 'completed', 'serialized cancel after final chunk commit must preserve completed status');
  });

  it('Finding #15b: handles 404/410 session expiry restart from byte 0 and verifies size + MD5 on HTTP 200 probe', async () => {
    const acc = registerAccount('acc-f15b', 'f15b@example.com');
    const payload = makePatternBuffer(2 * KIB_256, 53);
    const expectedMd5 = md5Hex(payload);

    const initExpire = await initChunkedResumableUpload({
      virtualPath: '/f15b/expired.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initExpire.skipped, false);
    await uploadResumableChunk({
      jobId: initExpire.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });

    fakeDrive.expireUploadSession(getJobSessionUploadId(initExpire.jobId), 410);

    await assert.rejects(
      uploadResumableChunk({
        jobId: initExpire.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
        bodyStream: bufferToStream(payload.subarray(KIB_256)),
      }),
      (err: unknown) => err instanceof UploadSessionExpiredError && err.code === 'UPLOAD_SESSION_EXPIRED'
    );

    await assert.rejects(uploadResumableChunk({
      jobId: initExpire.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    }), UploadJobStateError);
    assert.equal((await pauseUploadJob(initExpire.jobId)).pauseReason, 'SESSION_EXPIRED');
    const restarted = await probeOrResumeUploadJob(initExpire.jobId);
    assert.equal(restarted.sessionRestarted, true);
    assert.equal(restarted.offsetBytes, 0);

    await uploadResumableChunk({
      jobId: initExpire.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    const completedAfterRestart = await uploadResumableChunk({
      jobId: initExpire.jobId,
      contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(KIB_256)),
    });
    assert.equal(completedAfterRestart.completed, true);
    assert.equal(completedAfterRestart.file?.hash, expectedMd5);

    const initSizeBad = await initChunkedResumableUpload({
      virtualPath: '/f15b/probe-size-bad.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initSizeBad.skipped, false);
    const uploadIdSizeBad = getJobSessionUploadId(initSizeBad.jobId);

    const directRes = await fetch(
      `${fakeDrive.url}/upload/drive/v3/files?uploadType=resumable&upload_id=${encodeURIComponent(uploadIdSizeBad)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${acc.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-${KIB_256 - 1}/${KIB_256}`,
        },
        body: payload.subarray(0, KIB_256),
      }
    );
    assert.equal(directRes.status, 200);
    const createdRemote = (await directRes.json()) as { id: string };

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadIdSizeBad },
      once: true,
      corruptSize: KIB_256 - 7,
    });
    await assert.rejects(
      probeOrResumeUploadJob(initSizeBad.jobId),
      (err: unknown) => err instanceof UploadIntegrityError
    );
    assert.equal(fakeDrive.getFile(createdRemote.id), undefined, '200 OK probe size mismatch must delete remote file');
    const sizeBadJob = env.sqlite
      .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
      .get(initSizeBad.jobId) as { status: string };
    assert.equal(sizeBadJob.status, 'failed');

    const initMd5Bad = await initChunkedResumableUpload({
      virtualPath: '/f15b/probe-md5-bad.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
      expectedMd5: md5Hex(payload.subarray(0, KIB_256)),
    });
    assert.equal(initMd5Bad.skipped, false);
    const uploadIdMd5Bad = getJobSessionUploadId(initMd5Bad.jobId);

    const directRes2 = await fetch(
      `${fakeDrive.url}/upload/drive/v3/files?uploadType=resumable&upload_id=${encodeURIComponent(uploadIdMd5Bad)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${acc.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-${KIB_256 - 1}/${KIB_256}`,
        },
        body: payload.subarray(0, KIB_256),
      }
    );
    assert.equal(directRes2.status, 200);
    const createdRemote2 = (await directRes2.json()) as { id: string };

    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadIdMd5Bad },
      once: true,
      corruptMd5: 'ffffffffffffffffffffffffffffffff',
    });
    await assert.rejects(
      probeOrResumeUploadJob(initMd5Bad.jobId),
      (err: unknown) => err instanceof UploadIntegrityError
    );
    assert.equal(fakeDrive.getFile(createdRemote2.id), undefined, '200 OK probe MD5 mismatch must delete remote file');
  });

  async function uploadDirectly(jobId: string, accessToken: string, payload: Buffer, total = payload.length) {
    const uploadId = getJobSessionUploadId(jobId);
    return fetch(`${fakeDrive.url}/upload/drive/v3/files?uploadType=resumable&upload_id=${encodeURIComponent(uploadId)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(total > 0 ? { 'Content-Range': `bytes 0-${payload.length - 1}/${total}` } : {}),
      },
      body: new Uint8Array(payload),
    });
  }

  it('checks the whole-file MD5 on the final PUT and on a completed Drive probe after pausing', async () => {
    const acc = registerAccount('md5', 'md5@example.com');
    const app = env.createApp({ enableHttpLogger: false });
    const data = makePatternBuffer(2 * KIB_256);
    const digest = md5Hex(data);
    for (const finish of ['probe', 'chunk']) {
      for (const localMd5 of [digest, '0'.repeat(32)]) {
        const init = await initChunkedResumableUpload({
          virtualPath: `/${finish}-${localMd5}.bin`, sizeBytes: data.length, mtimeMs: 42,
        });
        assert.equal(init.skipped, false);
        const { jobId } = init;
        const base = `/api/transfers/${jobId}`;
        const direct = await uploadDirectly(
          jobId, acc.accessToken, finish === 'probe' ? data : data.subarray(0, KIB_256), data.length
        );
        assert.equal(direct.status, finish === 'probe' ? 200 : 308);
        await pauseUploadJob(jobId);
        const query = `sizeBytes=${data.length}&mtimeMs=42&localMd5=${localMd5}`;
        let result = await app.request(`${base}/probe?${query}`);
        if (finish === 'chunk') {
          assert.equal(result.status, 200);
          const probe = await result.json() as { offsetBytes: number };
          assert.equal(probe.offsetBytes, KIB_256);
          result = await app.request(`${base}/chunk`, {
            method: 'PUT', body: data.subarray(probe.offsetBytes),
            headers: {
              'Content-Range': `bytes ${probe.offsetBytes}-${data.length - 1}/${data.length}`,
              'X-Tsubasa-Local-Md5': localMd5,
            },
          });
        }
        const job = env.sqlite.prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?').get(jobId);
        if (localMd5 === digest) {
          assert.equal(result.status, 200);
          assert.deepEqual(job, { status: 'completed', pause_reason: null });
          const completed = await result.json() as { file: { hash: string; driveFileId: string } };
          assert.equal(completed.file.hash, digest);
          assert.equal(fakeDrive.getFile(completed.file.driveFileId)?.content.equals(data), true);
        } else {
          assert.equal(result.status, 502);
          assert.equal((await result.json() as { code: string }).code, 'CHECKSUM_MISMATCH');
          assert.deepEqual(job, { status: 'failed', pause_reason: null });
          assert.equal(getRemoteNonFolderFiles().some((file) => file.name === init.virtualPath.slice(1)), false);
          const pause = await app.request(`/api/jobs/${jobId}/pause`, { method: 'POST' });
          assert.equal(pause.status, 409);
          assert.deepEqual(await pause.json(), {
            error: `Upload job '${jobId}' is failed and cannot be paused`, code: 'JOB_NOT_ACTIVE',
          });
        }
      }
    }
  });

  it('refuses to commit a resumed final chunk with only the Drive checksum', async () => {
    registerAccount('missing-hash', 'missing-hash@example.com');
    const data = makePatternBuffer(2 * KIB_256);
    const init = await initChunkedResumableUpload({ virtualPath: '/missing-hash.bin', sizeBytes: data.length });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    try {
      await uploadResumableChunk({
        jobId, contentRangeHeader: `bytes 0-${KIB_256 - 1}/${data.length}`,
        bodyStream: bufferToStream(data.subarray(0, KIB_256)),
      });
      await pauseUploadJob(jobId);
      assert.equal((await probeOrResumeUploadJob(jobId)).needsLocalMd5, true);
      await assert.rejects(uploadResumableChunk({
        jobId, contentRangeHeader: `bytes ${KIB_256}-${data.length - 1}/${data.length}`,
        bodyStream: bufferToStream(data.subarray(KIB_256)),
      }), UploadIntegrityError);
      assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE id = ?').get(init.fileId), undefined);
      assert.deepEqual(getRemoteNonFolderFiles(), []);
    } finally {
      await cancelUploadJob(jobId);
    }
  });

  for (const sizeBytes of [0, KIB_256]) {
    it(`requires an independent checksum when Drive omits MD5 for a ${sizeBytes}-byte completed upload`, async () => {
      const acc = registerAccount('no-drive-md5', 'no-drive-md5@example.com');
      const data = makePatternBuffer(sizeBytes);
      const init = await initChunkedResumableUpload({ virtualPath: '/no-drive-md5.bin', sizeBytes });
      assert.equal(init.skipped, false);
      const { jobId } = init;
      try {
        const direct = await uploadDirectly(jobId, acc.accessToken, data);
        assert.equal(direct.status, 200);
        const { id, size, sha256Checksum } = await direct.json() as { id: string; size: string; sha256Checksum: string };
        await pauseUploadJob(jobId);
        fakeDrive.addFault({
          method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(jobId) },
          status: 200, body: { id, size, sha256Checksum }, remaining: 2,
        });
        const probe = await probeOrResumeUploadJob(jobId);
        const localMd5 = md5Hex(data);
        if (sizeBytes === 0) {
          assert.equal(probe.status, 'completed');
          assert.equal(probe.file?.hash, localMd5);
        } else {
          assert.equal(probe.status, 'running');
          assert.equal(probe.completed, false);
          assert.equal(probe.offsetBytes, sizeBytes);
          assert.equal(probe.needsLocalMd5, true);
          assert.equal(env.sqlite.prepare('SELECT 1 FROM files WHERE drive_file_id = ?').get(id), undefined);
          const verified = await probeOrResumeUploadJob(jobId, { localMd5 });
          assert.equal(verified.status, 'completed');
          assert.equal(verified.file?.hash, localMd5);
        }
        assert.equal(sumUploadTransferLogs(acc.accountId), sizeBytes);
      } finally {
        await cancelUploadJob(jobId);
      }
    });
  }

  for (const match of [true, false]) {
    it(`requires an independent MD5 after losing the final response and pausing, then ${match ? 'commits' : 'rejects'} the file`, async () => {
      const acc = registerAccount('lost-final', 'lost-final@example.com');
      const data = makePatternBuffer(KIB_256);
      const init = await initChunkedResumableUpload({ virtualPath: '/lost-final.bin', sizeBytes: data.length });
      assert.equal(init.skipped, false);
      const { jobId } = init;
      try {
        const direct = await uploadDirectly(jobId, acc.accessToken, data);
        assert.equal(direct.status, 200);
        const { id } = await direct.json() as { id: string };
        await pauseUploadJob(jobId, 'INSTANCE_PREEMPTED');
        assert.deepEqual(getResumableUploadDebugSnapshot().activeHashJobIds, []);
        const pending = await probeOrResumeUploadJob(jobId);
        assert.equal(pending.status, 'running');
        assert.equal(pending.completed, false);
        assert.equal(pending.offsetBytes, data.length);
        assert.equal(pending.needsLocalMd5, true);
        const job = env.sqlite.prepare('SELECT status, transferred_bytes, pause_reason, last_error FROM transfer_jobs WHERE id = ?');
        assert.deepEqual(job.get(jobId), {
          status: 'running', transferred_bytes: data.length, pause_reason: null, last_error: null,
        });
        const file = env.sqlite.prepare('SELECT hash FROM files WHERE drive_file_id = ?');
        assert.equal(file.get(id), undefined);
        assert.ok(fakeDrive.getFile(id));
        const localMd5 = match ? md5Hex(data) : '0'.repeat(32);
        const verified = probeOrResumeUploadJob(jobId, { localMd5 });
        if (match) {
          const result = await verified;
          assert.equal(result.status, 'completed');
          assert.equal(result.file?.driveFileId, id);
          assert.deepEqual(file.get(id), { hash: localMd5 });
        } else {
          await assert.rejects(verified, UploadIntegrityError);
          assert.equal(file.get(id), undefined);
          assert.equal(fakeDrive.getFile(id), undefined);
        }
        assert.equal(sumUploadTransferLogs(acc.accountId), data.length);
        assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
        assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      } finally {
        await cancelUploadJob(jobId);
      }
    });
  }

  it('adopts the synced identity and preserves edits, quota and transfer totals on probe retry', async () => {
    const acc = registerAccount('synced', 'synced@example.com');
    const data = makePatternBuffer(KIB_256);
    const init = await initChunkedResumableUpload({ virtualPath: '/original.bin', sizeBytes: data.length });
    assert.equal(init.skipped, false);
    const direct = await uploadDirectly(init.jobId, acc.accessToken, data);
    assert.equal(direct.status, 200);
    const { id } = await direct.json() as { id: string };
    env.sqlite.prepare(
      `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, is_trashed)
       VALUES ('synced-id', 1, '/edited.bin', 'edited.bin', ?, ?, ?, 1)`
    ).run(data.length, acc.accountId, id);
    env.sqlite.prepare('UPDATE accounts SET quota_used_bytes = ? WHERE id = ?').run(data.length, acc.accountId);
    for (let retry = 0; retry < 2; retry++) {
      const probe = await probeOrResumeUploadJob(init.jobId, { localMd5: md5Hex(data) });
      assert.equal(probe.status, 'completed');
      assert.equal(probe.virtualPath, '/edited.bin');
      assert.equal(probe.file?.id, 'synced-id');
      assert.equal(probe.file?.isTrashed, true);
    }
    assert.deepEqual(env.sqlite.prepare('SELECT quota_used_bytes FROM accounts WHERE id = ?').get(acc.accountId),
      { quota_used_bytes: data.length });
    assert.equal(sumUploadTransferLogs(acc.accountId), data.length);
    assert.ok(fakeDrive.getFile(id));
  });

  it('compares the initialized MD5 with the final PUT and completed probe and protects indexed objects', async () => {
    const acc = registerAccount('integrity', 'integrity@example.com');
    const data = makePatternBuffer(KIB_256);
    const init = await initChunkedResumableUpload({
      virtualPath: '/mismatch.bin', sizeBytes: data.length, expectedMd5: 'f'.repeat(32),
    });
    assert.equal(init.skipped, false);
    await assert.rejects(uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes 0-${data.length - 1}/${data.length}`,
      localMd5Header: md5Hex(data),
      bodyStream: bufferToStream(data),
    }), UploadIntegrityError);
    await assert.rejects(probeOrResumeUploadJob(init.jobId), UploadJobStateError);
    assert.equal(getRemoteNonFolderFiles().length, 0);
    const other = await initChunkedResumableUpload({
      virtualPath: '/indexed.bin', sizeBytes: data.length, expectedMd5: 'e'.repeat(32),
    });
    assert.equal(other.skipped, false);
    const direct = await uploadDirectly(other.jobId, acc.accessToken, data);
    assert.equal(direct.status, 200);
    const { id } = await direct.json() as { id: string };
    env.sqlite.prepare(
      `INSERT INTO files (id, virtual_path, name, size_bytes, account_id, drive_file_id)
       VALUES (?, '/indexed.bin', 'indexed.bin', ?, ?, ?)`
    ).run(other.fileId, data.length, acc.accountId, id);
    await assert.rejects(probeOrResumeUploadJob(other.jobId, { localMd5: md5Hex(data) }), UploadIntegrityError);
    assert.ok(fakeDrive.getFile(id));
    assert.equal(env.sqlite.prepare('SELECT 1 FROM drive_outbox WHERE drive_file_id = ?').get(id), undefined);
  });

  it('reallocates keep_both across late file, folder and in-flight conflicts and persists the actual path', async () => {
    const acc = registerAccount('keep', 'keep@example.com');
    const data = makePatternBuffer(KIB_256);
    const init = await initChunkedResumableUpload({
      virtualPath: '/keep.bin', sizeBytes: data.length, conflictMode: 'keep_both',
    });
    assert.equal(init.skipped, false);
    const inFlight = await initChunkedResumableUpload({ virtualPath: '/keep (2).bin', sizeBytes: data.length });
    assert.equal(inFlight.skipped, false);
    try {
      env.sqlite.prepare(
        `INSERT INTO files (id, virtual_path, name, account_id, drive_file_id)
         VALUES ('winner', '/keep.bin', 'keep.bin', ?, 'winner-remote')`
      ).run(acc.accountId);
      env.sqlite.prepare("INSERT INTO folders (id, virtual_path, name) VALUES ('folder', '/keep (1).bin', 'keep (1).bin')").run();
      await assert.rejects(initChunkedResumableUpload({
        virtualPath: '/keep (1).bin', sizeBytes: data.length, conflictMode: 'replace',
      }), UploadConflictError);
      const res = await uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes 0-${data.length - 1}/${data.length}`,
        bodyStream: bufferToStream(data),
      });
      assert.equal(res.file?.virtualPath, '/keep (3).bin');
      assert.deepEqual(env.sqlite.prepare("SELECT id FROM files WHERE virtual_path = '/keep.bin'").get(), { id: 'winner' });
      assert.deepEqual(env.sqlite.prepare(
        `SELECT i.virtual_path, i.file_name, json_extract(j.metadata_json, '$.virtualPath') AS metaPath
         FROM transfer_jobs j JOIN transfer_job_items i ON j.id = i.job_id WHERE j.id = ?`
      ).get(init.jobId), { virtual_path: '/keep (3).bin', file_name: 'keep (3).bin', metaPath: '/keep (3).bin' });
      assert.deepEqual(env.sqlite.prepare('SELECT op_type FROM drive_outbox').all(), [{ op_type: 'file_rename' }]);
    } finally {
      await cancelUploadJob(inFlight.jobId);
    }
  });

  it('keeps disk reserved and charges only unlogged transfer bytes through a restart and failed probe', async () => {
    const { getPooledStorageOverviewSync } = await import('../../src/server/storage/index.js');
    const acc = registerAccount('reserve', 'reserve@example.com');
    const data = makePatternBuffer(KIB_256);
    const total = 3 * KIB_256;
    const init = await initChunkedResumableUpload({ virtualPath: '/reserve.bin', sizeBytes: total });
    assert.equal(init.skipped, false);
    const chunk = () => uploadResumableChunk({
      jobId: init.jobId, contentRangeHeader: `bytes 0-${data.length - 1}/${total}`, bodyStream: bufferToStream(data),
    });
    resetResumableUploadStateForTests();
    await assert.rejects(chunk(), UploadJobStateError);
    const direct = await uploadDirectly(init.jobId, acc.accessToken, data, total);
    assert.equal(direct.status, 308);
    const update = env.sqlite.prepare('UPDATE accounts SET quota_used_bytes = ? WHERE id = ?');
    update.run(QUOTA_15GB - RESERVE_512MB - 2 * KIB_256, acc.accountId);
    await assert.rejects(probeOrResumeUploadJob(init.jobId), InsufficientStorageError);
    assert.equal(sumUploadTransferLogs(acc.accountId), KIB_256);
    assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
    update.run(0, acc.accountId);
    await probeOrResumeUploadJob(init.jobId);
    const assertDemand = () => {
      const [account] = getPooledStorageOverviewSync().accounts;
      assert.equal(account.headroomBytes, QUOTA_15GB - RESERVE_512MB - total);
      assert.equal(account.transferStats.remainingUploadBytes24h, DAILY_UPLOAD_CAP_750GB - total);
    };
    assertDemand();
    await uploadResumableChunk({
      jobId: init.jobId, contentRangeHeader: `bytes ${KIB_256}-${2 * KIB_256 - 1}/${total}`, bodyStream: bufferToStream(data),
    });
    assertDemand();
    await cancelUploadJob(init.jobId);
    assert.equal(getPooledStorageOverviewSync().accounts[0].headroomBytes, QUOTA_15GB - RESERVE_512MB);
  });

  it('Finding #15c: post-restart resume records exact transfer_logs bytes without double-counting', async () => {
    const acc = registerAccount('acc-f15c', 'f15c@example.com');
    const payload = makePatternBuffer(2 * KIB_256, 61);

    const init = await initChunkedResumableUpload({
      virtualPath: '/f15c/restart-accounting.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init.skipped, false);

    const c0 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    assert.equal(c0.offsetBytes, KIB_256);

    const failingStream = partialFailStream(
      payload.subarray(KIB_256, KIB_256 + 64 * 1024),
      new Error('network drop mid-chunk')
    );
    await assert.rejects(
      uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
        bodyStream: failingStream,
      })
    );
    assert.equal(sumUploadTransferLogs(acc.accountId), KIB_256 + 64 * 1024);

    resetResumableUploadStateForTests();

    const probe = await probeOrResumeUploadJob(init.jobId);
    assert.equal(probe.sessionRestarted, false);
    assert.equal(probe.offsetBytes, KIB_256);

    const c1 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
      localMd5Header: md5Hex(payload),
      bodyStream: bufferToStream(payload.subarray(KIB_256)),
    });
    assert.equal(c1.completed, true);

    assert.equal(
      sumUploadTransferLogs(acc.accountId),
      payload.byteLength,
      'post-restart completion must not double-count previously logged transfer bytes'
    );
  });

  it('Finding #15d & #15e: shares inFlightUploadPaths across transfer.ts and resumableUpload.ts, enforces transactional reject, and leaves zero orphan files on mismatch', async () => {
    const acc = registerAccount('acc-f15de', 'f15de@example.com');
    const payload = makePatternBuffer(64 * 1024, 71);

    const barrierTransfer = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { uploadType: 'multipart' },
      once: true,
    });
    const transferPromise = executeStreamingUpload(
      {
        virtualPath: '/shared/clash.bin',
        sizeBytes: payload.byteLength,
        poolId: 1,
        targetAccountId: acc.accountId,
        conflictMode: 'reject',
      },
      bufferToStream(payload)
    );
    await fakeDrive.waitForBarrierHit(barrierTransfer);

    assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), ['1:/shared/clash.bin']);
    assert.deepEqual(getResumableUploadDebugSnapshot().inFlightUploadPaths, ['1:/shared/clash.bin']);

    await assert.rejects(
      executeVerifiedSmallUpload(
        {
          virtualPath: '/shared/clash.bin',
          sizeBytes: payload.byteLength,
          poolId: 1,
          conflictMode: 'reject',
        },
        bufferToStream(payload)
      ),
      (err: unknown) => err instanceof UploadConflictError
    );
    await assert.rejects(
      initChunkedResumableUpload({
        virtualPath: '/shared/clash.bin',
        sizeBytes: KIB_256,
        chunkSizeBytes: KIB_256,
        poolId: 1,
        conflictMode: 'reject',
      }),
      (err: unknown) => err instanceof UploadConflictError
    );

    const keepBothInit = await initChunkedResumableUpload({
      virtualPath: '/shared/clash.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      conflictMode: 'keep_both',
    });
    assert.equal(keepBothInit.skipped, false);
    assert.equal(keepBothInit.virtualPath, '/shared/clash (1).bin');

    await assert.rejects(
      executeStreamingUpload(
        {
          virtualPath: '/shared/clash (1).bin',
          sizeBytes: payload.byteLength,
          poolId: 1,
          conflictMode: 'reject',
        },
        bufferToStream(payload)
      ),
      (err: unknown) => err instanceof UploadConflictError
    );

    fakeDrive.releaseBarrier(barrierTransfer);
    await transferPromise;
    await cancelUploadJob(keepBothInit.jobId);

    const barrierReject = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { uploadType: 'multipart' },
      once: true,
    });
    const racingUpload = executeStreamingUpload(
      {
        virtualPath: '/race/atomic.bin',
        sizeBytes: payload.byteLength,
        poolId: 1,
        targetAccountId: acc.accountId,
        conflictMode: 'reject',
      },
      bufferToStream(payload)
    );
    await fakeDrive.waitForBarrierHit(barrierReject);

    const existingRemote = fakeDrive.seedFile(acc.email, {
      name: 'atomic.bin',
      parents: [acc.rootFolderId],
      content: 'existing-winner',
    });
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
         VALUES ('existing-1', 1, '/race/atomic.bin', 'atomic.bin', 15, 'text/plain', NULL, ?, ?, 0)`
      )
      .run(acc.accountId, existingRemote.id);

    fakeDrive.releaseBarrier(barrierReject);
    await assert.rejects(racingUpload, (err: unknown) => err instanceof UploadConflictError);

    const winnerRow = env.sqlite
      .prepare('SELECT id, drive_file_id as dfid FROM files WHERE pool_id = 1 AND virtual_path = ?')
      .get('/race/atomic.bin') as { id: string; dfid: string };
    assert.equal(winnerRow.id, 'existing-1');
    assert.equal(winnerRow.dfid, existingRemote.id);
    assert.equal(
      getRemoteNonFolderFiles().filter((f) => f.name === 'atomic.bin').length,
      1,
      'orphan Drive file from rolled-back reject upload must be deleted'
    );
    const outboxDeletes = env.sqlite
      .prepare(`SELECT COUNT(*) as cnt FROM drive_outbox WHERE drive_file_id = ?`)
      .get(existingRemote.id) as { cnt: number };
    assert.equal(outboxDeletes.cnt, 0, 'existing active file must never be queued for deletion');

    const declaredBytes = 5 * MIB + 64 * 1024;
    const shortPayload = makePatternBuffer(5 * MIB, 79);
    const remoteBeforeShort = getRemoteNonFolderFiles().length;
    await assert.rejects(
      executeStreamingUpload(
        {
          virtualPath: '/short/truncated.bin',
          sizeBytes: declaredBytes,
          poolId: 1,
          targetAccountId: acc.accountId,
        },
        bufferToStream(shortPayload, 256 * 1024)
      ),
      (err: unknown) => err instanceof UploadValidationError
    );
    assert.equal(
      getRemoteNonFolderFiles().length,
      remoteBeforeShort,
      'truncated streaming upload must leave zero orphan files on Drive'
    );

    const chunkedRejectInit = await initChunkedResumableUpload({
      virtualPath: '/race/chunked-reject.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
      conflictMode: 'reject',
    });
    assert.equal(chunkedRejectInit.skipped, false);
    const existingChunkedRemote = fakeDrive.seedFile(acc.email, {
      name: 'chunked-reject.bin',
      parents: [acc.rootFolderId],
      content: 'winner',
    });
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
         VALUES ('existing-chunked-1', 1, '/race/chunked-reject.bin', 'chunked-reject.bin', 6, 'text/plain', NULL, ?, ?, 0)`
      )
      .run(acc.accountId, existingChunkedRemote.id);

    await assert.rejects(
      uploadResumableChunk({
        jobId: chunkedRejectInit.jobId,
        contentRangeHeader: `bytes 0-${KIB_256 - 1}/${KIB_256}`,
        bodyStream: bufferToStream(makePatternBuffer(KIB_256, 89)),
      }),
      (err: unknown) => err instanceof UploadConflictError
    );
    assert.equal(
      getRemoteNonFolderFiles().filter((f) => f.name === 'chunked-reject.bin').length,
      1,
      'chunked upload rolled back on transactional reject must delete its orphan Drive file'
    );
  });

  it('Finding #19 (upload): atomic capacity reservation prevents concurrent uploads from overshooting headroom or 24h cap', async () => {
    const accHeadroom = registerAccount('acc-f19-headroom', 'f19-headroom@example.com', {
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: QUOTA_15GB - RESERVE_512MB - 6 * MIB,
    });

    const fourMib = makePatternBuffer(4 * MIB, 83);
    const [r1, r2] = await Promise.allSettled([
      executeVerifiedSmallUpload(
        {
          virtualPath: '/cap/a.bin',
          sizeBytes: fourMib.byteLength,
          poolId: 1,
        },
        bufferToStream(fourMib, 256 * 1024)
      ),
      executeStreamingUpload(
        {
          virtualPath: '/cap/b.bin',
          sizeBytes: fourMib.byteLength,
          poolId: 1,
        },
        bufferToStream(fourMib, 256 * 1024)
      ),
    ]);

    const fulfilledHeadroom = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejectedHeadroom = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilledHeadroom.length, 1, 'only one concurrent 4 MiB upload may fit in 6 MiB headroom');
    assert.equal(rejectedHeadroom.length, 1);
    assert.ok(rejectedHeadroom[0].reason instanceof InsufficientStorageError);

    const usedAfter = env.sqlite
      .prepare('SELECT quota_used_bytes as used FROM accounts WHERE id = ?')
      .get(accHeadroom.accountId) as { used: number };
    assert.ok(
      usedAfter.used <= QUOTA_15GB - RESERVE_512MB,
      'account quota_used_bytes must never breach the 512 MiB reserve ceiling'
    );

    const accCap = registerAccount('acc-f19-24h', 'f19-24h@example.com', {
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });
    env.sqlite.prepare('UPDATE accounts SET is_disabled = 1 WHERE id = ?').run(accHeadroom.accountId);
    env.sqlite
      .prepare(
        `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
         VALUES ('log-near-cap', ?, 'upload', ?, ?)`
      )
      .run(accCap.accountId, DAILY_UPLOAD_CAP_750GB - 6 * MIB, Date.now());

    const [c1, c2] = await Promise.allSettled([
      initChunkedResumableUpload({
        virtualPath: '/cap24/a.bin',
        sizeBytes: 4 * MIB,
        chunkSizeBytes: MIB,
        poolId: 1,
      }),
      initChunkedResumableUpload({
        virtualPath: '/cap24/b.bin',
        sizeBytes: 4 * MIB,
        chunkSizeBytes: MIB,
        poolId: 1,
      }),
    ]);

    const fulfilledCap = [c1, c2].filter((r) => r.status === 'fulfilled');
    const rejectedCap = [c1, c2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(fulfilledCap.length, 1, 'only one concurrent 4 MiB init may fit in 6 MiB remaining 24h quota');
    assert.equal(rejectedCap.length, 1);
    assert.ok(rejectedCap[0].reason instanceof InsufficientStorageError);
  });

  it('Finding #16 (download): supports Range 200/206/416, ignores multi-range without multipart/byteranges corruption, and retries transient errors with AbortSignal', async () => {
    const acc = registerAccount('acc-f16', 'f16@example.com');
    const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'utf8');
    const remote = fakeDrive.seedFile(acc.email, {
      name: 'sample.txt',
      mimeType: 'text/plain',
      parents: [acc.rootFolderId],
      content,
    });
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
         VALUES ('dl-file-1', 1, '/sample.txt', 'sample.txt', ?, 'text/plain', ?, ?, ?, 0)`
      )
      .run(content.byteLength, md5Hex(content), acc.accountId, remote.id);

    const full = await getStreamingDownload('dl-file-1', 1);
    assert.equal(full.status, 200);
    assert.equal(full.contentLength, content.byteLength);
    assert.equal(full.contentRange, undefined);
    assert.equal((await readStreamBytes(full.stream)).toString('utf8'), content.toString('utf8'));

    const r1 = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=4-9' });
    assert.equal(r1.status, 206);
    assert.equal(r1.contentRange, `bytes 4-9/${content.byteLength}`);
    assert.equal(r1.contentLength, 6);
    assert.equal((await readStreamBytes(r1.stream)).toString('utf8'), '456789');

    const r2 = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=-5' });
    assert.equal(r2.status, 206);
    assert.equal(r2.contentLength, 5);
    assert.equal((await readStreamBytes(r2.stream)).toString('utf8'), 'vwxyz');

    fakeDrive.clearRequests();
    await assert.rejects(
      getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=999-1000' }),
      (err: unknown) => (err as { status?: number })?.status === 416
    );
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remote.id}` }).length,
      1,
      'HTTP 416 must not be retried'
    );

    const multi = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=0-3, 6-9' });
    assert.equal(multi.status, 200);
    assert.equal(multi.contentRange, undefined);
    assert.equal(multi.contentLength, content.byteLength);
    const multiBody = (await readStreamBytes(multi.stream)).toString('utf8');
    assert.equal(multiBody, content.toString('utf8'));
    assert.ok(!multiBody.includes('multipart/byteranges'));

    const app = env.createApp();
    const routeRes = await app.request('/api/files/dl-file-1/download', {
      headers: { Range: 'bytes=0-3, 6-9' },
    });
    assert.equal(routeRes.status, 200);
    assert.equal(routeRes.headers.get('content-type'), 'text/plain');
    assert.equal(await routeRes.text(), content.toString('utf8'));

    fakeDrive.clearRequests();
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      status: 503,
      message: 'Backend Error',
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      status: 429,
      retryAfter: 0,
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      status: 403,
      reason: 'rateLimitExceeded',
      message: 'User rate limit exceeded',
    });
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      abortSocket: 'beforeHeaders',
    });

    const retried = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=0-9' });
    assert.equal(retried.status, 206);
    assert.equal((await readStreamBytes(retried.stream)).toString('utf8'), '0123456789');
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remote.id}` }).length,
      5,
      'download must retry 503, 429, 403 rateLimitExceeded, and socket drop before succeeding'
    );

    fakeDrive.clearRequests();
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      status: 403,
      reason: 'forbidden',
      message: 'Access denied',
    });
    await assert.rejects(
      getStreamingDownload('dl-file-1', 1),
      (err: unknown) => (err as { status?: number })?.status === 403
    );
    assert.equal(
      fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remote.id}` }).length,
      1,
      'non-rate-limit 403 must not be retried'
    );

    const prevScale = process.env.TSUBASA_DRIVE_RETRY_SCALE;
    process.env.TSUBASA_DRIVE_RETRY_SCALE = '1';
    const ac = new AbortController();
    let retryFaultId: string | undefined;
    let downloadPromise: ReturnType<typeof getStreamingDownload> | undefined;
    try {
      fakeDrive.clearRequests();
      const priorErrorCount = getDriveDebugState().recentDriveErrors.length;
      retryFaultId = fakeDrive.addFault({
        method: 'GET',
        pathPrefix: `/drive/v3/files/${remote.id}`,
        once: true,
        status: 429,
        retryAfter: 30,
      });
      downloadPromise = getStreamingDownload('dl-file-1', 1, { signal: ac.signal });
      void downloadPromise.catch(() => {});

      await waitForCondition(
        () =>
          getDriveDebugState()
            .recentDriveErrors.slice(priorErrorCount)
            .some(
              (e) =>
                e.operation === 'drive.mediaDownload' &&
                e.willRetry === true &&
                (e.delayMs ?? 0) >= 20_000
            ),
        3_000,
        'withDriveRetry to enter unscaled 30s Retry-After backoff'
      );

      const abortStartMs = performance.now();
      ac.abort(new Error('client cancelled download'));
      await assert.rejects(downloadPromise, /client cancelled download/);
      const abortElapsedMs = performance.now() - abortStartMs;

      assert.ok(
        abortElapsedMs < 500,
        `aborted download retry must settle immediately, took ${Math.round(abortElapsedMs)}ms`
      );
      assert.equal(
        fakeDrive.getRequests({ method: 'GET', pathPrefix: `/drive/v3/files/${remote.id}` }).length,
        1,
        'no retry attempt may fire after AbortSignal aborts'
      );
    } finally {
      if (!ac.signal.aborted) {
        ac.abort(new Error('cleanup aborted download retry'));
      }
      if (retryFaultId !== undefined) {
        fakeDrive.removeFault(retryFaultId);
      }
      await downloadPromise?.then(
        (res) => res.stream.cancel().catch(() => {}),
        () => {}
      );
      if (prevScale === undefined) {
        delete process.env.TSUBASA_DRIVE_RETRY_SCALE;
      } else {
        process.env.TSUBASA_DRIVE_RETRY_SCALE = prevScale;
      }
    }
  });

  it('rejects browser chunk, probe, pause and cancel requests against an active CLI reservation', async () => {
    registerAccount('cli-owner', 'cli-owner@example.com');
    const data = makePatternBuffer(KIB_256);
    const init = await initChunkedResumableUpload({ virtualPath: '/cli.bin', sizeBytes: data.length });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const browser = { ownerInstanceId: 'browser', isOwnerInstanceActive: () => true };
    const range = `bytes 0-${data.length - 1}/${data.length}`;
    try {
      for (const contentRangeHeader of ['malformed', range]) {
        const bodyStream = bufferToStream(data);
        await assert.rejects(uploadResumableChunk({ jobId, contentRangeHeader, bodyStream, ...browser }),
          UploadOwnerMismatchError);
        assert.equal(bodyStream.locked, false);
      }
      await assert.rejects(probeOrResumeUploadJob(jobId, browser), UploadOwnerMismatchError);
      await assert.rejects(pauseUploadJob(jobId, 'USER_PAUSED', browser), UploadOwnerMismatchError);
      await assert.rejects(cancelUploadJob(jobId, browser), UploadOwnerMismatchError);
      assert.equal(fakeDrive.getRequests({ method: 'PUT' }).length, 0);
      assert.equal(getActiveUploadCountForInstance(browser.ownerInstanceId), 0);
      assert.equal(getActiveUploadCountForInstance(), 1);
      assert.deepEqual(await pauseUploadJobsForInstance(browser.ownerInstanceId, 'INSTANCE_RELEASED'), {
        pausedJobIds: [], abortedDirectUploads: 0,
      });
      const result = await uploadResumableChunk({ jobId, contentRangeHeader: range, bodyStream: bufferToStream(data) });
      assert.equal(result.file?.hash, md5Hex(data));
    } finally {
      await cancelUploadJob(jobId);
    }
  });

  it('checks ownership before aborting an active chunk and again when queued control requests run', async () => {
    registerAccount('control-owner', 'control-owner@example.com');
    const ownerInstanceId = 'browser';
    const init = await initChunkedResumableUpload({
      virtualPath: '/controls.bin', sizeBytes: 2 * KIB_256, ownerInstanceId,
    });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const barrier = fakeDrive.addBarrier({ method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(jobId) } });
    const chunk = uploadResumableChunk({
      jobId, ownerInstanceId, contentRangeHeader: `bytes 0-${KIB_256 - 1}/${init.totalBytes}`,
      bodyStream: bufferToStream(makePatternBuffer(KIB_256)),
    });
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      for (const owner of [{ ownerInstanceId: 'sibling' }, { ownerInstanceId, isOwnerInstanceActive: () => false }]) {
        await assert.rejects(pauseUploadJob(jobId, undefined, owner), UploadOwnerMismatchError);
        await assert.rejects(cancelUploadJob(jobId, owner), UploadOwnerMismatchError);
      }
      fakeDrive.releaseBarrier(barrier);
      assert.equal((await chunk).offsetBytes, KIB_256);
      let active = true;
      const owner = { ownerInstanceId, isOwnerInstanceActive: () => active };
      const pause = pauseUploadJob(jobId, undefined, owner);
      const cancel = cancelUploadJob(jobId, owner);
      active = false;
      await Promise.all([assert.rejects(pause, UploadOwnerMismatchError), assert.rejects(cancel, UploadOwnerMismatchError)]);
      assert.equal(getActiveUploadCountForInstance(ownerInstanceId), 1);
      active = true;
      assert.equal((await pauseUploadJob(jobId, undefined, owner)).status, 'paused');
      assert.equal((await cancelUploadJob(jobId, owner)).status, 'cancelled');
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await Promise.allSettled([chunk]);
      await cancelUploadJob(jobId);
    }
  });

  it('clears prior preemption errors on 308 resume, chunk progress and manual pause', async () => {
    registerAccount('resume-error', 'resume-error@example.com');
    const init = await initChunkedResumableUpload({
      virtualPath: '/resume.bin', sizeBytes: 2 * KIB_256, ownerInstanceId: 'first',
    });
    assert.equal(init.skipped, false);
    const { jobId } = init;
    const owner = { ownerInstanceId: 'second' };
    const state = env.sqlite.prepare('SELECT status, pause_reason, last_error FROM transfer_jobs WHERE id = ?');
    const running = { status: 'running', pause_reason: null, last_error: null };
    const seedError = env.sqlite.prepare("UPDATE transfer_jobs SET last_error = 'stale' WHERE id = ?");
    try {
      await pauseUploadJobsForInstance('first');
      assert.deepEqual(state.get(jobId), {
        status: 'paused', pause_reason: 'INSTANCE_PREEMPTED', last_error: 'Paused because another Tsubasa session took control.',
      });
      await probeOrResumeUploadJob(jobId, owner);
      assert.deepEqual(state.get(jobId), running);
      assert.equal(getActiveUploadCountForInstance('second'), 1);
      seedError.run(jobId);
      await uploadResumableChunk({
        jobId, ...owner, contentRangeHeader: `bytes 0-${KIB_256 - 1}/${init.totalBytes}`,
        bodyStream: bufferToStream(makePatternBuffer(KIB_256)),
      });
      assert.deepEqual(state.get(jobId), running);
      seedError.run(jobId);
      await pauseUploadJob(jobId, 'USER_PAUSED', owner);
      assert.deepEqual(state.get(jobId), { status: 'paused', pause_reason: 'USER_PAUSED', last_error: null });
    } finally {
      await cancelUploadJob(jobId);
    }
  });

  it('pauses owned chunked and direct uploads for an instance without touching CLI or sibling instances', async () => {
    registerAccount('inst-acc', 'inst-acc@example.com');
    const chunkData = makePatternBuffer(KIB_256, 3);
    const total = 2 * KIB_256;

    const mobileInit = await initChunkedResumableUpload({
      virtualPath: '/mobile-preempt.bin',
      sizeBytes: total,
      ownerInstanceId: 'mobile-1',
    });
    assert.equal(mobileInit.skipped, false);
    const cliInit = await initChunkedResumableUpload({
      virtualPath: '/cli-unowned.bin',
      sizeBytes: total,
    });
    assert.equal(cliInit.skipped, false);
    const otherInit = await initChunkedResumableUpload({
      virtualPath: '/other-inst.bin',
      sizeBytes: total,
      ownerInstanceId: 'desktop-2',
    });
    assert.equal(otherInit.skipped, false);

    assert.equal(getActiveUploadCountForInstance('mobile-1'), 1);
    assert.equal(getActiveUploadCountForInstance(), 3);

    const chunkBarrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
    });
    const smallBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
    });

    const inFlightChunk = uploadResumableChunk({
      jobId: mobileInit.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${total}`,
      bodyStream: bufferToStream(chunkData),
      ownerInstanceId: 'mobile-1',
    });
    const inFlightSmall = executeVerifiedSmallUpload(
      {
        virtualPath: '/mobile-small.bin',
        sizeBytes: 64,
        ownerInstanceId: 'mobile-1',
      },
      bufferToStream(makePatternBuffer(64, 9))
    );

    try {
      await fakeDrive.waitForBarrierHit(chunkBarrier, 5000);
      await fakeDrive.waitForBarrierHit(smallBarrier, 5000);
      assert.equal(getActiveUploadCountForInstance('mobile-1'), 2);

      const pausePromise = pauseUploadJobsForInstance('mobile-1', 'INSTANCE_PREEMPTED');
      fakeDrive.releaseBarrier(chunkBarrier);
      fakeDrive.releaseBarrier(smallBarrier);

      await assert.rejects(inFlightChunk, UploadAbortedError);
      await assert.rejects(inFlightSmall, UploadAbortedError);

      const paused = await pausePromise;
      assert.deepEqual(paused, {
        pausedJobIds: [mobileInit.jobId],
        abortedDirectUploads: 1,
      });

      const mobileRow = env.sqlite
        .prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?')
        .get(mobileInit.jobId) as { status: string; pause_reason: string | null };
      assert.deepEqual(mobileRow, { status: 'paused', pause_reason: 'INSTANCE_PREEMPTED' });

      const keepalivePause = await pauseUploadJob(mobileInit.jobId);
      assert.equal(keepalivePause.status, 'paused');
      assert.equal(keepalivePause.pauseReason, 'INSTANCE_PREEMPTED');

      const cliRow = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(cliInit.jobId) as { status: string };
      const otherRow = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(otherInit.jobId) as { status: string };
      assert.equal(cliRow.status, 'running');
      assert.equal(otherRow.status, 'running');

      const snap = getResumableUploadDebugSnapshot();
      assert.equal(snap.inFlightUploadPaths.includes('1:/mobile-preempt.bin'), false);
      assert.equal(snap.inFlightUploadPaths.includes('1:/mobile-small.bin'), false);
      assert.equal(snap.inFlightChunkBytesTotal, 0);

      const revokedDesktop = await pauseUploadJobsForInstance('desktop-2', 'LAN_ACCESS_REVOKED');
      assert.deepEqual(revokedDesktop, { pausedJobIds: [otherInit.jobId], abortedDirectUploads: 0 });
      const revokedOther = env.sqlite
        .prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?')
        .get(otherInit.jobId) as { status: string; pause_reason: string | null };
      assert.deepEqual(revokedOther, { status: 'paused', pause_reason: 'LAN_ACCESS_REVOKED' });
      const cliStillRunning = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(cliInit.jobId) as { status: string };
      assert.equal(cliStillRunning.status, 'running');
    } finally {
      fakeDrive.releaseBarrier(chunkBarrier);
      fakeDrive.releaseBarrier(smallBarrier);
      await cancelUploadJob(cliInit.jobId).catch(() => {});
      await cancelUploadJob(otherInit.jobId).catch(() => {});
      await cancelUploadJob(mobileInit.jobId).catch(() => {});
    }
  });

  it('rechecks owner instance liveness after async Drive init and cleans up if preempted', async () => {
    registerAccount('recheck-acc', 'recheck-acc@example.com');
    let active = true;
    const initBarrier = fakeDrive.addBarrier({
      method: 'POST',
      pathPrefix: '/upload/drive/v3/files',
    });

    const initPromise = initChunkedResumableUpload({
      virtualPath: '/raced-init.bin',
      sizeBytes: 2 * KIB_256,
      ownerInstanceId: 'mobile-raced',
      isOwnerInstanceActive: () => active,
    });

    try {
      await fakeDrive.waitForBarrierHit(initBarrier, 5000);
      active = false;
      fakeDrive.releaseBarrier(initBarrier);
      await assert.rejects(initPromise, UploadAbortedError);
    } finally {
      fakeDrive.releaseBarrier(initBarrier);
    }

    const rowCount = env.sqlite
      .prepare('SELECT COUNT(*) as cnt FROM transfer_jobs')
      .get() as { cnt: number };
    assert.equal(rowCount.cnt, 0);
    assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
  });

  it('sweeps idle running upload jobs without pausing actively streaming chunks', async () => {
    registerAccount('sweep-acc', 'sweep-acc@example.com');
    const total = 2 * KIB_256;
    const idleInit = await initChunkedResumableUpload({
      virtualPath: '/idle-job.bin',
      sizeBytes: total,
      ownerInstanceId: 'mobile-idle',
    });
    assert.equal(idleInit.skipped, false);

    const activeInit = await initChunkedResumableUpload({
      virtualPath: '/active-job.bin',
      sizeBytes: total,
      ownerInstanceId: 'mobile-active',
    });
    assert.equal(activeInit.skipped, false);

    const barrier = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
    });
    const inFlightChunk = uploadResumableChunk({
      jobId: activeInit.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${total}`,
      bodyStream: bufferToStream(makePatternBuffer(KIB_256, 11)),
      ownerInstanceId: 'mobile-active',
    });

    const stop = startUploadJobSweeper({ intervalMs: 60_000, idleTimeoutMs: 5 * 60_000 });
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5000);
      const futureNow = Date.now() + 10 * 60_000;
      const swept = await sweepStaleRunningUploadJobs({ nowMs: futureNow, idleTimeoutMs: 5 * 60_000 });
      assert.deepEqual(swept.pausedJobIds, [idleInit.jobId]);

      const idleRow = env.sqlite
        .prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?')
        .get(idleInit.jobId) as { status: string; pause_reason: string | null };
      assert.deepEqual(idleRow, { status: 'paused', pause_reason: 'UPLOAD_IDLE_TIMEOUT' });

      const activeRow = env.sqlite
        .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
        .get(activeInit.jobId) as { status: string };
      assert.equal(activeRow.status, 'running');

      fakeDrive.releaseBarrier(barrier);
      const chunkRes = await inFlightChunk;
      assert.equal(chunkRes.offsetBytes, KIB_256);
    } finally {
      fakeDrive.releaseBarrier(barrier);
      stop();
      stopUploadJobSweeper();
      await cancelUploadJob(idleInit.jobId).catch(() => {});
      await cancelUploadJob(activeInit.jobId).catch(() => {});
    }
  });

  it('sweeps DB-only stale running upload rows without pausing fresh or in-memory reserved neighbors', async () => {
    const acc = registerAccount('sweep-db-acc', 'sweep-db@example.com');
    const total = 2 * KIB_256;
    const idleTimeoutMs = 5 * 60_000;
    const nowMs = Date.now();
    const cutoffEpochSec = Math.floor((nowMs - idleTimeoutMs) / 1000);

    const seedDbOnlyRunningUpload = (jobId: string, virtualPath: string, updatedAtSec: number) => {
      const fileName = path.posix.basename(virtualPath);
      const driveSessionUri = `${fakeDrive.url}/upload/drive/v3/files?uploadType=resumable&upload_id=db-only-${jobId}`;
      const metadataJson = JSON.stringify({
        fileId: `file-${jobId}`,
        virtualPath,
        fileName,
        mimeType: 'application/octet-stream',
        localPath: null,
        sizeBytes: total,
        mtimeMs: null,
        chunkSizeBytes: KIB_256,
        conflictMode: 'reject',
        remoteParentFolderId: acc.rootFolderId,
        driveSessionUri,
        expectedMd5: null,
        recordedTransferBytes: 0,
      });

      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (
            id, kind, status, pool_id, account_id, conflict_policy, mode,
            total_items, completed_items, failed_items, skipped_items,
            total_bytes, transferred_bytes, metadata_json, created_at, updated_at
          ) VALUES (?, 'upload', 'running', 1, ?, 'reject', 'chunked', 1, 0, 0, 0, ?, 0, ?, ?, ?)`
        )
        .run(jobId, acc.accountId, total, metadataJson, updatedAtSec, updatedAtSec);

      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_items (
            id, job_id, status, target_account_id, local_path, virtual_path, file_name,
            mime_type, size_bytes, transferred_bytes, mtime_ms, expected_hash,
            drive_session_uri, transfer_mode, created_at, updated_at
          ) VALUES (?, ?, 'running', ?, NULL, ?, ?, 'application/octet-stream', ?, 0, NULL, NULL, ?, 'chunked', ?, ?)`
        )
        .run(`item-${jobId}`, jobId, acc.accountId, virtualPath, fileName, total, driveSessionUri, updatedAtSec, updatedAtSec);
    };

    seedDbOnlyRunningUpload('db-stale-job', '/db-stale.bin', cutoffEpochSec);
    seedDbOnlyRunningUpload('db-fresh-job', '/db-fresh.bin', cutoffEpochSec + 60);

    const liveReservedInit = await initChunkedResumableUpload({
      virtualPath: '/live-reserved.bin',
      sizeBytes: total,
      ownerInstanceId: 'live-owner',
    });
    assert.equal(liveReservedInit.skipped, false);

    try {
      env.sqlite
        .prepare('UPDATE transfer_jobs SET updated_at = ? WHERE id = ?')
        .run(cutoffEpochSec - 10, liveReservedInit.jobId);

      assert.deepEqual(
        Object.keys(getResumableUploadDebugSnapshot().activeUploadReservations),
        [liveReservedInit.jobId]
      );

      const swept = await sweepStaleRunningUploadJobs({ nowMs, idleTimeoutMs });
      assert.deepEqual(swept.pausedJobIds, ['db-stale-job']);

      const readJobState = env.sqlite.prepare(
        'SELECT status, pause_reason, last_error FROM transfer_jobs WHERE id = ?'
      );
      assert.deepEqual(readJobState.get('db-stale-job'), {
        status: 'paused',
        pause_reason: 'UPLOAD_IDLE_TIMEOUT',
        last_error: 'Paused after upload inactivity timeout.',
      });
      assert.deepEqual(
        env.sqlite.prepare('SELECT status FROM transfer_job_items WHERE job_id = ?').get('db-stale-job'),
        { status: 'paused' }
      );
      assert.deepEqual(readJobState.get('db-fresh-job'), {
        status: 'running',
        pause_reason: null,
        last_error: null,
      });
      assert.deepEqual(readJobState.get(liveReservedInit.jobId), {
        status: 'running',
        pause_reason: null,
        last_error: null,
      });
      assert.deepEqual(
        Object.keys(getResumableUploadDebugSnapshot().activeUploadReservations),
        [liveReservedInit.jobId]
      );
    } finally {
      await cancelUploadJob(liveReservedInit.jobId).catch(() => {});
    }
  });

  it('enforces the 32 MiB chunk memory budget on verified small uploads and releases on abort', async () => {
    registerAccount('budget-small', 'budget-small@example.com');
    const releaseBig = await acquireChunkMemoryBudget(30 * MIB);
    const ac = new AbortController();
    const uploadPromise = executeVerifiedSmallUpload(
      {
        virtualPath: '/budget-small.bin',
        sizeBytes: 4 * MIB,
        ownerInstanceId: 'mobile-budget',
      },
      bufferToStream(makePatternBuffer(4 * MIB, 5)),
      ac.signal
    );

    try {
      assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 1);
      ac.abort(new Error('cancelled while waiting for budget'));
      await assert.rejects(uploadPromise, UploadAbortedError);
      assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 0);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 30 * MIB);
    } finally {
      releaseBig();
    }
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
    assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
  });

  it('settles direct upload cleanup during folder preparation before the next owner claims the same path', async () => {
    const acc = registerAccount('folder-owner', 'folder-owner@example.com');
    const data = makePatternBuffer(KIB_256);
    const options = { virtualPath: '/preempt-folder/file.bin', sizeBytes: data.length };
    const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix: '/drive/v3/files', once: true });
    const first = executeStreamingUpload({ ...options, ownerInstanceId: 'first' }, bufferToStream(data));
    const aborted = assert.rejects(first, UploadAbortedError);
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, { [acc.accountId]: data.length });
      const paused = await Promise.race([
        pauseUploadJobsForInstance('first'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Folder preparation blocked takeover')), 3000).unref()),
      ]);
      assert.deepEqual(paused, { pausedJobIds: [], abortedDirectUploads: 1 });
      assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      const next = executeStreamingUpload({ ...options, ownerInstanceId: 'next' }, bufferToStream(data));
      assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), [`1:${options.virtualPath}`]);
      fakeDrive.releaseBarrier(barrier);
      const file = await next;
      assert.equal(file.hash, md5Hex(data));
      assert.equal(getRemoteNonFolderFiles().length, 1);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await aborted;
    }
  });

  it('cancels and unlocks a stalled verified upload without waiting for its source to settle', { timeout: 5000 }, async () => {
    registerAccount('verified-stall', 'verified-stall@example.com');
    const reading = Promise.withResolvers<void>();
    const cancellation = Promise.withResolvers<void>();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      pull() {
        reading.resolve();
        return cancellation.promise;
      },
      cancel() {
        cancelled = true;
        return cancellation.promise;
      },
    });
    const upload = executeVerifiedSmallUpload({
      virtualPath: '/stalled-verified.bin', sizeBytes: 128, ownerInstanceId: 'stalled',
    }, stream);
    const rejected = assert.rejects(upload, UploadAbortedError);
    try {
      await reading.promise;
      assert.equal(stream.locked, true);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 128);
      assert.equal((await pauseUploadJobsForInstance('stalled')).abortedDirectUploads, 1);
      assert.equal(cancelled, true);
      assert.equal(stream.locked, false);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
      assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      assert.equal(getActiveUploadCountForInstance(), 0);
    } finally {
      cancellation.resolve();
      await pauseUploadJobsForInstance('stalled');
      await rejected;
    }
  });

  it('rejects oversized and short small streams and releases both readers and reservations', async () => {
    registerAccount('small-bounds', 'small-bounds@example.com');
    for (const upload of [executeStreamingUpload, executeVerifiedSmallUpload]) {
      for (const bytes of [63, 65]) {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            if (bytes < 64) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        });
        await assert.rejects(upload({ virtualPath: '/bounded.bin', sizeBytes: 64 }, stream), UploadValidationError);
        assert.equal(cancelled, bytes > 64);
        assert.equal(stream.locked, false);
        assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
        assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
        assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
      }
    }
    assert.equal(getRemoteNonFolderFiles().length, 0);
  });

  it('shares the 32 MiB budget between a chunk, concurrent small uploads and a queued direct upload', async () => {
    registerAccount('mixed-budget', 'mixed-budget@example.com');
    const chunkBytes = 24 * MIB;
    const init = await initChunkedResumableUpload({
      virtualPath: '/large-chunk.bin', sizeBytes: chunkBytes, chunkSizeBytes: chunkBytes,
    });
    assert.equal(init.skipped, false);
    const barrier = fakeDrive.addBarrier({ method: 'PUT', queryMatch: { upload_id: getJobSessionUploadId(init.jobId) } });
    const chunk = uploadResumableChunk({
      jobId: init.jobId, contentRangeHeader: `bytes 0-${chunkBytes - 1}/${chunkBytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunkBytes, 3), MIB),
    });
    const small = makePatternBuffer(4 * MIB);
    const smallBarrier = fakeDrive.addBarrier({ method: 'POST', queryMatch: { uploadType: 'multipart' }, once: true });
    const pending: Promise<unknown>[] = [chunk];
    try {
      await fakeDrive.waitForBarrierHit(barrier);
      const streaming = executeStreamingUpload({
        virtualPath: '/streaming.bin', sizeBytes: small.length,
      }, bufferToStream(small));
      pending.push(streaming);
      await fakeDrive.waitForBarrierHit(smallBarrier);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 28 * MIB);
      const verified = executeVerifiedSmallUpload({
        virtualPath: '/verified.bin', sizeBytes: small.length,
      }, bufferToStream(small));
      pending.push(verified);
      const queuedStream = bufferToStream(small);
      const queued = executeVerifiedSmallUpload({ virtualPath: '/queued.bin', sizeBytes: small.length }, queuedStream);
      pending.push(queued);
      const full = getResumableUploadDebugSnapshot();
      assert.equal(full.inFlightChunkBytesTotal, 32 * MIB);
      assert.equal(full.chunkBudgetWaiterCount, 1);
      assert.equal(queuedStream.locked, false);
      fakeDrive.releaseBarrier(smallBarrier);
      assert.equal((await streaming).hash, md5Hex(small));
      assert.equal((await verified).hash, md5Hex(small));
      assert.equal((await queued).hash, md5Hex(small));
      assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 0);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, chunkBytes);
      fakeDrive.releaseBarrier(barrier);
      assert.equal((await chunk).completed, true);
      assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
      assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
    } finally {
      fakeDrive.releaseBarrier(smallBarrier);
      fakeDrive.releaseBarrier(barrier);
      await Promise.allSettled(pending);
      await cancelUploadJob(init.jobId);
    }
  });

  it('reports needsLocalMd5 accurately across in-memory, paused, and restarted probes', async () => {
    registerAccount('md5-probe', 'md5-probe@example.com');
    const total = 2 * KIB_256;
    const chunk0 = makePatternBuffer(KIB_256, 21);
    const init = await initChunkedResumableUpload({
      virtualPath: '/lazy-md5.bin',
      sizeBytes: total,
    });
    assert.equal(init.skipped, false);

    try {
      const freshProbe = await probeOrResumeUploadJob(init.jobId);
      assert.equal(freshProbe.status, 'running');
      assert.equal(freshProbe.needsLocalMd5, false);

      await uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes 0-${KIB_256 - 1}/${total}`,
        bodyStream: bufferToStream(chunk0),
      });

      const liveProbe = await probeOrResumeUploadJob(init.jobId);
      assert.equal(liveProbe.offsetBytes, KIB_256);
      assert.equal(liveProbe.needsLocalMd5, false);

      await pauseUploadJob(init.jobId);
      const pausedProbe = await probeOrResumeUploadJob(init.jobId);
      assert.equal(pausedProbe.offsetBytes, KIB_256);
      assert.equal(pausedProbe.needsLocalMd5, true);

      const sessionUri = env.sqlite
        .prepare('SELECT drive_session_uri FROM transfer_job_items WHERE job_id = ?')
        .get(init.jobId) as { drive_session_uri: string };
      const sessionId = new URL(sessionUri.drive_session_uri).searchParams.get('upload_id');
      assert.ok(sessionId);
      fakeDrive.expireUploadSession(sessionId);

      const restartedProbe = await probeOrResumeUploadJob(init.jobId);
      assert.equal(restartedProbe.sessionRestarted, true);
      assert.equal(restartedProbe.offsetBytes, 0);
      assert.equal(restartedProbe.needsLocalMd5, false);
    } finally {
      await cancelUploadJob(init.jobId).catch(() => {});
    }
  });

  it('reports needsLocalMd5 on partial 308 chunk acks when server hash state is discarded', async () => {
    registerAccount('partial-308', 'partial-308@example.com');
    const total = 3 * KIB_256;
    const chunk0 = makePatternBuffer(KIB_256, 31);
    const chunk2 = makePatternBuffer(KIB_256, 33);
    const init = await initChunkedResumableUpload({
      virtualPath: '/partial-308.bin',
      sizeBytes: total,
    });
    assert.equal(init.skipped, false);

    try {
      const first = await uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes 0-${KIB_256 - 1}/${total}`,
        bodyStream: bufferToStream(chunk0),
      });
      assert.equal(first.completed, false);
      assert.equal(first.offsetBytes, KIB_256);
      assert.equal(first.needsLocalMd5, false);

      const nonSequential = await uploadResumableChunk({
        jobId: init.jobId,
        contentRangeHeader: `bytes ${2 * KIB_256}-${total - 1}/${total}`,
        bodyStream: bufferToStream(chunk2),
      });
      assert.equal(nonSequential.completed, false);
      assert.equal(nonSequential.offsetBytes, KIB_256);
      assert.equal(nonSequential.needsLocalMd5, true);
    } finally {
      await cancelUploadJob(init.jobId).catch(() => {});
    }
  });

  it('aborts a stalled small executeStreamingUpload stream promptly and frees chunk budget', { timeout: 5000 }, async () => {
    registerAccount('stalled-stream', 'stalled-stream@example.com');
    const ac = new AbortController();
    const reading = Promise.withResolvers<void>();
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      pull() {
        reading.resolve();
        return new Promise<void>(() => {});
      },
    });

    const uploadPromise = executeStreamingUpload(
      {
        virtualPath: '/stalled-small.bin',
        sizeBytes: 128,
        ownerInstanceId: 'mobile-stalled',
      },
      stalledStream,
      ac.signal
    );

    await reading.promise;
    ac.abort(new Error('stalled upload aborted'));
    await assert.rejects(uploadPromise, UploadAbortedError);
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
    assert.deepEqual(getTransferInFlightUploadPathsSnapshot(), []);
  });
});
