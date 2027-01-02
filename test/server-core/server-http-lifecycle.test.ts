import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { AuthCompletedEvent } from '../../src/shared/desktop.js';
import { readWriterLock } from '../../src/server/lock.js';
import { getPackageRootDir, resolveWriterLockPath } from '../../src/server/paths.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawHttpRequest(
  baseUrl: string,
  reqPath: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  } = {}
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: reqPath,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function* readNdjson(
  url: string,
  options: { method?: string; body?: string; timeoutMs?: number } = {}
): AsyncGenerator<Record<string, unknown>> {
  const req = http.request(url, {
    method: options.method ?? 'GET',
    headers: {
      'Accept-Encoding': 'gzip',
      ...(options.body && { 'Content-Type': 'application/json' }),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
  });
  let response: http.IncomingMessage | undefined;
  try {
    response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.once('response', resolve);
      req.on('error', reject);
      req.once('close', () => reject(new Error('Request closed before NDJSON response')));
      req.end(options.body);
    });
    assert.equal(response.statusCode, 200, `Unexpected HTTP status ${response.statusCode}`);
    assert.equal(response.headers['content-type'], 'application/x-ndjson; charset=utf-8', 'Expected NDJSON');
    assert.equal(response.headers['content-encoding'], undefined);
    let pending = '';
    let received = false;
    for await (const chunk of response.setEncoding('utf8')) {
      pending += chunk;
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        received = true;
        yield JSON.parse(line) as Record<string, unknown>;
      }
    }
    assert.ok(received, 'Response ended before the first NDJSON line');
    assert.equal(pending, '', 'Incomplete NDJSON line');
  } finally {
    response?.destroy();
    req.destroy();
  }
}

