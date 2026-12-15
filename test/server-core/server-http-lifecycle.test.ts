import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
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
    assert.equal(typeof resetDriveRuntimeStateForTests, 'function');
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

  async function seedAuthorizedAccount(accountId: string, email: string) {
    const fakeAcc = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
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

    it('streams /api/export?format=jsonl without gzip buffering and preserves Range 200/206/416 and ticket GET/HEAD headers under Accept-Encoding: gzip', async () => {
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
        // 1. /api/export?format=jsonl must bypass gzip
        const jsonlRes = await rawHttpRequest(server.url, '/api/export?format=jsonl', {
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(jsonlRes.status, 200);
        assert.equal(jsonlRes.headers['content-encoding'], undefined);
        const lines = jsonlRes.body.toString('utf8').trim().split('\n');
        assert.ok(lines.length >= 2);
        assert.equal((JSON.parse(lines[0]) as { _type: string })._type, 'meta');

        // 2. 0-byte download -> 200, Content-Length: 0, no gzip
        const zeroRes = await rawHttpRequest(server.url, '/api/files/file-zero/download', {
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(zeroRes.status, 200);
        assert.equal(zeroRes.headers['content-encoding'], undefined);
        assert.equal(zeroRes.headers['content-length'], '0');
        assert.equal(zeroRes.body.byteLength, 0);

        // 3. Full 200 binary download
        const fullRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip' },
        });
        assert.equal(fullRes.status, 200);
        assert.equal(fullRes.headers['content-encoding'], undefined);
        assert.equal(fullRes.headers['content-length'], String(payload.byteLength));
        assert.deepEqual(fullRes.body, payload);

        // 4. Partial 206 Range download
        const rangeRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=2-5' },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers['content-encoding'], undefined);
        assert.equal(rangeRes.headers['content-range'], `bytes 2-5/${payload.byteLength}`);
        assert.equal(rangeRes.headers['content-length'], '4');
        assert.equal(rangeRes.body.toString('utf8'), '2345');

        // 5. Unsatisfiable 416 Range download
        const badRangeRes = await rawHttpRequest(server.url, '/api/files/file-bin/download', {
          headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=500-600' },
        });
        assert.equal(badRangeRes.status, 416);

        // 6. Download archive ticket HEAD and GET under Accept-Encoding: gzip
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
        // ZIP local file header magic PK\x03\x04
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

      // Pause the cross-account permission/copy call so we can verify incremental chunk arrival before completion
      const barrierId = fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: '/drive/v3/files/',
        once: true,
      });

      const server = await env.startServer({ enableCompress: true });
      try {
        const parsed = new URL(server.url);
        let firstChunkReceived = false;
        let firstEventType = '';
        let responseEncoding: string | undefined;

        await new Promise<void>((resolve, reject) => {
          const req = http.request(
            {
              hostname: parsed.hostname,
              port: Number(parsed.port),
              path: '/api/sync/rebalance/batch/stream',
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Accept-Encoding': 'gzip',
              },
            },
            (res) => {
              responseEncoding = res.headers['content-encoding'];
              let buf = '';
              res.on('data', (chunk: Buffer) => {
                buf += chunk.toString('utf8');
                if (!firstChunkReceived && buf.includes('\n')) {
                  firstChunkReceived = true;
                  const firstLine = buf.split('\n')[0];
                  firstEventType = (JSON.parse(firstLine) as { type: string }).type;
                  // Disconnect client mid-stream while barrier is still held
                  req.destroy();
                  res.destroy();
                  resolve();
                }
              });
              res.on('error', () => resolve());
            }
          );
          req.on('error', (err) => {
            if (firstChunkReceived) {
              resolve();
            } else {
              reject(err);
            }
          });
          req.write(JSON.stringify({ fileIds: ['rf-1', 'rf-2'], targetAccountId: dstId }));
          req.end();
        });

        assert.equal(responseEncoding, undefined, 'rebalance stream must not be gzip-encoded');
        assert.equal(firstChunkReceived, true, 'first NDJSON event must arrive incrementally before stream ends');
        assert.equal(firstEventType, 'start');

        // Release barrier so the in-flight Drive call settles and abort teardown finishes
        fakeDrive.releaseBarrier(barrierId);

        // Wait briefly for rebalance active account reservations to be released
        const deadline = Date.now() + 3000;
        let activeAccounts: string[] = ['pending'];
        while (Date.now() < deadline) {
          const dbgRes = await rawHttpRequest(server.url, '/api/debug/state');
          const dbg = JSON.parse(dbgRes.body.toString('utf8')) as {
            drive: { activeRebalanceAccounts: string[] };
          };
          activeAccounts = dbg.drive.activeRebalanceAccounts;
          if (activeAccounts.length === 0) {
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 25));
        }
        assert.deepEqual(activeAccounts, [], 'activeRebalanceAccounts must be released after client abort');
      } finally {
        fakeDrive.releaseAllBarriers();
        await server.close();
      }
    });
  });

  describe('static SPA serving, cache headers, HEAD, and path traversal rejection', () => {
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

        // Raw ../ and /%2e%2e/ are normalized by WHATWG URL before routing (never leak parent files)
        for (const normalizedTraversal of ['/../secret.txt', '/%2e%2e/secret.txt']) {
          const res = await rawHttpRequest(server.url, normalizedTraversal);
          assert.equal(res.body.toString('utf8').includes('TOP_SECRET'), false);
        }

        // Encoded slash, backslash, and null byte reach attachStaticFrontend and must return 404/400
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
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TSUBASA_HOME: childHome,
        PORT: '0',
        TSUBASA_HOSTNAME: '127.0.0.1',
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      };
      delete childEnv.TSUBASA_DB_PATH;

      const child = spawn(process.execPath, [tsxCli, serverEntry], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: childEnv,
      });
      spawnedChildren.push(child);

      const ipcMessages: Array<Record<string, unknown>> = [];
      let stderrOutput = '';
      child.stderr?.on('data', (d: Buffer) => {
        stderrOutput += d.toString('utf8');
      });

      const waitForIpc = (type: string, timeoutMs = 25_000) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const existing = ipcMessages.find((m) => m.type === type);
          if (existing) {
            resolve(existing);
            return;
          }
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
              ipcMessages.push(rec);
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

      // Trigger OAuth callback and verify tsubasa-auth-completed IPC + /api/instance/claim lastAuthCompleted
      const authCompletedPromise = waitForIpc('tsubasa-auth-completed');
      const cbRes = await rawHttpRequest(
        childUrl,
        '/api/auth/callback?code=test-oauth-code&state=ipc-acc'
      );
      assert.equal(cbRes.status, 302);

      const authMsg = await authCompletedPromise;
      const authPayload = authMsg.payload as {
        seq?: number;
        account: string;
        poolId: number;
        conflicts: number;
      };
      assert.equal(authPayload.seq, 1);
      assert.equal(authPayload.account, fakeAcc.email);
      assert.equal(authPayload.poolId, 1);

      const claimRes = await rawHttpRequest(childUrl, '/api/instance/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 'electron-attached', ownerKind: 'electron' }),
      });
      assert.equal(claimRes.status, 200);
      const claimBody = JSON.parse(claimRes.body.toString('utf8')) as {
        lastAuthCompleted: { seq: number; account: string; poolId: number; conflicts: number } | null;
      };
      assert.deepEqual(claimBody.lastAuthCompleted, {
        seq: 1,
        account: fakeAcc.email,
        poolId: 1,
        conflicts: 0,
      });

      // Shutdown via IPC and verify clean exit + writer.lock removed
      const exitPromise = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.send({ type: 'tsubasa-server-shutdown' });
      const exitCode = await exitPromise;
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(resolveWriterLockPath(childHome)), false);
    });
  });
});
