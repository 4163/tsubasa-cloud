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

describe('S2-5: Resumable upload and streaming transfer', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;

  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: typeof import('../../src/server/drive/debugState.js').resetDriveRuntimeStateForTests;
  let executeVerifiedSmallUpload: typeof import('../../src/server/drive/transfers/resumableUpload.js').executeVerifiedSmallUpload;
  let initChunkedResumableUpload: typeof import('../../src/server/drive/transfers/resumableUpload.js').initChunkedResumableUpload;
  let uploadResumableChunk: typeof import('../../src/server/drive/transfers/resumableUpload.js').uploadResumableChunk;
  let probeOrResumeUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').probeOrResumeUploadJob;
  let cancelUploadJob: typeof import('../../src/server/drive/transfers/resumableUpload.js').cancelUploadJob;
  let getResumableUploadDebugSnapshot: typeof import('../../src/server/drive/transfers/uploadBudget.js').getResumableUploadDebugSnapshot;
  let resetResumableUploadStateForTests: typeof import('../../src/server/drive/transfers/uploadBudget.js').resetResumableUploadStateForTests;
  let UploadIntegrityError: typeof import('../../src/server/drive/core/errors.js').UploadIntegrityError;
  let UploadSessionExpiredError: typeof import('../../src/server/drive/core/errors.js').UploadSessionExpiredError;
  let UploadJobStateError: typeof import('../../src/server/drive/core/errors.js').UploadJobStateError;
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
    executeVerifiedSmallUpload = resumableMod.executeVerifiedSmallUpload;
    initChunkedResumableUpload = resumableMod.initChunkedResumableUpload;
    uploadResumableChunk = resumableMod.uploadResumableChunk;
    probeOrResumeUploadJob = resumableMod.probeOrResumeUploadJob;
    cancelUploadJob = resumableMod.cancelUploadJob;
    getResumableUploadDebugSnapshot = budgetMod.getResumableUploadDebugSnapshot;
    resetResumableUploadStateForTests = budgetMod.resetResumableUploadStateForTests;
    UploadIntegrityError = errorsMod.UploadIntegrityError;
    UploadSessionExpiredError = errorsMod.UploadSessionExpiredError;
    UploadJobStateError = errorsMod.UploadJobStateError;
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

  it('verifies small multipart (<= 5 MiB) and streaming/chunked (> 5 MiB) uploads with real MD5 and cleans up remote files on mismatch', async () => {
    const acc = registerAccount('acc-verify', 'verify@example.com');

    // 1. Small multipart (<= 5 MiB) happy path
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

    // 2. Small multipart with remote MD5 mismatch -> throws UploadIntegrityError and deletes remote file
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

    // 3. Streaming resumable (> 5 MiB) happy path + remote mismatch cleanup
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

    // 4. Chunked resumable (> 5 MiB) across multiple aligned chunks + remote MD5 mismatch cleanup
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

    // Case A: 308 without Range header on chunk 0 -> must report offsetBytes = 0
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

    // Retry from byte 0 through completion -> must verify exact MD5 cleanly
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

    // Case B: 308 with partial Range (sent 512 KiB, Drive confirmed only first 256 KiB)
    const initB = await initChunkedResumableUpload({
      virtualPath: '/f12/partial-range.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: 2 * KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initB.skipped, false);

    // First send 256 KiB normally so Fake Drive really has [0..262143] buffered, then inject partial 308 on a 512 KiB PUT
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

    // Deliberately omit expectedMd5 and localMd5Header so completion relies purely on server incremental MD5
    const init = await initChunkedResumableUpload({
      virtualPath: '/f13/retry-md5.bin',
      sizeBytes: payload.byteLength,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init.skipped, false);

    // Chunk 0 succeeds cleanly
    const c0 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    assert.equal(c0.offsetBytes, KIB_256);

    // Chunk 1 streams 64 KiB through TransformStream, then drops with a simulated socket error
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

    // Also test a Fake Drive beforeHeaders socket drop on chunk 1 retry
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

    // Now retry chunk 1 cleanly and send final chunk 2 -> must NOT fail MD5 or delete valid Drive file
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

    // Job 1 acquires 20 MiB and blocks inside Fake Drive PUT (leaving 12 MiB free in the 32 MiB budget)
    const p1 = uploadResumableChunk({
      jobId: job1.jobId,
      contentRangeHeader: `bytes 0-${chunk1Bytes - 1}/${chunk1Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk1Bytes, 1), MIB),
    });
    await fakeDrive.waitForBarrierHit(barrier1);
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, chunk1Bytes);

    // Job 2 requests 16 MiB (20 + 16 > 32) -> blocks as head waiter
    const ac2 = new AbortController();
    const p2 = uploadResumableChunk({
      jobId: job2.jobId,
      contentRangeHeader: `bytes 0-${chunk2Bytes - 1}/${chunk2Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk2Bytes, 2), MIB),
      signal: ac2.signal,
    });
    // Yield microtasks so serializeJobChunk enters acquireChunkMemoryBudget
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 1);

    // Job 3 requests 256 KiB (20 + 0.25 <= 32, but queued behind head waiter Job 2)
    const p3 = uploadResumableChunk({
      jobId: job3.jobId,
      contentRangeHeader: `bytes 0-${chunk3Bytes - 1}/${chunk3Bytes}`,
      bodyStream: bufferToStream(Buffer.alloc(chunk3Bytes, 3)),
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getResumableUploadDebugSnapshot().chunkBudgetWaiterCount, 2);

    // Abort head waiter Job 2 -> Job 3 MUST unblock immediately even while Job 1 stays paused at barrier1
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

    // Release Job 1 and confirm clean teardown
    fakeDrive.releaseBarrier(barrier1);
    const res1 = await p1;
    assert.equal(res1.completed, true);
    assert.equal(getResumableUploadDebugSnapshot().inFlightChunkBytesTotal, 0);
  });

  it('Finding #15a: serializes probeOrResumeUploadJob and cancelUploadJob with active chunk PUTs', async () => {
    const acc = registerAccount('acc-f15a', 'f15a@example.com');
    const payload = makePatternBuffer(2 * KIB_256, 41);

    // Scenario 1: concurrent probe + cancel during chunk 0 PUT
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

    // Queue probe and cancel while chunk 0 is mid-flight
    const probePromise = probeOrResumeUploadJob(init1.jobId);
    const cancelPromise = cancelUploadJob(init1.jobId);
    await new Promise((r) => setTimeout(r, 25));

    // Neither probe nor DELETE may hit Fake Drive until chunk 0 finishes
    const reqsWhileBlocked = fakeDrive
      .getRequests({ pathPrefix: '/upload/drive/v3/files' })
      .filter((r) => r.query.upload_id === uploadId1);
    assert.equal(reqsWhileBlocked.length, 1, 'probe/cancel must wait behind in-flight chunk PUT');

    fakeDrive.releaseBarrier(barrierChunk0);
    const [chunk0Res, probeRes, cancelRes] = await Promise.all([chunk0Promise, probePromise, cancelPromise]);
    assert.equal(chunk0Res.offsetBytes, KIB_256);
    assert.equal(probeRes.offsetBytes, KIB_256);
    assert.equal(cancelRes.status, 'cancelled');

    // Subsequent chunk after cancel must be rejected
    await assert.rejects(
      uploadResumableChunk({
        jobId: init1.jobId,
        contentRangeHeader: `bytes ${KIB_256}-${payload.byteLength - 1}/${payload.byteLength}`,
        bodyStream: bufferToStream(payload.subarray(KIB_256)),
      }),
      (err: unknown) => err instanceof UploadJobStateError
    );

    // Scenario 2: cancel racing with final chunk PUT -> final chunk commits cleanly without status corruption
    const init2 = await initChunkedResumableUpload({
      virtualPath: '/f15a/final-chunk-race.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(init2.skipped, false);
    const uploadId2 = getJobSessionUploadId(init2.jobId);
    const barrierFinal = fakeDrive.addBarrier({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      queryMatch: { upload_id: uploadId2 },
      once: true,
    });

    const finalChunkPromise = uploadResumableChunk({
      jobId: init2.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${KIB_256}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    await fakeDrive.waitForBarrierHit(barrierFinal);

    const racingCancelPromise = cancelUploadJob(init2.jobId);
    await new Promise((r) => setTimeout(r, 25));
    fakeDrive.releaseBarrier(barrierFinal);

    const [finalRes, lateCancel] = await Promise.all([finalChunkPromise, racingCancelPromise]);
    assert.equal(lateCancel.status, 'completed');
    assert.equal(finalRes.completed, true);

    const job2Row = env.sqlite
      .prepare('SELECT status FROM transfer_jobs WHERE id = ?')
      .get(init2.jobId) as { status: string };
    assert.equal(job2Row.status, 'completed', 'serialized cancel after final chunk commit must preserve completed status');
  });

  it('Finding #15b: handles 404/410 session expiry restart from byte 0 and verifies size + MD5 on HTTP 200 probe', async () => {
    const acc = registerAccount('acc-f15b', 'f15b@example.com');
    const payload = makePatternBuffer(2 * KIB_256, 53);
    const expectedMd5 = md5Hex(payload);

    // 1. 410 expiry -> UploadSessionExpiredError -> probe restarts from byte 0 -> succeeds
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

    // 2. 200 OK probe with remote size mismatch -> deletes remote file and marks job failed
    const initSizeBad = await initChunkedResumableUpload({
      virtualPath: '/f15b/probe-size-bad.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      targetAccountId: acc.accountId,
    });
    assert.equal(initSizeBad.skipped, false);
    const uploadIdSizeBad = getJobSessionUploadId(initSizeBad.jobId);

    // Directly complete the Fake Drive upload session out-of-band so the probe receives HTTP 200 OK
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

    // 3. 200 OK probe with remote MD5 mismatch -> deletes remote file and marks job failed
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
        'Content-Range': `bytes 0-${payload.length - 1}/${total}`,
      },
      body: new Uint8Array(payload),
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
      const probe = await probeOrResumeUploadJob(init.jobId);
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

    // Chunk 0 succeeds (256 KiB logged)
    const c0 = await uploadResumableChunk({
      jobId: init.jobId,
      contentRangeHeader: `bytes 0-${KIB_256 - 1}/${payload.byteLength}`,
      bodyStream: bufferToStream(payload.subarray(0, KIB_256)),
    });
    assert.equal(c0.offsetBytes, KIB_256);

    // Chunk 1 fails after streaming 64 KiB through TransformStream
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

    // Simulate process restart: wipe all in-memory upload maps while preserving SQLite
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

    // 1. Shared inFlightUploadPaths: transfer.ts -> resumableUpload.ts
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

    // keep_both from resumableUpload.ts sees the in-flight transfer.ts path and allocates "(1)"
    const keepBothInit = await initChunkedResumableUpload({
      virtualPath: '/shared/clash.bin',
      sizeBytes: KIB_256,
      chunkSizeBytes: KIB_256,
      poolId: 1,
      conflictMode: 'keep_both',
    });
    assert.equal(keepBothInit.skipped, false);
    assert.equal(keepBothInit.virtualPath, '/shared/clash (1).bin');

    // Reverse direction: transfer.ts sees resumableUpload.ts's in-flight path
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

    // 2. Transactional conflictMode === 'reject': file inserted mid-upload prevents overwrite & deletes orphan remote file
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

    // Simulate a concurrent sync/move/restore creating /race/atomic.bin before the upload commits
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

    // 3. Zero orphan Drive file on transfer.ts streaming (> 5 MiB) mismatch (post-200-OK size mismatch and early-EOF)
    const sizeMismatchPayload = makePatternBuffer(5 * MIB + 64 * 1024, 81);
    const remoteBeforeSizeMismatch = getRemoteNonFolderFiles().length;
    fakeDrive.addFault({
      method: 'PUT',
      pathPrefix: '/upload/drive/v3/files',
      once: true,
      corruptSize: sizeMismatchPayload.byteLength - 128,
    });
    await assert.rejects(
      executeStreamingUpload(
        {
          virtualPath: '/short/remote-size-mismatch.bin',
          sizeBytes: sizeMismatchPayload.byteLength,
          poolId: 1,
          targetAccountId: acc.accountId,
        },
        bufferToStream(sizeMismatchPayload, 256 * 1024)
      ),
      (err: unknown) => err instanceof UploadIntegrityError
    );
    assert.equal(
      getRemoteNonFolderFiles().length,
      remoteBeforeSizeMismatch,
      'post-200-OK remote size mismatch must delete driveData.id from Drive'
    );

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

    // Also verify transactional conflictMode === 'reject' on chunked upload deletes orphan remote file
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
    // 1. Headroom boundary: 6 MiB usable headroom above 512 MiB reserve; two concurrent 4 MiB uploads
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

    // 2. 24h transfer cap boundary: 6 MiB remaining in rolling 24h window; two concurrent 4 MiB chunked inits
    const accCap = registerAccount('acc-f19-24h', 'f19-24h@example.com', {
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });
    // Mark first account disabled so only accCap is eligible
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

    // 1. Full 200 download
    const full = await getStreamingDownload('dl-file-1', 1);
    assert.equal(full.status, 200);
    assert.equal(full.contentLength, content.byteLength);
    assert.equal(full.contentRange, undefined);
    assert.equal((await readStreamBytes(full.stream)).toString('utf8'), content.toString('utf8'));

    // 2. Single-range 206 downloads (explicit, open-ended, suffix)
    const r1 = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=4-9' });
    assert.equal(r1.status, 206);
    assert.equal(r1.contentRange, `bytes 4-9/${content.byteLength}`);
    assert.equal(r1.contentLength, 6);
    assert.equal((await readStreamBytes(r1.stream)).toString('utf8'), '456789');

    const r2 = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=-5' });
    assert.equal(r2.status, 206);
    assert.equal(r2.contentLength, 5);
    assert.equal((await readStreamBytes(r2.stream)).toString('utf8'), 'vwxyz');

    // 3. Unsatisfiable range -> 416 without retrying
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

    // 4. Multi-range header -> falls back to clean HTTP 200 full body (never mis-framed multipart/byteranges)
    const multi = await getStreamingDownload('dl-file-1', 1, { rangeHeader: 'bytes=0-3, 6-9' });
    assert.equal(multi.status, 200);
    assert.equal(multi.contentRange, undefined);
    assert.equal(multi.contentLength, content.byteLength);
    const multiBody = (await readStreamBytes(multi.stream)).toString('utf8');
    assert.equal(multiBody, content.toString('utf8'));
    assert.ok(!multiBody.includes('multipart/byteranges'));

    // Also verify end-to-end through the HTTP download route
    const app = env.createApp();
    const routeRes = await app.request('/api/files/dl-file-1/download', {
      headers: { Range: 'bytes=0-3, 6-9' },
    });
    assert.equal(routeRes.status, 200);
    assert.equal(routeRes.headers.get('content-type'), 'text/plain');
    assert.equal(await routeRes.text(), content.toString('utf8'));

    // 5. Transient retry on 503, 429, 403 rateLimitExceeded, and socket drop before headers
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

    // 6. Non-rate-limit 403 fails fast without retrying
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

    // 7. AbortSignal cancels retry backoff immediately
    fakeDrive.addFault({
      method: 'GET',
      pathPrefix: `/drive/v3/files/${remote.id}`,
      once: true,
      status: 429,
      retryAfter: 30,
    });
    const ac = new AbortController();
    const startMs = Date.now();
    const abortTimer = setTimeout(() => ac.abort(new Error('client cancelled download')), 40);
    await assert.rejects(
      getStreamingDownload('dl-file-1', 1, { signal: ac.signal }),
      /client cancelled download/
    );
    clearTimeout(abortTimer);
    assert.ok(Date.now() - startMs < 1000, 'aborted download retry must settle immediately');
  });
});