describe('S1-6: Tier 2 live HTTP streaming, compress bypass, static serving, and server lifecycle', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let resetDriveRuntimeStateForTests: () => void;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  const extraTempDirs: string[] = [];
  const spawnedChildren: ChildProcess[] = [];

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      },
    });

    const [driveMod, driveDebugMod] = await Promise.all([
      import('../../src/server/drive/index.js'),
      import('../../src/server/drive/debugState.js'),
    ]);
    resetDriveRuntimeStateForTests = driveDebugMod.resetDriveRuntimeStateForTests;
    authPool = driveMod.authPool;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
  });

  after(async () => {
    for (const child of spawnedChildren) {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    }
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
    for (const dir of extraTempDirs) {
      await removeTempDir(dir);
    }
  });

  async function seedAuthorizedAccount(accountId: string, email: string, liveUsage = 0) {
    const fakeAcc = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: liveUsage,
    });
    const creds = JSON.stringify({
      installed: {
        client_id: fakeAcc.clientId,
        client_secret: fakeAcc.clientSecret,
        redirect_uris: ['http://localhost'],
        access_token: fakeAcc.accessToken,
        refresh_token: fakeAcc.refreshToken,
        expiry_date: Date.now() + 3600_000,
      },
    });
    const imported = await authPool.importCredentials(`${accountId}.json`, creds, 1);
    assert.equal(imported.success, true);
    const id = imported.accountId!;
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, 1, ?, 0, ?, 'idle')`
      )
      .run(id, fakeAcc.email, fakeAcc.displayName, QUOTA_15GB, fakeAcc.rootFolderId);
    return { id, fakeAcc };
  }

  async function seedTransferSource(trashed = false) {
    const source = await seedAuthorizedAccount('source', 'source@example.com');
    const file = fakeDrive.seedFile(source.fakeAcc.email, {
      name: 'source.txt',
      parents: [source.fakeAcc.rootFolderId],
      content: 'payload',
      trashed,
    });
    env.sqlite.prepare(
      `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
       VALUES ('source-id', 1, '/source.txt', 'source.txt', 7, 'text/plain', ?, ?, ?)`
    ).run(source.id, file.id, Number(trashed));
    return { accountId: source.id, driveFileId: file.id };
  }

  async function waitForIdle(active: () => readonly unknown[]) {
    const deadline = Date.now() + 5000;
    while (active().length && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(active(), []);
  }

  it('limits downloads by pool and trash state for every supported identifier', async () => {
    const { driveFileId } = await seedTransferSource();
    const app = env.createApp({ enableHttpLogger: false });
    const paths = ['source-id', '/source.txt', driveFileId].map(
      (id) => `/api/files/${encodeURIComponent(id)}/download`
    );
    for (const path of paths) {
      const response = await app.request(`${path}?poolId=1`);
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), 'payload');
    }
    fakeDrive.clearRequests();
    for (const path of paths) {
      assert.equal((await app.request(`${path}?poolId=2`)).status, 404, path);
    }
    env.sqlite.prepare("UPDATE files SET is_trashed = 1 WHERE id = 'source-id'").run();
    for (const path of paths) {
      assert.equal((await app.request(`${path}?poolId=1`)).status, 404, path);
    }
    assert.deepEqual(fakeDrive.getRequests({ method: 'GET', pathPrefix: '/drive/v3/files/' }), []);
  });

  it('rolls back a share pool switch when live quota invalidates the planned placement', async () => {
    await seedTransferSource();
    const target = await seedAuthorizedAccount('donor', 'donor@example.com', QUOTA_15GB);
    const root = fakeDrive.seedFolder(target.fakeAcc.email, {
      name: '_Tsubasa~ Pool 1',
      parents: [target.fakeAcc.rootFolderId],
      appProperties: { tsubasa_root: 'true', tsubasa_pool_id: '1' },
    });
    env.sqlite.prepare('UPDATE accounts SET root_folder_id = ? WHERE id = ?').run(root.id, target.id);
    const app = env.createApp({ enableHttpLogger: false });
    const response = await app.request('/api/share/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'file', id: 'source-id' }],
        selectedAccountIds: [target.id],
      }),
    });
    const result = await response.json() as { code: string };
    assert.equal(response.status, 503, JSON.stringify(result));
    assert.equal(result.code, 'TARGET_UNAVAILABLE');
    assert.equal(fakeDrive.getFile(root.id)?.name, '_Tsubasa~ Pool 1');
    assert.deepEqual(
      env.sqlite.prepare('SELECT pool_id, quota_used_bytes FROM accounts WHERE id = ?').get(target.id),
      { pool_id: 1, quota_used_bytes: QUOTA_15GB }
    );
    assert.equal(fakeDrive.getRequests().some((request) => request.path.endsWith('/copy')), false);
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
  });

  it('cancels rebalance during trash propagation without deleting the source or losing transfer accounting', async () => {
    const source = await seedTransferSource(true);
    const target = await seedAuthorizedAccount('target', 'target@example.com');
    const barrier = fakeDrive.addBarrier({
      method: 'PATCH',
      pathPrefix: '/drive/v3/files/',
      account: target.fakeAcc.email,
      once: true,
    });
    const app = env.createApp({ enableHttpLogger: false });
    const response = await app.request('/api/sync/rebalance/batch/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileIds: ['source-id'], targetAccountId: target.id }),
    });
    try {
      assert.equal(response.status, 200);
      assert.ok(response.body);
      await fakeDrive.waitForBarrierHit(barrier, 5000);
      await response.body.cancel();
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await waitForIdle(() => env.buildDebugState().drive.activeRebalanceAccounts);
    }
    assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
    assert.deepEqual(
      env.sqlite.prepare("SELECT account_id, drive_file_id FROM files WHERE id = 'source-id'").get(),
      { account_id: source.accountId, drive_file_id: source.driveFileId }
    );
    assert.ok(fakeDrive.getFile(source.driveFileId));
    assert.equal(fakeDrive.getState().files.some((file) => file.ownerEmail === target.fakeAcc.email), false);
    assert.deepEqual(env.sqlite.prepare('SELECT op_type FROM drive_outbox').all(), []);
    assert.deepEqual(
      env.sqlite.prepare("SELECT byte_count FROM transfer_logs WHERE account_id = ? AND transfer_type = 'upload'").all(target.id),
      [{ byte_count: 7 }]
    );
  });

  it('rejects pause for missing, persisted non-upload and live background jobs', async () => {
    const { startBackgroundJob } = await import('../../src/server/drive/index.js');
    const app = env.createApp({ enableHttpLogger: false });
    const pause = (id: string) => app.request(`/api/jobs/${id}/pause`, { method: 'POST' });
    const missing = await pause('missing-1');
    assert.equal(missing.status, 404);
    const missingBody = await missing.json() as { error: string; code: string };
    assert.equal(missingBody.code, 'NOT_FOUND');
    assert.ok(missingBody.error.includes('missing-1'));
    env.sqlite.prepare("INSERT INTO transfer_jobs (id, kind, status) VALUES ('move-1', 'cross_pool_move', 'running')").run();
    const live = startBackgroundJob('oauth_cold_sync', 'account', async () => {});
    for (const { id, kind } of [live, { id: 'move-1', kind: 'cross_pool_move' }]) {
      const result = await pause(id);
      assert.equal(result.status, 409);
      const body = await result.json() as { error: string; code: string };
      assert.equal(body.code, 'JOB_NOT_PAUSABLE');
      assert.ok(body.error.includes(id));
      assert.ok(body.error.includes(kind));
    }
  });

  it('requires a probe before more chunks and cancels a paused upload without reviving it', async () => {
    const { id } = await seedAuthorizedAccount('pause', 'pause@example.com');
    const app = env.createApp({ enableHttpLogger: false });
    const totalBytes = 6 * 1024 * 1024;
    const init = await app.request('/api/transfers/upload', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ virtualPath: '/pause.bin', sizeBytes: totalBytes, targetAccountId: id }),
    });
    assert.equal(init.status, 201);
    const { jobId } = await init.json() as { jobId: string };
    const jobs = `/api/jobs/${jobId}`;
    const transfer = `/api/transfers/${jobId}`;
    const pause = () => app.request(`${jobs}/pause`, { method: 'POST' });
    const put = () => app.request(`${transfer}/chunk`, {
      method: 'PUT', body: Buffer.alloc(262144), headers: { 'Content-Range': `bytes 0-262143/${totalBytes}` },
    });
    assert.equal((await put()).status, 200);
    const paused = await pause();
    assert.equal(paused.status, 200);
    assert.deepEqual(await paused.json(), {
      jobId, status: 'paused', offsetBytes: 262144, totalBytes, pauseReason: 'USER_PAUSED',
    });
    assert.equal((await put()).status, 409);
    const cancel = await app.request(`${jobs}/cancel`, { method: 'POST' });
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { jobId, status: 'cancelled' });
    assert.equal(fakeDrive.getRequests({ method: 'DELETE', pathPrefix: '/upload/drive/v3/files' }).length, 1);
    assert.equal(fakeDrive.getState().uploadSessions[0].status, 'cancelled');
    assert.deepEqual(env.sqlite.prepare(
      `SELECT j.status, j.pause_reason, i.status AS itemStatus FROM transfer_jobs j
       JOIN transfer_job_items i ON i.job_id = j.id WHERE j.id = ?`
    ).get(jobId), { status: 'cancelled', pause_reason: null, itemStatus: 'cancelled' });
    assert.equal((await app.request(`${transfer}/probe`)).status, 409);
    assert.equal((await put()).status, 409);
    const again = await pause();
    assert.equal(again.status, 409);
    const rejection = await again.json() as { error: string; code: string };
    assert.equal(rejection.code, 'JOB_NOT_ACTIVE');
    assert.ok(rejection.error.includes(jobId));
    assert.match(rejection.error, /\bcancelled\b/i);
  });

  it('rejects resume before queueing when source credentials disappear', async () => {
    env.sqlite.prepare(
      `INSERT INTO transfer_jobs (id, kind, status, pool_id, total_items, metadata_json)
       VALUES ('retry-import', 'import_drive', 'paused', 1, 1, ?)`
    ).run(JSON.stringify({
      sourceAuthPath: path.join(env.homeDir, 'missing.json'),
      sourceFolderId: 'root',
      homeDir: env.homeDir,
      sourceScopeMode: 'drive',
      noBrowser: true,
    }));
    env.sqlite.prepare(
      `INSERT INTO transfer_job_items (id, job_id, virtual_path, file_name)
       VALUES ('retry-item', 'retry-import', '/resume.txt', 'resume.txt')`
    ).run();
    const app = env.createApp({ enableHttpLogger: false });
    const response = await app.request('/api/jobs/retry-import/resume', { method: 'POST' });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'VALIDATION_ERROR');
    await waitForIdle(() => env.buildDebugState().drive.activeJobs.importDrive);
    const detail = await app.request('/api/jobs/retry-import');
    assert.equal(detail.status, 200);
    const { job, items } = await detail.json() as {
      job: { status: string; lastError: string };
      items: Array<{ status: string }>;
    };
    assert.equal(job.status, 'paused');
    assert.equal(job.lastError, null);
    assert.deepEqual(items.map((item) => item.status), ['pending']);
  });

  it('pauses orphans before revoking shares and continues past missing account credentials', async () => {
    const { recoverOrphanedTransferJobsOnStartup } = await import('../../src/server/drive/index.js');
    const { id, fakeAcc } = await seedAuthorizedAccount('recovery', 'recovery@example.com');
    const folder = fakeDrive.seedFolder(fakeAcc.email, { name: 'shared' });
    const permission = fakeDrive.grantPermission(fakeAcc.email, folder.id, {
      type: 'user', role: 'reader', emailAddress: 'recipient@example.com',
    });
    env.sqlite.prepare(
      `INSERT INTO transfer_jobs (id, kind, status, pool_id)
       VALUES ('orphan', 'cross_pool_move', 'running', 1), ('upload', 'upload', 'running', 1)`
    ).run();
    env.sqlite.prepare(
      `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
       VALUES ('orphan', 'missing', 'recipient', 'unresolved', 'no-credentials'),
              ('orphan', ?, 'recipient', ?, ?)`
    ).run(folder.id, permission.id, id);
    const barrier = fakeDrive.addBarrier({ method: 'DELETE', pathPrefix: `/drive/v3/files/${folder.id}/permissions/` });
    const recovery = recoverOrphanedTransferJobsOnStartup();
    const statuses = env.sqlite.prepare('SELECT id, status FROM transfer_jobs ORDER BY id');
    let result;
    try {
      await fakeDrive.waitForBarrierHit(barrier, 5000);
      assert.deepEqual(statuses.all(), [{ id: 'orphan', status: 'paused' }, { id: 'upload', status: 'paused' }]);
      env.sqlite.prepare("UPDATE transfer_jobs SET status = 'cancelled' WHERE id = 'upload'").run();
    } finally {
      fakeDrive.releaseBarrier(barrier);
      result = await recovery;
    }
    assert.deepEqual(result, { recoveredJobs: 2, revokedShares: 1, failedShareRevocations: 1 });
    assert.deepEqual(statuses.all(), [{ id: 'orphan', status: 'paused' }, { id: 'upload', status: 'cancelled' }]);
    assert.deepEqual(
      env.buildDebugState().drive.unrevokedTransferJobShares.map((share) => share.permissionId),
      ['unresolved']
    );
    assert.equal(fakeDrive.getFile(folder.id)?.permissions.some((p) => p.id === permission.id), false);
  });

  describe('compress() bypass for NDJSON streams and binary Range/ticket downloads', () => {
    it('closes the JSONL export snapshot for HEAD before later writes and WAL checkpoints', async () => {
      const server = await env.startServer({ enableCompress: true });
      try {
        const headRes = await rawHttpRequest(server.url, '/api/export?format=jsonl', {
          method: 'HEAD',
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.body.byteLength, 0);
        assert.equal(headRes.headers['content-type'], 'application/x-ndjson; charset=utf-8');
        assert.equal(headRes.headers['cache-control'], 'no-cache, no-transform');
        assert.equal(headRes.headers['content-encoding'], undefined);

        env.sqlite.prepare(
          `INSERT INTO folders (id, pool_id, virtual_path, name)
           VALUES ('1:/after-head', 1, '/after-head', 'after-head')`
        ).run();
        assert.deepEqual(env.sqlite.pragma('wal_checkpoint(TRUNCATE)'), [
          { busy: 0, log: 0, checkpointed: 0 },
        ]);

        const invalidHead = await rawHttpRequest(server.url, '/api/export?format=jsonl&pool=does-not-exist', {
          method: 'HEAD',
        });
        assert.equal(invalidHead.status, 404);
        assert.equal(invalidHead.body.byteLength, 0);
        assert.deepEqual(env.sqlite.pragma('wal_checkpoint(TRUNCATE)'), [
          { busy: 0, log: 0, checkpointed: 0 },
        ]);
      } finally {
        await server.close();
      }
    });

    it('rejects error statuses, non-NDJSON responses and streams that end without a line', async () => {
      const server = await env.startServer();
      try {
        const url = `${server.url}/api/export?format=jsonl`;
        await assert.rejects(readNdjson(`${url}&pool=missing`).next(), /Unexpected HTTP status 404/);
        await assert.rejects(readNdjson(`${server.url}/api/health`).next(), /Expected NDJSON/);
        await assert.rejects(readNdjson(url, { method: 'HEAD' }).next(), /ended before the first NDJSON line/);
      } finally {
        await server.close();
      }
    });

    it('rejects a dropped connection and times out while waiting for NDJSON headers', async () => {
      const pathPrefix = '/drive/v3/files';
      const url = `${fakeDrive.url}${pathPrefix}`;
      fakeDrive.addFault({ pathPrefix, abortSocket: 'beforeHeaders', once: true });
      await assert.rejects(readNdjson(url).next(), { code: 'ECONNRESET' });

      const barrier = fakeDrive.addBarrier({ pathPrefix });
      const fallback = setTimeout(() => fakeDrive.releaseBarrier(barrier), 5_000);
      try {
        await Promise.all([
          fakeDrive.waitForBarrierHit(barrier),
          assert.rejects(readNdjson(url, { timeoutMs: 500 }).next(), { code: 'ABORT_ERR' }),
        ]);
      } finally {
        clearTimeout(fallback);
        fakeDrive.releaseBarrier(barrier);
      }
    });

    it('streams JSONL metadata under gzip while the export still holds its WAL snapshot', async () => {
      const count = 4096;
      env.sqlite.prepare(
        `WITH RECURSIVE rows(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM rows WHERE i < ?)
         INSERT INTO folders (id, pool_id, virtual_path, name)
         SELECT '1:/' || i, 1, '/' || i, ? FROM rows`
      ).run(count, 'x'.repeat(2048));

      const server = await env.startServer({ enableCompress: true });
      try {
        let lines = 0;
        for await (const record of readNdjson(`${server.url}/api/export?format=jsonl&include=folders`)) {
          if (lines === 0) {
            assert.equal(record._type, 'meta');
            env.sqlite.prepare(
              "INSERT INTO folders (id, pool_id, virtual_path, name) VALUES ('1:/later', 1, '/later', 'later')"
            ).run();
            const [checkpoint] = env.sqlite.pragma('wal_checkpoint(PASSIVE)') as {
              log: number; checkpointed: number;
            }[];
            assert.ok(checkpoint.checkpointed < checkpoint.log, 'Export snapshot closed before metadata arrived');
          } else {
            assert.equal(record._type, 'folders');
            assert.notEqual(record.id, '1:/later');
          }
          lines++;
        }
        assert.equal(lines, count + 1);
        assert.deepEqual(env.sqlite.pragma('wal_checkpoint(TRUNCATE)'), [
          { busy: 0, log: 0, checkpointed: 0 },
        ]);
      } finally {
        await server.close();
      }
    });

    it('preserves Range 200/206/416 and ticket GET/HEAD headers under Accept-Encoding: gzip', async () => {
      const { id: accId, fakeAcc } = await seedAuthorizedAccount('dl-acc', 'dl@example.com');
      const payload = Buffer.from('0123456789ABCDEF');
      const remoteFile = fakeDrive.seedFile(fakeAcc.email, {
        name: 'sample.bin',
        parents: [fakeAcc.rootFolderId],
        content: payload,
      });

      env.sqlite
        .prepare(
          `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
           VALUES ('file-bin', 1, '/sample.bin', 'sample.bin', ?, 'application/octet-stream', ?, ?, ?, 0),
                  ('file-zero', 1, '/empty.bin', 'empty.bin', 0, 'application/octet-stream', NULL, ?, 'drv-zero', 0)`
        )
        .run(payload.byteLength, remoteFile.md5Override ?? null, accId, remoteFile.id, accId);

      const server = await env.startServer({ enableCompress: true });
      try {
        const zeroRes = await rawHttpRequest(server.url, '/api/files/file-zero/download', {
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(zeroRes.status, 200);
        assert.equal(zeroRes.headers['content-encoding'], undefined);
        assert.equal(zeroRes.headers['content-length'], '0');
        assert.equal(zeroRes.body.byteLength, 0);

        const fullRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(fullRes.status, 200);
        assert.equal(fullRes.headers['content-encoding'], undefined);
        assert.equal(fullRes.headers['content-length'], String(payload.byteLength));
        assert.deepEqual(fullRes.body, payload);

        const rangeRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=2-5' },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers['content-encoding'], undefined);
        assert.equal(rangeRes.headers['content-range'], `bytes 2-5/${payload.byteLength}`);
        assert.equal(rangeRes.headers['content-length'], '4');
        assert.equal(rangeRes.body.toString('utf8'), '2345');

        const badRangeRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=500-600' },
        });
        assert.equal(badRangeRes.status, 416);

        const ticketRes = await rawHttpRequest(server.url, '/api/items/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: [{ kind: 'file', id: 'file-bin' }], poolId: 1 }),
        });
        assert.equal(ticketRes.status, 200);
        const ticketBody = JSON.parse(ticketRes.body.toString('utf8')) as {
          ticket: string;
          contentLength: number;
        };

        const headRes = await rawHttpRequest(
          server.url,
          `/api/items/download/${encodeURIComponent(ticketBody.ticket)}`,
          { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } }
        );
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers['content-encoding'], undefined);
        assert.equal(headRes.headers['content-length'], String(ticketBody.contentLength));
        assert.equal(headRes.body.byteLength, 0);

        const zipRes = await rawHttpRequest(
          server.url,
          `/api/items/download/${encodeURIComponent(ticketBody.ticket)}`,
          { method: 'GET', headers: { 'Accept-Encoding': 'gzip' } }
        );
        assert.equal(zipRes.status, 200);
        assert.equal(zipRes.headers['content-encoding'], undefined);
        assert.equal(zipRes.headers['content-length'], String(ticketBody.contentLength));
        assert.equal(zipRes.body.byteLength, ticketBody.contentLength);
        assert.equal(zipRes.body.subarray(0, 4).toString('hex'), '504b0304');
      } finally {
        await server.close();
      }
    });

    it('delivers incremental NDJSON chunks on /api/sync/rebalance/batch/stream under gzip and releases reservations on mid-stream client abort', async () => {
      const { id: srcId, fakeAcc: srcFake } = await seedAuthorizedAccount('reb-src', 'reb-src@example.com');
      const { id: dstId } = await seedAuthorizedAccount('reb-dst', 'reb-dst@example.com');

      const f1 = fakeDrive.seedFile(srcFake.email, {
        name: 'one.txt',
        parents: [srcFake.rootFolderId],
        content: 'file-one',
      });
      const f2 = fakeDrive.seedFile(srcFake.email, {
        name: 'two.txt',
        parents: [srcFake.rootFolderId],
        content: 'file-two',
      });

      env.sqlite
        .prepare(
          `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
           VALUES ('rf-1', 1, '/one.txt', 'one.txt', 8, 'text/plain', ?, ?, 0),
                  ('rf-2', 1, '/two.txt', 'two.txt', 8, 'text/plain', ?, ?, 0)`
        )
        .run(srcId, f1.id, srcId, f2.id);

      const server = await env.startServer({ enableCompress: true });
      try {
        const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix: '/drive/v3/files/' });
        try {
          const stream = readNdjson(`${server.url}/api/sync/rebalance/batch/stream`, {
            method: 'POST',
            body: JSON.stringify({ fileIds: ['rf-1', 'rf-2'], targetAccountId: dstId }),
          });
          for await (const event of stream) {
            assert.equal(event.type, 'start');
            await fakeDrive.waitForBarrierHit(barrier, 5_000);
            assert.equal(env.buildDebugState().serverCore.inFlightAccountReservations[dstId], 16);
            break;
          }
        } finally {
          fakeDrive.releaseBarrier(barrier);
          await waitForIdle(() => env.buildDebugState().drive.activeRebalanceAccounts);
        }
        assert.deepEqual(env.buildDebugState().serverCore.inFlightAccountReservations, {});
      } finally {
        await server.close();
      }
    });
  });

  describe('static SPA serving, cache headers, HEAD, and path traversal rejection', () => {
    it('picks up a late LAN web build without replacing the dev workspace root', async () => {
      const lanStaticDir = path.join(env.homeDir, '.build', 'lan-web');
      const server = await env.startServer({ lanStaticDir });
      const status = async () => (await fetch(server.url + '/api/lan/status')).json();
      try {
        const health = await fetch(server.url + '/api/health');
        assert.equal((await health.json()).lanFrontend, 'dev');
        const fallback = fs.existsSync(path.join(getPackageRootDir(), 'dist', 'index.html'));
        assert.equal((await status()).lanAvailable, fallback);
        assert.equal((await status()).enabled, false);
        assert.equal((await rawHttpRequest(server.url, '/lan')).status, fallback ? 200 : 404);
        fs.mkdirSync(path.join(lanStaticDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(lanStaticDir, 'index.html'), 'LAN control');
        fs.writeFileSync(path.join(lanStaticDir, 'assets', 'stylex.css'), 'body {}');
        fs.writeFileSync(path.join(lanStaticDir, 'favicon.svg'), '<svg/>');
        assert.equal((await (await fetch(server.url + '/api/health')).json()).lanFrontend, 'dev');
        assert.equal((await status()).lanAvailable, true);
        const enable = await rawHttpRequest(server.url, '/api/lan/config', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":true}',
        });
        assert.equal(enable.status, 200);
        assert.equal((await status()).enabled, true);
        for (const [route, content] of [
          ['/lan', 'LAN control'], ['/lan/', 'LAN control'], ['/assets/stylex.css', 'body {}'], ['/favicon.svg', '<svg/>'],
        ]) {
          const response = await rawHttpRequest(server.url, route);
          assert.equal(response.status, 200);
          assert.equal(response.headers['cache-control'], 'no-cache');
          assert.equal(response.body.toString(), content);
          const head = await rawHttpRequest(server.url, route, { method: 'HEAD' });
          assert.equal(head.status, 200);
          assert.equal(head.body.length, 0);
        }
        for (const route of ['/', '/index.html', '/server/index.js', '/assets/missing.css']) {
          assert.equal((await rawHttpRequest(server.url, route)).status, 404);
        }
      } finally {
        await server.close();
      }
    });

    it('resolves lanFrontend dynamically for default dist fallback and explicit staticDir without dist fallback', async () => {
      const hasDist = fs.existsSync(path.join(getPackageRootDir(), 'dist', 'index.html'));
      const defaultServer = await env.startServer();
      try {
        const health = await (await fetch(defaultServer.url + '/api/health')).json() as { lanFrontend: string };
        const status = await (await fetch(defaultServer.url + '/api/lan/status')).json() as { lanAvailable: boolean };
        assert.equal(health.lanFrontend, hasDist ? 'static' : 'none');
        assert.equal(status.lanAvailable, hasDist);
      } finally {
        await defaultServer.close();
      }

      const emptyStaticDir = path.join(env.homeDir, 'missing-static');
      fs.mkdirSync(emptyStaticDir, { recursive: true });
      const explicitServer = await env.startServer({ staticDir: emptyStaticDir });
      try {
        const beforeHealth = await (await fetch(explicitServer.url + '/api/health')).json() as { lanFrontend: string };
        const beforeStatus = await (await fetch(explicitServer.url + '/api/lan/status')).json() as { lanAvailable: boolean };
        assert.equal(beforeHealth.lanFrontend, 'none');
        assert.equal(beforeStatus.lanAvailable, false);
        assert.equal((await rawHttpRequest(explicitServer.url, '/')).status, 404);
        assert.equal((await rawHttpRequest(explicitServer.url, '/lan')).status, 404);

        fs.writeFileSync(path.join(emptyStaticDir, 'index.html'), '<!doctype html><title>Ready</title>');
        const afterHealth = await (await fetch(explicitServer.url + '/api/health')).json() as { lanFrontend: string };
        const afterStatus = await (await fetch(explicitServer.url + '/api/lan/status')).json() as { lanAvailable: boolean };
        assert.equal(afterHealth.lanFrontend, 'static');
        assert.equal(afterStatus.lanAvailable, true);
        assert.equal((await rawHttpRequest(explicitServer.url, '/')).status, 200);
      } finally {
        await explicitServer.close();
      }
    });

    it('serves SPA fallback, immutable /assets/*, 404 on missing assets and /api/*, empty HEAD, and blocks traversal', async () => {
      const staticRoot = createTempHomeDir('tsubasa-static-');
      extraTempDirs.push(staticRoot);
      const staticDir = path.join(staticRoot, 'dist');
      fs.mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(staticRoot, 'secret.txt'), 'TOP_SECRET', 'utf8');
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>', 'utf8');
      fs.writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

      const server = await env.startServer({ staticDir, enableCompress: false });
      try {
        const spaRes = await rawHttpRequest(server.url, '/pools/archive/files');
        assert.equal(spaRes.status, 200);
        assert.equal(spaRes.headers['cache-control'], 'no-cache');
        assert.ok(spaRes.body.toString('utf8').includes('SPA'));

        const assetRes = await rawHttpRequest(server.url, '/assets/app.js');
        assert.equal(assetRes.status, 200);
        assert.equal(assetRes.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(assetRes.body.toString('utf8'), 'console.log("ok");');

        const missingAsset = await rawHttpRequest(server.url, '/assets/missing.js');
        assert.equal(missingAsset.status, 404);

        const api404 = await rawHttpRequest(server.url, '/api/nonexistent-endpoint');
        assert.equal(api404.status, 404);

        const headAsset = await rawHttpRequest(server.url, '/assets/app.js', { method: 'HEAD' });
        assert.equal(headAsset.status, 200);
        assert.equal(headAsset.body.byteLength, 0);
        assert.equal(headAsset.headers['content-length'], String(Buffer.byteLength('console.log("ok");')));

        for (const normalizedTraversal of ['/../secret.txt', '/%2e%2e/secret.txt']) {
          const res = await rawHttpRequest(server.url, normalizedTraversal);
          assert.equal(res.body.toString('utf8').includes('TOP_SECRET'), false);
        }

        for (const attackPath of ['/%2e%2e%2fsecret.txt', '/%5c..%5csecret.txt', '/assets/%00.js']) {
          const res = await rawHttpRequest(server.url, attackPath);
          assert.ok(res.status === 404 || res.status === 400, `Expected 404/400 for ${attackPath}, got ${res.status}`);
          assert.equal(res.body.toString('utf8').includes('TOP_SECRET'), false);
        }
      } finally {
        await server.close();
      }
    });
  });

  describe('server lifecycle: ephemeral fallback, writer.lock port, and standalone IPC', () => {
    it('reopens transfer admission when a server restarts in the same process', async () => {
      const { isTransferAdmissionClosed } = await import('../../src/server/drive/index.js');
      const first = await env.startServer();
      try {
        assert.equal(isTransferAdmissionClosed(), false);
      } finally {
        await first.close();
      }
      assert.equal(isTransferAdmissionClosed(), true);
      const second = await env.startServer();
      try {
        assert.equal(isTransferAdmissionClosed(), false);
        const response = await fetch(`${second.url}/api/transfers/source-auth/start`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, 'VALIDATION_ERROR');
      } finally {
        await second.close();
      }
    });

    it('reopens standalone writer admission through the local recovery bridge', async () => {
      const { recoverOrphanedJobsForLocalCli, quiesceActiveJobsForShutdown,
        closeSourceAuthSessionsForLocalCli } = await import('../../src/server/app.js');
      const { isTransferAdmissionClosed } = await import('../../src/server/drive/index.js');
      await quiesceActiveJobsForShutdown(0);
      assert.equal(isTransferAdmissionClosed(), true);
      await recoverOrphanedJobsForLocalCli();
      assert.equal(isTransferAdmissionClosed(), false);
      closeSourceAuthSessionsForLocalCli();
    });

    it('settles an active import checkpoint before releasing server writer ownership', async () => {
      const { getSourceTokenPath, getSourceTokenCacheKey, startImportDrive } = await import('../../src/server/drive/index.js');
      const source = fakeDrive.addAccount({ accountId: 'shutdown-source', email: 'shutdown-source@example.com' });
      const sourceAuthPath = path.join(env.homeDir, 'shutdown-source.json');
      fs.writeFileSync(sourceAuthPath, JSON.stringify({ installed: { client_id: source.clientId, client_secret: source.clientSecret } }));
      const tokenPath = getSourceTokenPath(source.clientId, 'drive', env.homeDir);
      fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
      fs.writeFileSync(tokenPath, JSON.stringify({ cacheKey: getSourceTokenCacheKey(source.clientId, 'drive'),
        clientId: source.clientId, scopeMode: 'drive', email: source.email,
        tokens: { access_token: source.accessToken, refresh_token: source.refreshToken, expiry_date: Date.now() + 3600_000 } }));
      const folder = fakeDrive.seedFolder(source.email, { name: 'shutdown', parents: [source.rootFolderId] });
      const barrier = fakeDrive.addBarrier({ method: 'GET', pathPrefix: '/drive/v3/files', account: source.email, once: true });
      const server = await env.startServer();
      try {
        const started = await startImportDrive({ folderIdOrUrl: folder.id, sourceAuthPath,
          homeDir: env.homeDir, destPath: '/shutdown', wait: false, interactive: false });
        await fakeDrive.waitForBarrierHit(barrier, 5_000);
        const closing = server.close();
        assert.ok(readWriterLock(resolveWriterLockPath(env.homeDir)));
        await closing;
        assert.equal(readWriterLock(resolveWriterLockPath(env.homeDir)), null);
        const row = env.sqlite.prepare('SELECT status, pause_reason AS pauseReason FROM transfer_jobs WHERE id = ?')
          .get(started.jobId);
        assert.deepEqual(row, { status: 'paused', pauseReason: 'SERVER_SHUTDOWN' });
        assert.deepEqual(env.buildDebugState().drive.activeJobs.importDrive, []);
      } finally {
        fakeDrive.releaseBarrier(barrier);
        await server.close();
      }
    });

    it('dispatches desktop controls only to live native streams and closes them on deletion and shutdown', async () => {
      const staticDir = path.join(env.homeDir, 'desktop-web');
      fs.mkdirSync(staticDir);
      fs.writeFileSync(path.join(staticDir, 'index.html'), 'desktop');
      const server = await env.startServer({ staticDir });
      const session = '/api/lan/desktop-session';
      const events = session + '/events';
      const open = '/api/lan/open-window';
      const requestOpen = async () => {
        const result = await rawHttpRequest(server.url, open, { method: 'POST' });
        assert.equal(result.status, 200);
        return JSON.parse(result.body.toString()).opened;
      };
      const subscribe = async () => {
        const enrolled = await rawHttpRequest(server.url, session, {
          method: 'POST',
          headers: { 'Sec-Tsubasa-Electron': '1', 'Content-Type': 'application/json' },
          body: '{"visible":false}',
        });
        assert.equal(enrolled.status, 200);
        const headers = { 'x-tsubasa-electron-proof': JSON.parse(enrolled.body.toString()).proof };
        const head = await rawHttpRequest(server.url, events, { method: 'HEAD', headers });
        assert.equal(head.status, 405);
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
          http.get(server.url + events, {
            signal: AbortSignal.timeout(5_000), headers: { ...headers, 'Accept-Encoding': 'gzip' },
          }, resolve).on('error', reject);
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['content-type'], 'text/event-stream; charset=utf-8');
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.equal(response.headers['content-encoding'], undefined);
        const lines = createInterface({ input: response })[Symbol.asyncIterator]();
        const readEvent = async (event: string) => {
          assert.equal((await lines.next()).value, 'event: ' + event);
          const data = (await lines.next()).value;
          assert.match(data, /^data: /);
          assert.equal((await lines.next()).value, '');
          return JSON.parse(data.slice(6));
        };
        assert.deepEqual(await readEvent('ready'), {});
        assert.deepEqual(await readEvent('message'), { type: 'lan-status', enabled: false, lanAvailable: true });
        return { headers, lines, response, readEvent };
      };
      try {
        for (const rejected of [
          await rawHttpRequest(server.url, events),
          await rawHttpRequest(server.url, events, { headers: { 'x-tsubasa-electron-proof': 'invalid' } }),
          await rawHttpRequest(server.url, open, { method: 'POST', headers: { 'Sec-Fetch-Mode': 'cors' } }),
        ]) {
          assert.equal(rejected.status, 403);
          assert.equal(JSON.parse(rejected.body.toString()).code, 'INVALID_ELECTRON_PROOF');
        }
        assert.equal(await requestOpen(), false);
        const first = await subscribe();
        assert.equal(await requestOpen(), true);
        assert.deepEqual(await first.readEvent('message'), { type: 'open-lan-window' });
        for (const enabled of [true, false]) {
          const config = await rawHttpRequest(server.url, '/api/lan/config', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
          });
          assert.equal(config.status, 200);
          assert.deepEqual(await first.readEvent('message'), { type: 'lan-status', enabled, lanAvailable: true });
        }
        const second = await subscribe();
        const removed = await rawHttpRequest(server.url, session, { method: 'DELETE', headers: first.headers });
        assert.equal(removed.status, 200);
        assert.equal((await first.lines.next()).done, true);
        assert.equal(await requestOpen(), true);
        assert.deepEqual(await second.readEvent('message'), { type: 'open-lan-window' });
        second.response.destroy();
        const deadline = Date.now() + 2000;
        while (await requestOpen()) assert.ok(Date.now() < deadline, 'Disconnected subscriber was retained');
        const third = await subscribe();
        await server.close();
        assert.equal((await third.lines.next()).done, true);
        assert.equal(third.response.complete, true);
      } finally {
        await server.close();
      }
    });

    it('falls back to an ephemeral port on EADDRINUSE and records bound port in writer.lock', async () => {
      const blocker = net.createServer();
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
      const occupiedPort = (blocker.address() as net.AddressInfo).port;

      try {
        const server = await env.startServer({
          port: occupiedPort,
          fallbackToEphemeralPort: true,
        });
        try {
          assert.notEqual(server.port, occupiedPort);
          const lock = readWriterLock(resolveWriterLockPath(env.homeDir));
          assert.ok(lock);
          assert.equal(lock.port, server.port);
        } finally {
          await server.close();
        }
      } finally {
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
      }
    });

    it('emits tsubasa-server-ready, tsubasa-auth-completed (with seq), and closes SQLite + writer.lock on tsubasa-server-shutdown IPC', async () => {
      const childHome = createTempHomeDir('tsubasa-ipc-');
      extraTempDirs.push(childHome);

      const fakeAcc = fakeDrive.addAccount({
        accountId: 'ipc-acc',
        email: 'ipc@example.com',
        quotaLimitBytes: QUOTA_15GB,
      });
      fakeDrive.issueAuthCode('test-oauth-code', {
        email: fakeAcc.email,
        clientId: fakeAcc.clientId,
        accessToken: fakeAcc.accessToken,
        refreshToken: fakeAcc.refreshToken,
      });

      const oauthsDir = path.join(childHome, '.oauths');
      fs.mkdirSync(oauthsDir, { recursive: true });
      fs.writeFileSync(
        path.join(oauthsDir, 'ipc-acc.json'),
        JSON.stringify({
          installed: {
            client_id: fakeAcc.clientId,
            client_secret: fakeAcc.clientSecret,
            redirect_uris: ['http://localhost'],
          },
        }),
        'utf8'
      );

      const repoRoot = getPackageRootDir();
      const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const serverEntry = path.join(repoRoot, 'src', 'server', 'index.ts');
      const lanStaticDir = path.join(childHome, 'lan-web');
      fs.mkdirSync(lanStaticDir);
      fs.writeFileSync(path.join(lanStaticDir, 'index.html'), 'standalone LAN');
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TSUBASA_HOME: childHome,
        TSUBASA_SERVE_STATIC: '0',
        TSUBASA_LAN_STATIC_DIR: lanStaticDir,
        PORT: '0',
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      };
      delete childEnv.TSUBASA_DB_PATH;

      const child = spawn(process.execPath, [tsxCli, serverEntry, '--lan'], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: childEnv,
      });
      spawnedChildren.push(child);

      let stderrOutput = '';
      child.stderr?.on('data', (d: Buffer) => {
        stderrOutput += d.toString('utf8');
      });

      const waitForIpc = (type: string, timeoutMs = 25_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const cleanupListeners = () => {
            clearTimeout(timer);
            child.off('message', onMsg);
            child.off('exit', onEarlyExit);
          };
          const timer = setTimeout(() => {
            cleanupListeners();
            reject(new Error(`Timed out waiting for IPC '${type}'. stderr=${stderrOutput}`));
          }, timeoutMs);
          const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
            cleanupListeners();
            reject(
              new Error(
                `Child exited before IPC '${type}' (code=${String(code)}, signal=${String(signal)}). stderr=${stderrOutput}`
              )
            );
          };
          const onMsg = (msg: unknown) => {
            if (msg && typeof msg === 'object') {
              const rec = msg as Record<string, unknown>;
              if (rec.type === type) {
                cleanupListeners();
                resolve(rec);
              }
            }
          };
          child.on('message', onMsg);
          child.once('exit', onEarlyExit);
        });

      const ready = await waitForIpc('tsubasa-server-ready');
      const childUrl = String(ready.url);
      assert.ok(Number(ready.port) > 0);
      assert.ok(fs.existsSync(resolveWriterLockPath(childHome)));
      assert.equal((await (await fetch(childUrl + '/api/lan/status')).json()).enabled, true);
      assert.equal((await rawHttpRequest(childUrl, '/lan')).body.toString(), 'standalone LAN');

      const authUrlRes = await rawHttpRequest(childUrl, '/api/accounts/auth-url/ipc-acc');
      assert.equal(authUrlRes.status, 200);
      const authUrlPayload = JSON.parse(authUrlRes.body.toString('utf8')) as { url: string };
      const issuedState = new URL(authUrlPayload.url).searchParams.get('state');
      assert.ok(issuedState);

      const authCompletedPromise = waitForIpc('tsubasa-auth-completed');
      const cbRes = await rawHttpRequest(
        childUrl,
        `/api/auth/callback?code=test-oauth-code&state=${encodeURIComponent(issuedState)}`
      );
      assert.equal(cbRes.status, 302);

      const authMsg = await authCompletedPromise;
      const authPayload = authMsg.payload as AuthCompletedEvent;
      assert.ok(cbRes.headers.location);
      const redirect = new URL(cbRes.headers.location).searchParams;
      assert.ok(authPayload.authGeneration.length > 0);
      assert.equal(redirect.get('authGeneration'), authPayload.authGeneration);
      assert.equal(redirect.get('authSeq'), String(authPayload.seq));
      assert.equal(authPayload.seq, 1);
      assert.equal(authPayload.account, fakeAcc.email);
      assert.equal(authPayload.poolId, 1);

      const claimRes = await rawHttpRequest(childUrl, '/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'desktop-web-attached', ownerKind: 'browser' }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody = JSON.parse(claimRes.body.toString('utf8')) as {
        authGeneration: string;
        lastAuthCompleted: AuthCompletedEvent | null;
      };
      assert.equal(claimBody.authGeneration, authPayload.authGeneration);
      assert.deepEqual(claimBody.lastAuthCompleted, {
        authGeneration: authPayload.authGeneration,
        seq: 1,
        account: fakeAcc.email,
        poolId: 1,
        conflicts: 0,
      });

      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.send({ type: 'tsubasa-server-shutdown' });
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(resolveWriterLockPath(childHome)), false);
    });
  });

  describe('Job metadata redaction and direct upload abort mapping', () => {
    it('redacts driveSessionUri, sourceAuthPath, and homeDir while preserving localPath for local callers', async () => {
      const { getPersistedTransferJobDetails } = await import('../../src/server/storage/transferJobs.js');
      const app = env.createApp({ enableHttpLogger: false });

      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, total_items, metadata_json)
           VALUES ('redact-upload', 'upload', 'paused', 1, 1, ?)`
        )
        .run(
          JSON.stringify({
            fileId: 'file-1',
            virtualPath: '/docs/report.pdf',
            localPath: 'C:/Users/alice/report.pdf',
            driveSessionUri: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=secret-token',
            sourceAuthPath: 'C:/Users/alice/oauth.json',
            homeDir: 'C:/Users/alice/.tsubasa',
          })
        );
      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_items (id, job_id, status, local_path, virtual_path, file_name)
           VALUES ('redact-item', 'redact-upload', 'paused', 'C:/Users/alice/report.pdf', '/docs/report.pdf', 'report.pdf')`
        )
        .run();

      const listRes = await app.request('/api/jobs?kind=upload');
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { jobs: Array<{ id: string; metadata: Record<string, unknown> | null }> };
      const listed = listBody.jobs.find((job) => job.id === 'redact-upload');
      assert.ok(listed?.metadata);
      assert.equal('driveSessionUri' in listed.metadata, false);
      assert.equal('sourceAuthPath' in listed.metadata, false);
      assert.equal('homeDir' in listed.metadata, false);
      assert.equal(listed.metadata.localPath, 'C:/Users/alice/report.pdf');
      assert.equal(listed.metadata.virtualPath, '/docs/report.pdf');

      const detailRes = await app.request('/api/jobs/redact-upload');
      assert.equal(detailRes.status, 200);
      const detailBody = (await detailRes.json()) as {
        job: { metadata: Record<string, unknown> | null };
        items: Array<{ localPath: string | null }>;
      };
      assert.ok(detailBody.job.metadata);
      assert.equal('driveSessionUri' in detailBody.job.metadata, false);
      assert.equal(detailBody.job.metadata.localPath, 'C:/Users/alice/report.pdf');
      assert.equal(detailBody.items[0]?.localPath, 'C:/Users/alice/report.pdf');

      const remoteDetails = getPersistedTransferJobDetails('redact-upload', {
        itemsLimit: 50,
        itemsOffset: 0,
        redactLocalPaths: true,
      });
      assert.ok(remoteDetails?.job.metadata);
      assert.equal('localPath' in remoteDetails.job.metadata, false);
      assert.equal('driveSessionUri' in remoteDetails.job.metadata, false);
      assert.equal(remoteDetails.job.metadata.virtualPath, '/docs/report.pdf');
      assert.equal(remoteDetails.items[0]?.localPath, null);
    });

    it('maps aborted direct small uploads to HTTP 499 cleanly', async () => {
      const { id } = await seedAuthorizedAccount('abort-small', 'abort-small@example.com');
      const app = env.createApp({ enableHttpLogger: false });
      const barrier = fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: '/upload/drive/v3/files',
      });
      const ac = new AbortController();
      const uploadPromise = app.request(
        `/api/files/upload?virtualPath=${encodeURIComponent('/abort-small.bin')}&sizeBytes=32&accountId=${encodeURIComponent(id)}`,
        {
          method: 'POST',
          body: Buffer.alloc(32, 7),
          signal: ac.signal,
        }
      );

      try {
        await fakeDrive.waitForBarrierHit(barrier, 5000);
        ac.abort(new Error('client aborted'));
        fakeDrive.releaseBarrier(barrier);
        const res = await uploadPromise;
        assert.equal(res.status, 499);
        const body = (await res.json()) as { code: string };
        assert.equal(body.code, 'UPLOAD_ABORTED');
      } finally {
        fakeDrive.releaseBarrier(barrier);
      }
    });

    it('binds ownerInstanceId on POST /api/jobs/:id/resume so lease release pauses resumed uploads', async () => {
      const { id } = await seedAuthorizedAccount('resume-owner', 'resume-owner@example.com');
      const { TSUBASA_INSTANCE_HEADER } = await import('../../src/shared/lanAccess.js');
      const { getActiveUploadCountForInstance } = await import('../../src/server/drive/index.js');
      const app = env.createApp({ enableHttpLogger: false });
      const instanceId = 'resume-owner-tab-1';

      const claim = await app.request('/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId, ownerKind: 'browser' }),
      });
      assert.equal(claim.status, 200);

      const init = await app.request('/api/transfers/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [TSUBASA_INSTANCE_HEADER]: instanceId,
        },
        body: JSON.stringify({
          virtualPath: '/resume-owned.bin',
          sizeBytes: 6 * 1024 * 1024,
          targetAccountId: id,
        }),
      });
      assert.equal(init.status, 201);
      const { jobId } = (await init.json()) as { jobId: string };

      const paused = await app.request(`/api/jobs/${jobId}/pause`, { method: 'POST' });
      assert.equal(paused.status, 200);
      assert.equal(getActiveUploadCountForInstance(instanceId), 0);

      const resumed = await app.request(`/api/jobs/${jobId}/resume`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [TSUBASA_INSTANCE_HEADER]: instanceId,
        },
        body: JSON.stringify({ sizeBytes: 6 * 1024 * 1024 }),
      });
      assert.equal(resumed.status, 200);
      assert.equal(getActiveUploadCountForInstance(instanceId), 1);

      const released = await app.request('/api/instance/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId }),
      });
      assert.equal(released.status, 200);
      assert.equal(getActiveUploadCountForInstance(instanceId), 0);

      const row = env.sqlite
        .prepare('SELECT status, pause_reason FROM transfer_jobs WHERE id = ?')
        .get(jobId) as { status: string; pause_reason: string | null };
      assert.deepEqual(row, { status: 'paused', pause_reason: 'INSTANCE_RELEASED' });
    });

    async function createPairedRemoteSession(instanceId: string) {
      const { LanAccess } = await import('../../src/server/lan.js');
      const { TSUBASA_INSTANCE_HEADER } = await import('../../src/shared/lanAccess.js');
      const lan = new LanAccess(async () => ({ port: 28300, close() {} }));
      await lan.configure(true, async () => {});
      const { code } = lan.issueCode();
      const app = env.createApp({ enableHttpLogger: false, lan });
      const remoteEnv = {
        incoming: {
          socket: {
            remoteAddress: '192.168.1.50',
            localAddress: '192.168.1.10',
            localPort: 28300,
          },
        },
      };
      const origin = 'http://192.168.1.10:28300';

      const pairRes = await app.fetch(
        new Request(`${origin}/api/lan/pair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
          },
          body: JSON.stringify({ code }),
        }),
        remoteEnv
      );
      assert.equal(pairRes.status, 200);
      const cookie = pairRes.headers.get('set-cookie')?.split(';', 1)[0];
      assert.ok(cookie);

      const claimRes = await app.fetch(
        new Request(`${origin}/api/instance/claim`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
            Cookie: cookie,
          },
          body: JSON.stringify({ instanceId, ownerKind: 'browser' }),
        }),
        remoteEnv
      );
      assert.equal(claimRes.status, 200);

      const remoteFetch = (reqPath: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set('Origin', origin);
        headers.set('Cookie', cookie);
        if (!headers.has(TSUBASA_INSTANCE_HEADER)) {
          headers.set(TSUBASA_INSTANCE_HEADER, instanceId);
        }
        return app.fetch(new Request(`${origin}${reqPath}`, { ...init, headers }), remoteEnv);
      };

      return { app, lan, remoteFetch };
    }

    it('rejects remote POST /api/jobs/:id/resume and /cancel for import_drive jobs with 403 LOOPBACK_ONLY while preserving local cancel', async () => {
      const remote = await createPairedRemoteSession('mobile-import-guard-test');
      try {
        env.sqlite
          .prepare(
            `INSERT INTO transfer_jobs (id, kind, status, pool_id, total_items, metadata_json)
             VALUES ('remote-import', 'import_drive', 'paused', 1, 1, ?)`
          )
          .run(JSON.stringify({ sourceAuthPath: path.join(env.homeDir, 'missing.json') }));
        env.sqlite
          .prepare(
            `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
             VALUES ('remote-import', 'ext-folder-1', 'target-acc', 'perm-1', NULL)`
          )
          .run();

        const resumeRes = await remote.remoteFetch('/api/jobs/remote-import/resume', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(resumeRes.status, 403);
        assert.equal(((await resumeRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');

        const cancelRes = await remote.remoteFetch('/api/jobs/remote-import/cancel', {
          method: 'POST',
        });
        assert.equal(cancelRes.status, 403);
        assert.equal(((await cancelRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');

        const remoteHealth = await remote.remoteFetch('/api/health');
        assert.equal(remoteHealth.status, 403);
        assert.equal(((await remoteHealth.json()) as { code: string }).code, 'LOOPBACK_ONLY');

        const localHealth = await remote.app.request('/api/health');
        assert.equal(localHealth.status, 200);
        const healthBody = (await localHealth.json()) as {
          runtime: {
            pid: number;
            startedAt: string;
            uptimeSeconds: number;
            nodeVersion: string;
            entrypoint: string | null;
          };
        };
        assert.equal(healthBody.runtime.pid, process.pid);
        assert.ok(Number.isFinite(Date.parse(healthBody.runtime.startedAt)));
        assert.ok(Number.isInteger(healthBody.runtime.uptimeSeconds) && healthBody.runtime.uptimeSeconds >= 0);
        assert.equal(healthBody.runtime.nodeVersion, process.version);
        const entrypoint = healthBody.runtime.entrypoint;
        assert.ok(typeof entrypoint === 'string');
        assert.ok(entrypoint.length > 0);
        assert.ok(!path.isAbsolute(entrypoint));
        assert.ok(!entrypoint.includes('\\'));
        assert.ok(!entrypoint.startsWith('..'));

        assert.deepEqual(
          env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get('remote-import'),
          { status: 'paused' }
        );
        assert.deepEqual(
          env.sqlite
            .prepare('SELECT revoked_at FROM transfer_job_shares WHERE job_id = ?')
            .get('remote-import'),
          { revoked_at: null }
        );
        assert.deepEqual(fakeDrive.getRequests(), []);

        const localCancel = await remote.app.request('/api/jobs/remote-import/cancel', {
          method: 'POST',
        });
        assert.equal(localCancel.status, 200);
        const localBody = (await localCancel.json()) as { status: string };
        assert.equal(localBody.status, 'cancelled');
        assert.deepEqual(
          env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get('remote-import'),
          { status: 'cancelled' }
        );
      } finally {
        remote.lan.stop();
      }
    });

    it('enforces upload ownership on pause/cancel/resume for former owners and browsers without blocking CLI or non-upload jobs', async () => {
      const { id } = await seedAuthorizedAccount('owner-guard', 'owner-guard@example.com');
      const { TSUBASA_INSTANCE_HEADER } = await import('../../src/shared/lanAccess.js');
      const { getActiveUploadCountForInstance } = await import('../../src/server/drive/index.js');
      const server = await env.startServer({ enableCompress: false });
      try {
        const oldOwner = 'browser-owner-old';
        const newOwner = 'browser-owner-new';
        const totalBytes = 6 * 1024 * 1024;

        const claimOld = await fetch(`${server.url}/api/instance/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: oldOwner, ownerKind: 'browser' }),
        });
        assert.equal(claimOld.status, 200);

        const initOwned = await fetch(`${server.url}/api/transfers/upload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [TSUBASA_INSTANCE_HEADER]: oldOwner,
          },
          body: JSON.stringify({
            virtualPath: '/owner-handoff.bin',
            sizeBytes: totalBytes,
            targetAccountId: id,
          }),
        });
        assert.equal(initOwned.status, 201);
        const { jobId } = (await initOwned.json()) as { jobId: string };

        const claimNew = await fetch(`${server.url}/api/instance/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instanceId: newOwner,
            ownerKind: 'browser',
            replaceInstanceId: oldOwner,
          }),
        });
        assert.equal(claimNew.status, 200);

        const resumedByNew = await fetch(`${server.url}/api/jobs/${jobId}/resume`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [TSUBASA_INSTANCE_HEADER]: newOwner,
          },
          body: JSON.stringify({ sizeBytes: totalBytes }),
        });
        assert.equal(resumedByNew.status, 200);
        assert.equal(getActiveUploadCountForInstance(newOwner), 1);

        const delayedPause = await fetch(`${server.url}/api/jobs/${jobId}/pause`, {
          method: 'POST',
          headers: { [TSUBASA_INSTANCE_HEADER]: oldOwner },
        });
        assert.equal(delayedPause.status, 409);
        assert.equal(((await delayedPause.json()) as { code: string }).code, 'INSTANCE_NOT_ACTIVE');

        const delayedCancel = await fetch(`${server.url}/api/jobs/${jobId}/cancel`, {
          method: 'POST',
          headers: { [TSUBASA_INSTANCE_HEADER]: oldOwner },
        });
        assert.equal(delayedCancel.status, 409);
        assert.equal(((await delayedCancel.json()) as { code: string }).code, 'INSTANCE_NOT_ACTIVE');

        assert.equal(getActiveUploadCountForInstance(newOwner), 1);
        assert.deepEqual(
          env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(jobId),
          { status: 'running' }
        );

        for (const action of ['pause', 'cancel', 'resume'] as const) {
          const browserMissingHeader = await rawHttpRequest(server.url, `/api/jobs/${jobId}/${action}`, {
            method: 'POST',
            headers: {
              Origin: server.url,
              'Sec-Fetch-Site': 'same-origin',
              'Content-Type': 'application/json',
            },
            body: action === 'resume' ? JSON.stringify({ sizeBytes: totalBytes }) : undefined,
          });
          assert.equal(browserMissingHeader.status, 409, `browser ${action} without instance header`);
          assert.equal(
            (JSON.parse(browserMissingHeader.body.toString('utf8')) as { code: string }).code,
            'INSTANCE_NOT_ACTIVE'
          );
        }

        const newOwnerCancel = await fetch(`${server.url}/api/jobs/${jobId}/cancel`, {
          method: 'POST',
          headers: { [TSUBASA_INSTANCE_HEADER]: newOwner },
        });
        assert.equal(newOwnerCancel.status, 200);

        const cliInit = await fetch(`${server.url}/api/transfers/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            virtualPath: '/cli-owned.bin',
            sizeBytes: totalBytes,
            targetAccountId: id,
          }),
        });
        assert.equal(cliInit.status, 201);
        const { jobId: cliJobId } = (await cliInit.json()) as { jobId: string };

        const wrongActiveOwnerPause = await fetch(`${server.url}/api/jobs/${cliJobId}/pause`, {
          method: 'POST',
          headers: { [TSUBASA_INSTANCE_HEADER]: newOwner },
        });
        assert.equal(wrongActiveOwnerPause.status, 409);
        assert.equal(
          ((await wrongActiveOwnerPause.json()) as { code: string }).code,
          'INSTANCE_NOT_ACTIVE'
        );

        const wrongActiveOwnerCancel = await fetch(`${server.url}/api/jobs/${cliJobId}/cancel`, {
          method: 'POST',
          headers: { [TSUBASA_INSTANCE_HEADER]: newOwner },
        });
        assert.equal(wrongActiveOwnerCancel.status, 409);
        assert.equal(
          ((await wrongActiveOwnerCancel.json()) as { code: string }).code,
          'INSTANCE_NOT_ACTIVE'
        );

        const cliPause = await fetch(`${server.url}/api/jobs/${cliJobId}/pause`, { method: 'POST' });
        assert.equal(cliPause.status, 200);
        const cliResume = await fetch(`${server.url}/api/jobs/${cliJobId}/resume`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sizeBytes: totalBytes }),
        });
        assert.equal(cliResume.status, 200);
        const cliCancel = await fetch(`${server.url}/api/jobs/${cliJobId}/cancel`, { method: 'POST' });
        assert.equal(cliCancel.status, 200);

        env.sqlite
          .prepare(
            `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, metadata_json)
             VALUES ('move-done', 'cross_pool_move', 'completed', 1, 1, '{}')`
          )
          .run();
        const nonUploadResume = await rawHttpRequest(server.url, '/api/jobs/move-done/resume', {
          method: 'POST',
          headers: {
            Origin: server.url,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(nonUploadResume.status, 200);
      } finally {
        await server.close();
      }
    });

    it('rejects body.localPath on remote and browser upload init with 403 LOOPBACK_ONLY while allowing local CLI', async () => {
      const { id } = await seedAuthorizedAccount('localpath-guard', 'localpath-guard@example.com');
      const { TSUBASA_INSTANCE_HEADER } = await import('../../src/shared/lanAccess.js');
      const remote = await createPairedRemoteSession('mobile-localpath-test');
      try {
        const remoteRes = await remote.remoteFetch('/api/transfers/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            virtualPath: '/remote-localpath.bin',
            sizeBytes: 6 * 1024 * 1024,
            targetAccountId: id,
            localPath: path.join(env.homeDir, 'secret-remote.bin'),
          }),
        });
        assert.equal(remoteRes.status, 403);
        assert.equal(((await remoteRes.json()) as { code: string }).code, 'LOOPBACK_ONLY');
        assert.deepEqual(
          env.sqlite.prepare('SELECT COUNT(*) as cnt FROM transfer_jobs').get(),
          { cnt: 0 }
        );
      } finally {
        remote.lan.stop();
      }

      const server = await env.startServer({ enableCompress: false });
      try {
        const browserInstance = 'browser-localpath-test';
        const claim = await fetch(`${server.url}/api/instance/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId: browserInstance, ownerKind: 'browser' }),
        });
        assert.equal(claim.status, 200);

        const browserRes = await rawHttpRequest(server.url, '/api/transfers/upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: server.url,
            'Sec-Fetch-Site': 'same-origin',
            [TSUBASA_INSTANCE_HEADER]: browserInstance,
          },
          body: JSON.stringify({
            virtualPath: '/browser-localpath.bin',
            sizeBytes: 6 * 1024 * 1024,
            targetAccountId: id,
            localPath: path.join(env.homeDir, 'secret-browser.bin'),
          }),
        });
        assert.equal(browserRes.status, 403);
        assert.equal((JSON.parse(browserRes.body.toString('utf8')) as { code: string }).code, 'LOOPBACK_ONLY');
        assert.deepEqual(
          env.sqlite.prepare('SELECT COUNT(*) as cnt FROM transfer_jobs').get(),
          { cnt: 0 }
        );

        const cliLocalPath = path.join(env.homeDir, 'cli-source-file.bin');
        const cliRes = await fetch(`${server.url}/api/transfers/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            virtualPath: '/cli-localpath.bin',
            sizeBytes: 6 * 1024 * 1024,
            targetAccountId: id,
            localPath: cliLocalPath,
          }),
        });
        assert.equal(cliRes.status, 201);
        const { jobId } = (await cliRes.json()) as { jobId: string };
        const detail = await (await fetch(`${server.url}/api/jobs/${jobId}`)).json() as {
          job: { metadata: { localPath?: string } | null };
          items: Array<{ localPath: string | null }>;
        };
        assert.equal(detail.job.metadata?.localPath, cliLocalPath);
        assert.equal(detail.items[0]?.localPath, cliLocalPath);
      } finally {
        await server.close();
      }
    });

    it('redacts local filesystem paths from remote job list, details, diagnostics, and JSON/JSONL exports while preserving loopback details', async () => {
      const remote = await createPairedRemoteSession('mobile-error-redact-test');
      try {
        const distinctiveDir = 'distinctive-cred-dir-77123';
        const distinctiveFile = 'missing-source-oauth-99421.json';
        const missingCredPath = path.join(env.homeDir, distinctiveDir, distinctiveFile);
        const itemHostPath = '/var/private/distinctive-item-leak-55210/secret.bin';

        env.sqlite
          .prepare(
            `INSERT INTO transfer_jobs (id, kind, status, pool_id, total_items, metadata_json)
             VALUES ('redact-import', 'import_drive', 'paused', 1, 1, ?)`
          )
          .run(
            JSON.stringify({
              sourceAuthPath: missingCredPath,
              sourceFolderId: 'root',
              homeDir: env.homeDir,
              sourceScopeMode: 'drive',
              noBrowser: true,
            })
          );
        env.sqlite
          .prepare(
            `INSERT INTO transfer_job_items (id, job_id, status, local_path, virtual_path, file_name, last_error)
             VALUES ('redact-import-item', 'redact-import', 'failed', ?, '/imported.txt', 'imported.txt', ?)`
          )
          .run(
            itemHostPath,
            `Source OAuth credential file not found: ${missingCredPath}; cannot read ${itemHostPath}`
          );

        const localResume = await remote.app.request('/api/jobs/redact-import/resume', {
          method: 'POST',
        });
        assert.equal(localResume.status, 400);
        assert.equal((await localResume.json()).code, 'VALIDATION_ERROR');
        await waitForIdle(() => env.buildDebugState().drive.activeJobs.importDrive);
        env.sqlite.prepare('UPDATE transfer_jobs SET last_error = ? WHERE id = ?')
          .run(`Source OAuth credential file not found: ${missingCredPath}`, 'redact-import');

        env.sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET status = 'failed', last_error = ?
             WHERE id = 'redact-import-item'`
          )
          .run(`Source OAuth credential file not found: ${missingCredPath}; cannot read ${itemHostPath}`);

        const localListText = await (await remote.app.request('/api/jobs')).text();
        const localDetailText = await (await remote.app.request('/api/jobs/redact-import')).text();
        const localExportJsonText = await (
          await remote.app.request('/api/export?format=json&include=transferJobs&showEmails=true')
        ).text();
        const localExportJsonlText = await (
          await remote.app.request('/api/export?format=jsonl&include=transferJobs&showEmails=true')
        ).text();

        for (const [label, body] of [
          ['loopback list', localListText],
          ['loopback detail', localDetailText],
          ['loopback export json', localExportJsonText],
          ['loopback export jsonl', localExportJsonlText],
        ]) {
          assert.ok(body.includes(distinctiveFile), `${label} should preserve local error path`);
        }
        assert.ok(localDetailText.includes(itemHostPath));

        const detailEndpoint = '/api/jobs/redact-import';
        const remoteEndpoints = [
          '/api/jobs',
          detailEndpoint,
          '/api/export?format=json&include=transferJobs',
          '/api/export?format=json&include=transferJobs&showEmails=true',
          '/api/export?format=jsonl&include=transferJobs',
          '/api/export?format=jsonl&include=transferJobs&showEmails=true',
        ];

        let remoteDetailText: string | undefined;
        for (const endpoint of remoteEndpoints) {
          const res = await remote.remoteFetch(endpoint);
          assert.equal(res.status, 200, endpoint);
          const text = await res.text();
          if (endpoint === detailEndpoint) remoteDetailText = text;
          assert.equal(text.includes(missingCredPath), false, `${endpoint} leaked full cred path`);
          assert.equal(text.includes(distinctiveDir), false, `${endpoint} leaked cred dir`);
          assert.equal(text.includes(distinctiveFile), false, `${endpoint} leaked cred filename`);
          assert.equal(text.includes('distinctive-item-leak-55210'), false, `${endpoint} leaked item host path`);
          assert.equal(text.includes(env.homeDir), false, `${endpoint} leaked homeDir`);
          assert.ok(text.includes('[redacted local path]'), `${endpoint} should contain redaction placeholder`);
        }

        assert.ok(remoteDetailText);
        const remoteDetail = JSON.parse(remoteDetailText) as {
          job: { lastError: string | null };
          items: Array<{ localPath: string | null; lastError: string | null }>;
          failedItems: Array<{ lastError: string | null }>;
        };
        assert.match(remoteDetail.job.lastError ?? '', /credential file not found/i);
        assert.equal(remoteDetail.items[0]?.localPath, null);
        assert.ok(remoteDetail.items[0]?.lastError?.includes('[redacted local path]'));
        assert.equal(remoteDetail.failedItems.length, 1);
        assert.ok(remoteDetail.failedItems[0]?.lastError?.includes('[redacted local path]'));
        assert.equal(remoteDetail.failedItems[0]?.lastError?.includes(distinctiveFile), false);
      } finally {
        remote.lan.stop();
      }
    });

    it('rejects paired LAN Viewer and Editor grants with LOOPBACK_ONLY', async () => {
      const remote = await createPairedRemoteSession('mobile-folder-viewers-test');
      try {
        for (const url of ['/api/share/folder-viewers', '/api/share/folder-editors']) {
          const res = await remote.remoteFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              serviceAccountEmail: 'bot@example-proj.iam.gserviceaccount.com',
              dryRun: true,
              targets: [{ poolId: 1, path: '/Music' }],
            }),
          });
          assert.equal(res.status, 403);
          assert.equal((await res.json() as { code: string }).code, 'LOOPBACK_ONLY');
        }
      } finally {
        remote.lan.stop();
      }
    });
  });
});
