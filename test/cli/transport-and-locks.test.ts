import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { acquireWriterLock, readWriterLock } from '../../src/server/lock.js';
import { computeDbFingerprint, resolveTsubasaPaths } from '../../src/server/paths.js';
import {
  createDefaultGlobalFlags,
  listPoolsCached,
  resolvePoolArg,
  type CliContext,
} from '../../src/cli/context.js';
import {
  buildCliErrorFromHttpResponse,
  CliError,
  EXIT_CODES,
  isAbortError,
  mapErrorCodeToExitCode,
} from '../../src/cli/lib/errors.js';
import { createCliTransport } from '../../src/cli/transport.js';
import {
  assertJsonCliContract,
  parseNdjsonLines,
  REPO_ROOT_DIR,
  runCli,
  trackCliProcess,
} from '../helpers/cliTestRunner.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  withTempEnv,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;

function getUnusedLoopbackUrl(): Promise<string> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to bind ephemeral loopback port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(`http://127.0.0.1:${port}`);
      });
    });
    srv.on('error', reject);
  });
}

function spawnExternalLockHolder(homeDir: string): Promise<{
  pid: number;
  stop: () => Promise<void>;
}> {
  const lockModuleUrl = new URL('../../src/server/lock.ts', import.meta.url).href;
  const script = `
    import { acquireWriterLock } from ${JSON.stringify(lockModuleUrl)};
    const lock = acquireWriterLock({ homeDir: ${JSON.stringify(homeDir)}, command: 'external-holder' });
    process.stdout.write('LOCKED\\n');
    process.stdin.resume();
    const finish = () => { lock.release(); process.exit(0); };
    process.stdin.on('end', finish);
    process.on('SIGTERM', finish);
    process.on('SIGINT', finish);
  `;

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: REPO_ROOT_DIR,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const onStdout = (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('LOCKED')) {
        child.stdout?.off('data', onStdout);
        resolve({
          pid: child.pid ?? 0,
          stop: () =>
            new Promise<void>((resStop) => {
              if (child.exitCode !== null) {
                resStop();
                return;
              }
              child.once('close', () => resStop());
              child.stdin?.end();
              setTimeout(() => {
                if (child.exitCode === null) {
                  child.kill('SIGKILL');
                }
              }, 3_000).unref();
            }),
        });
      }
    };

    child.stdout?.on('data', onStdout);
    child.once('error', reject);
    child.once('close', (code) => {
      reject(new Error(`Lock holder exited early (code=${code}): ${stderr}`));
    });
  });
}

describe('S4-1 & S4-2: CLI isolated runner, transport discovery, writer locks, and outbox drain', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let currentSchemaVersion: number;
  const extraHomes: string[] = [];

  function allocTempHome(prefix = 'tsubasa-cli-s42-'): string {
    const dir = createTempHomeDir(prefix);
    extraHomes.push(dir);
    return dir;
  }

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.001',
      },
    });
    const initMod = await import('../../src/server/db/init.js');
    currentSchemaVersion = initMod.CURRENT_SCHEMA_VERSION;
  });

  after(async () => {
    await env?.cleanup();
    await fakeDrive?.close();
    for (const dir of extraHomes) {
      await removeTempDir(dir);
    }
  });

  it('rejects JSON error envelopes with a missing, blank, or non-string code', () => {
    for (const code of [undefined, '', '   ', 17, null]) {
      const stderr = JSON.stringify({ ok: false, error: { code, exitCode: 1 } });
      assert.throws(
        () => assertJsonCliContract({ exitCode: 1, stdout: '', stderr }),
        /Mismatched JSON error envelope/
      );
    }
  });

  it('reaps a stalled process on timeout after a successful signal', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: allocTempHome(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const proc = trackCliProcess(child);
    try {
      await assert.rejects(proc.waitForOutput('stdout', 'never', 100), /Timed out/);
      assert.ok(child.kill(0));
      await assert.rejects(proc.waitForExit(100), /timed out/);
      assert.ok(child.exitCode !== null || child.signalCode !== null);
    } finally {
      await proc.terminate();
    }
  });

  it('S4-1: strips inherited TSUBASA_*/PORT env vars, initializes fresh --local DB cleanly, and enforces strict --json contract', async () => {
    const freshHome = allocTempHome('tsubasa-cli-fresh-');

    const res = await withTempEnv(
      {
        TSUBASA_API_URL: 'http://127.0.0.1:1',
        TSUBASA_POOL: 'nonexistent-inherited-pool',
        TSUBASA_HOME: REPO_ROOT_DIR,
        PORT: '1',
      },
      () => runCli(['status', '--json'], { homeDir: freshHome })
    );

    const { stdoutJson, stderrRecords } = assertJsonCliContract<{
      transport: { mode: string; homeDir: string; dbPath: string };
      pools: Array<{ id: number; slug: string }>;
    }>(res, { expectExitCode: 0 });

    assert.equal(stderrRecords.length, 0);
    assert.equal(stdoutJson?.transport.mode, 'local');
    assert.equal(path.resolve(stdoutJson?.transport.homeDir ?? ''), path.resolve(freshHome));

    const paths = resolveTsubasaPaths(freshHome);
    assert.ok(fs.existsSync(paths.dbPath), 'Fresh --local run must initialize SQLite DB');
    assert.equal(fs.existsSync(paths.writerLockPath), false, 'Writer lock must be released');

    const db = new Database(paths.dbPath, { readonly: true });
    try {
      const version = Number(db.pragma('user_version', { simple: true }));
      assert.equal(version, currentSchemaVersion);
    } finally {
      db.close();
    }
  });

  it('S4-1: compiled dist/cli/index.js and tsx src/cli/index.ts have identical JSON output parity', async () => {
    const homeDir = allocTempHome('tsubasa-cli-parity-');

    const compiled = await runCli(['pool', 'list', '--json'], { homeDir, mode: 'compiled' });
    const tsxRun = await runCli(['pool', 'list', '--json'], { homeDir, mode: 'tsx' });

    const compiledCheck = assertJsonCliContract<{ pools: Array<{ id: number; slug: string }> }>(
      compiled,
      { expectExitCode: 0 }
    );
    const tsxCheck = assertJsonCliContract<{ pools: Array<{ id: number; slug: string }> }>(
      tsxRun,
      { expectExitCode: 0 }
    );

    assert.deepEqual(
      compiledCheck.stdoutJson?.pools.map((p) => ({ id: p.id, slug: p.slug })),
      tsxCheck.stdoutJson?.pools.map((p) => ({ id: p.id, slug: p.slug }))
    );
  });

  it('scans cold local download credentials, records bytes, and guards download writes while verification stays read-only', async () => {
    const homeDir = allocTempHome('tsubasa-cli-local-download-');
    const paths = resolveTsubasaPaths(homeDir);
    assertJsonCliContract(await runCli(['--local', 'status', '--json'], { homeDir }), { expectExitCode: 0 });
    fakeDrive.reset();
    const account = fakeDrive.addAccount({ accountId: 'local-download@example.com', email: 'local-download@example.com' });
    const payload = Buffer.from('cold local download with transfer accounting');
    const hash = createHash('md5').update(payload).digest('hex');
    const remote = fakeDrive.seedFile(account.email, { name: 'cold.txt', content: payload });
    fs.mkdirSync(paths.oauthsDir, { recursive: true });
    const credentialPath = path.join(paths.oauthsDir, `${account.email}.json`);
    fs.writeFileSync(credentialPath, JSON.stringify({ installed: {
      client_id: account.clientId,
      client_secret: account.clientSecret,
      redirect_uris: ['http://localhost:3001/api/auth/callback'],
    } }));
    fs.writeFileSync(path.join(paths.oauthsDir, `${account.email}.tokens.json`), JSON.stringify({
      access_token: account.accessToken,
      refresh_token: account.refreshToken,
      expiry_date: Date.now() + 3_600_000,
    }));
    const seedDb = new Database(paths.dbPath);
    try {
      seedDb.prepare(`INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
        VALUES (?, ?, 'Local download', 1, ?, 0, ?, 'idle')`)
        .run(account.email, account.email, QUOTA_15GB, account.rootFolderId);
      seedDb.prepare(`INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
        VALUES ('cold-download', 1, '/cold.txt', 'cold.txt', ?, 'text/plain', ?, ?, ?, 0)`)
        .run(payload.length, hash, account.email, remote.id);
    } finally {
      seedDb.close();
    }

    const destPath = path.join(homeDir, 'downloads', 'cold.txt');
    const cliOptions = { homeDir, driveEndpoint: fakeDrive.url, driveRetryScale: '0.001' };
    const result = await runCli(['--local', 'download', '/cold.txt', destPath, '--json'], cliOptions);
    const downloaded = assertJsonCliContract<{ hashVerified: boolean }>(result, { expectExitCode: 0 });
    assert.equal(downloaded.stdoutJson?.hashVerified, true);
    assert.deepEqual(fs.readFileSync(destPath), payload);
    assert.equal(fs.existsSync(paths.writerLockPath), false);
    assert.equal(fs.existsSync(`${destPath}.part`), false);
    assert.equal(fs.existsSync(`${destPath}.part.meta.json`), false);
    const statsResult = await runCli(['--local', 'account', 'show', account.email, '--json'], cliOptions);
    const stats = assertJsonCliContract<{ transferStats: {
      downloadedBytes24h: number; activeTransferCount24h: number; latestTransferTimestamp: number | null;
    } }>(statsResult, { expectExitCode: 0 }).stdoutJson;
    assert.equal(stats?.transferStats.downloadedBytes24h, payload.length);
    assert.equal(stats?.transferStats.activeTransferCount24h, 0);
    assert.equal(stats?.transferStats.latestTransferTimestamp, null);

    fakeDrive.clearRequests();
    const holder = await spawnExternalLockHolder(homeDir);
    try {
      assertJsonCliContract(await runCli(['--local', 'download', '/cold.txt', destPath, '--json'], cliOptions), { expectExitCode: 4 });
      const verified = await runCli(['--local', 'download', '/cold.txt', destPath, '--verify-only', '--json'], cliOptions);
      assert.equal(assertJsonCliContract<{ hashVerified: boolean }>(verified, { expectExitCode: 0 }).stdoutJson?.hashVerified, true);
      const dryDestPath = path.join(homeDir, 'dry-run', 'cold.txt');
      assertJsonCliContract(await runCli(['--local', 'download', '/cold.txt', dryDestPath, '--dry-run', '--json'], cliOptions), { expectExitCode: 0 });
      assert.equal(fs.existsSync(path.dirname(dryDestPath)), false);
      assert.equal(fakeDrive.getRequests().length, 0);
      assert.equal(readWriterLock(paths.writerLockPath)?.pid, holder.pid);
    } finally {
      await holder.stop();
    }

    fs.rmSync(credentialPath);
    const unavailable = await runCli(['--local', 'download', '/cold.txt', path.join(homeDir, 'missing-auth.txt'), '--json'], cliOptions);
    const unavailableCheck = assertJsonCliContract(unavailable, { expectExitCode: 5 });
    assert.equal(unavailableCheck.errorEnvelope?.error.code, 'AUTH_ERROR');
    assert.match(unavailableCheck.errorEnvelope?.error.hint ?? '', /tsubasa auth check/);
    assert.equal(unavailable.stderr.includes(account.email), false);
    assert.equal(fs.existsSync(paths.writerLockPath), false);
    assert.equal(fakeDrive.getRequests().length, 0);
  });

  it('S4-2: auto-discovers matching HTTP server via writer.lock dbFingerprint and falls back to --local on fingerprint mismatch', async () => {
    const server = await env.startServer();
    try {
      const httpRes = await runCli(['status', '--json'], { homeDir: env.homeDir });
      const { stdoutJson: httpJson } = assertJsonCliContract<{
        transport: { mode: string; serverUrl: string | null };
        server: {
          pid: number;
          startedAt: string;
          uptimeSeconds: number;
          nodeVersion: string;
          entrypoint: string | null;
        } | null;
      }>(httpRes, { expectExitCode: 0 });
      assert.equal(httpJson?.transport.mode, 'http');
      assert.equal(httpJson?.transport.serverUrl, server.url);
      assert.equal(httpJson?.server?.pid, process.pid);
      assert.ok(Number.isFinite(Date.parse(httpJson?.server?.startedAt ?? '')));
      assert.ok(
        typeof httpJson?.server?.uptimeSeconds === 'number' &&
          Number.isInteger(httpJson.server.uptimeSeconds) &&
          httpJson.server.uptimeSeconds >= 0
      );
      assert.equal(httpJson?.server?.nodeVersion, process.version);

      const httpText = await runCli(['status'], { homeDir: env.homeDir });
      assert.equal(httpText.exitCode, 0, httpText.stderr);
      const httpLines = httpText.stdout.split(/\r?\n/);
      const transportIdx = httpLines.findIndex((line) => line.startsWith('Transport: '));
      assert.ok(transportIdx >= 0);
      assert.match(
        httpLines[transportIdx + 1] ?? '',
        new RegExp(`^Server: PID ${process.pid}, up .+`)
      );

      const otherHome = allocTempHome('tsubasa-cli-mismatch-');
      const localRes = await runCli(['status', '--json'], {
        homeDir: otherHome,
        env: { PORT: String(server.port) },
      });
      const { stdoutJson: localJson } = assertJsonCliContract<{
        transport: { mode: string; serverUrl: string | null };
        server: unknown;
      }>(localRes, { expectExitCode: 0 });
      assert.equal(localJson?.transport.mode, 'local');
      assert.equal(localJson?.transport.serverUrl, null);
      assert.equal(localJson?.server, null);

      const localText = await runCli(['--local', 'status'], { homeDir: otherHome });
      assert.equal(localText.exitCode, 0, localText.stderr);
      assert.doesNotMatch(localText.stdout, /^Server:/m);
    } finally {
      await server.close();
    }
  });

  it('S4-2: status sets server to null when an HTTP server omits runtime metadata', async () => {
    const legacyServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') {
        res.end(JSON.stringify({ status: 'ok', service: 'tsubasa-backend', dbFingerprint: 'legacy' }));
        return;
      }
      if (req.url === '/api/pools') {
        res.end(JSON.stringify({ pools: [] }));
        return;
      }
      if (req.url === '/api/accounts') {
        res.end(JSON.stringify({ accounts: [] }));
        return;
      }
      if (req.url === '/api/sync/status') {
        res.end(JSON.stringify({ counts: { pending: 0, processing: 0, failed: 0, dead: 0 } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    await new Promise<void>((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
    const addr = legacyServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const legacyUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const jsonRes = await runCli(['--server', legacyUrl, 'status', '--json'], { homeDir: env.homeDir });
      const { stdoutJson } = assertJsonCliContract<{
        transport: { mode: string; serverUrl: string | null };
        server: unknown;
      }>(jsonRes, { expectExitCode: 0 });
      assert.equal(stdoutJson?.transport.mode, 'http');
      assert.equal(stdoutJson?.transport.serverUrl, legacyUrl);
      assert.equal(stdoutJson?.server, null);

      const textRes = await runCli(['--server', legacyUrl, 'status'], { homeDir: env.homeDir });
      assert.equal(textRes.exitCode, 0, textRes.stderr);
      assert.doesNotMatch(textRes.stdout, /^Server:/m);
    } finally {
      await new Promise<void>((resolve, reject) =>
        legacyServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it('S4-2: explicit --server / TSUBASA_API_URL unreachable exits 5 without creating SQLite, and --server + --local exits 2', async () => {
    const deadUrl = await getUnusedLoopbackUrl();
    const emptyHomeFlag = allocTempHome('tsubasa-cli-dead-flag-');
    const emptyHomeEnv = allocTempHome('tsubasa-cli-dead-env-');

    const flagRes = await runCli(['--server', deadUrl, 'status', '--json'], {
      homeDir: emptyHomeFlag,
    });
    const flagCheck = assertJsonCliContract(flagRes, { expectExitCode: 5 });
    assert.equal(flagCheck.errorEnvelope?.error.code, 'SERVER_UNREACHABLE');
    assert.equal(
      fs.existsSync(resolveTsubasaPaths(emptyHomeFlag).dbPath),
      false,
      'Unreachable explicit --server must not open or create SQLite'
    );

    const envRes = await runCli(['status', '--json'], {
      homeDir: emptyHomeEnv,
      apiUrl: deadUrl,
    });
    const envCheck = assertJsonCliContract(envRes, { expectExitCode: 5 });
    assert.equal(envCheck.errorEnvelope?.error.code, 'SERVER_UNREACHABLE');
    assert.equal(fs.existsSync(resolveTsubasaPaths(emptyHomeEnv).dbPath), false);

    const conflictRes = await runCli(['--server', deadUrl, '--local', 'status', '--json'], {
      homeDir: emptyHomeEnv,
    });
    const conflictCheck = assertJsonCliContract(conflictRes, { expectExitCode: 2 });
    assert.equal(conflictCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
  });

  it('S4-2 (Bug #1): audit --local does not collide with global --local or --server', async () => {
    const server = await env.startServer();
    try {
      const autoRes = await runCli(['audit', '--local', '--json'], { homeDir: env.homeDir });
      const autoCheck = assertJsonCliContract<{ mode: string; ok: boolean }>(autoRes, {
        expectExitCode: 0,
      });
      assert.equal(autoCheck.stdoutJson?.mode, 'local');
      assert.equal(autoCheck.stdoutJson?.ok, true);

      const explicitRes = await runCli(
        ['audit', '--local', '--server', server.url, '--json'],
        { homeDir: env.homeDir }
      );
      const explicitCheck = assertJsonCliContract<{ mode: string; ok: boolean }>(explicitRes, {
        expectExitCode: 0,
      });
      assert.equal(explicitCheck.stdoutJson?.mode, 'local');

      const bothRes = await runCli(['audit', '--local', '--remote', '--json'], {
        homeDir: env.homeDir,
      });
      const bothCheck = assertJsonCliContract(bothRes, { expectExitCode: 2 });
      assert.equal(bothCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
    } finally {
      await server.close();
    }

    const standaloneHome = allocTempHome('tsubasa-cli-audit-local-');
    const standaloneRes = await runCli(['--local', 'audit', '--local', '--json'], {
      homeDir: standaloneHome,
    });
    const standaloneCheck = assertJsonCliContract<{ mode: string; ok: boolean }>(standaloneRes, {
      expectExitCode: 0,
    });
    assert.equal(standaloneCheck.stdoutJson?.mode, 'local');
    assert.equal(standaloneCheck.stdoutJson?.ok, true);
  });

  it('S4-2 (Bug #3 & locks): live lock holder exits 4 (write & schema-init), stale lock is reaped, and TOCTOU /api/health re-probe forwards HTTP', async () => {
    const homeDir = allocTempHome('tsubasa-cli-locks-');
    const paths = resolveTsubasaPaths(homeDir);

    const holder = await spawnExternalLockHolder(homeDir);
    try {
      const schemaInitRes = await runCli(['status', '--json'], { homeDir });
      const schemaCheck = assertJsonCliContract(schemaInitRes, { expectExitCode: 4 });
      assert.equal(schemaCheck.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');

      const writeRes = await runCli(['mkdir', '/blocked', '--json'], { homeDir });
      const writeCheck = assertJsonCliContract(writeRes, { expectExitCode: 4 });
      assert.equal(writeCheck.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
      const details = writeCheck.errorEnvelope?.error.details as { pid?: number } | null;
      assert.equal(details?.pid, holder.pid);
    } finally {
      await holder.stop();
    }

    fs.mkdirSync(path.dirname(paths.writerLockPath), { recursive: true });
    fs.writeFileSync(
      paths.writerLockPath,
      JSON.stringify({
        pid: 999_999,
        startedAt: Date.now() - 120_000,
        command: 'dead-process',
        cwd: homeDir,
      }),
      'utf8'
    );

    const recoveredRes = await runCli(['mkdir', '/recovered', '--json'], { homeDir });
    assertJsonCliContract(recoveredRes, { expectExitCode: 0 });
    assert.equal(fs.existsSync(paths.writerLockPath), false);

    const toctouHome = allocTempHome('tsubasa-cli-toctou-');
    const toctouPaths = resolveTsubasaPaths(toctouHome);
    const expectedFingerprint = computeDbFingerprint(toctouPaths.dbPath);

    let healthCalls = 0;
    let forwardedFolderPost = false;

    const stubServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        healthCalls += 1;
        if (healthCalls === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'starting up' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            service: 'tsubasa-backend',
            dbFingerprint: expectedFingerprint,
          })
        );
        return;
      }

      if (req.url === '/api/pools' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            pools: [
              {
                id: 1,
                name: 'Default',
                slug: 'default',
                sortOrder: 0,
                driveFolderName: 'Tsubasa',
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

      if (req.url?.startsWith('/api/folders') && req.method === 'POST') {
        forwardedFolderPost = true;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            folder: {
              id: 'fld_toctou',
              poolId: 1,
              virtualPath: '/toctou-ok',
              name: 'toctou-ok',
            },
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = stubServer.address();
    assert.ok(stubAddr && typeof stubAddr !== 'string');

    const toctouLock = acquireWriterLock({
      homeDir: toctouHome,
      command: 'toctou-server',
    });
    toctouLock.updateMetadata({ port: stubAddr.port });

    try {
      const toctouRes = await runCli(['mkdir', '/toctou-ok', '--json'], { homeDir: toctouHome });
      assertJsonCliContract(toctouRes, { expectExitCode: 0 });
      assert.ok(healthCalls >= 2, `Expected >=2 /api/health probes for TOCTOU re-probe, got ${healthCalls}`);
      assert.equal(forwardedFolderPost, true, 'Write must forward to HTTP server after WriterLockError re-probe');
    } finally {
      toctouLock.release();
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }
  });

  it('S4-2 (Bug #4): SIGINT (130) and SIGTERM (143) release data/tsubasa.writer.lock before exiting', async () => {
    const transportUrl = new URL('../../src/cli/transport.ts', import.meta.url).href;

    for (const [signal, expectedCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      const homeDir = allocTempHome(`tsubasa-cli-${signal.toLowerCase()}-`);
      const lockPath = resolveTsubasaPaths(homeDir).writerLockPath;

      const script = `
        import { createCliTransport } from ${JSON.stringify(transportUrl)};
        const transport = await createCliTransport({
          homeDir: ${JSON.stringify(homeDir)},
          local: true,
          write: true,
          noWaitOutbox: true,
        });
        process.stdout.write('LOCK_HELD\\n');
        process.stdin.on('data', (chunk) => {
          const cmd = chunk.toString('utf8').trim();
          if (cmd === 'EMIT_SIGNAL') {
            process.emit(${JSON.stringify(signal)});
          }
        });
        setInterval(() => { void transport; }, 60_000);
      `;

      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: REPO_ROOT_DIR,
          env: { ...process.env, TSUBASA_HOME: homeDir },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );

      const proc = trackCliProcess(child);
      try {
        await proc.waitForOutput('stdout', 'LOCK_HELD');
        assert.equal(readWriterLock(lockPath)?.pid, child.pid, `Expected writer.lock before ${signal}`);

        if (process.platform === 'win32') {
          child.stdin.write('EMIT_SIGNAL\n');
        } else {
          assert.ok(proc.kill(signal));
        }

        const { exitCode, stderr } = await proc.waitForExit(10_000);
        assert.equal(exitCode, expectedCode, `Expected exit code ${expectedCode} on ${signal}; stderr=${stderr}`);
        assert.equal(fs.existsSync(lockPath), false, `writer.lock must be removed after ${signal}`);
      } finally {
        await proc.terminate();
      }
    }
  });

  it('S4-2 (Bug #2): --local outbox wait drains Drive, --no-wait-outbox skips drain, and dead rows emit NDJSON warning (or stay silent under --quiet)', async () => {
    const outboxHome = allocTempHome('tsubasa-cli-outbox-');
    const paths = resolveTsubasaPaths(outboxHome);

    const initRes = await runCli(['status', '--json'], { homeDir: outboxHome });
    assertJsonCliContract(initRes, { expectExitCode: 0 });

    fakeDrive.reset();
    const account = fakeDrive.addAccount({
      accountId: 'outbox_acc_1',
      email: 'outbox.owner@example.com',
      quotaLimitBytes: QUOTA_15GB,
    });

    const oauthDir = path.join(outboxHome, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.writeFileSync(
      path.join(oauthDir, 'outbox_acc_1.json'),
      JSON.stringify({
        installed: {
          client_id: account.clientId,
          client_secret: account.clientSecret,
          redirect_uris: ['http://localhost:3001/api/auth/callback'],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(oauthDir, 'outbox_acc_1.tokens.json'),
      JSON.stringify({
        access_token: account.accessToken,
        refresh_token: account.refreshToken,
        expiry_date: Date.now() + 3_600_000,
      }),
      'utf8'
    );

    const fileA = fakeDrive.seedFile(account.email, {
      id: 'drv_outbox_a',
      name: 'alpha.txt',
      content: 'alpha',
      parents: [account.rootFolderId],
    });
    const fileB = fakeDrive.seedFile(account.email, {
      id: 'drv_outbox_b',
      name: 'beta.txt',
      content: 'beta',
      parents: [account.rootFolderId],
    });
    const fileC = fakeDrive.seedFile(account.email, {
      id: 'drv_outbox_c',
      name: 'gamma.txt',
      content: 'gamma',
      parents: [account.rootFolderId],
    });
    const fileD = fakeDrive.seedFile(account.email, {
      id: 'drv_outbox_d',
      name: 'delta.txt',
      content: 'delta',
      parents: [account.rootFolderId],
    });

    const db = new Database(paths.dbPath);
    try {
      db.prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, 1, ?, 0, ?, 'idle')`
      ).run(account.accountId, account.email, account.displayName, QUOTA_15GB, account.rootFolderId);

      const insertFile = db.prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
         VALUES (?, 1, ?, ?, 5, 'text/plain', ?, ?, 0)`
      );
      insertFile.run('f_a', '/alpha.txt', 'alpha.txt', account.accountId, fileA.id);
      insertFile.run('f_b', '/beta.txt', 'beta.txt', account.accountId, fileB.id);
      insertFile.run('f_c', '/gamma.txt', 'gamma.txt', account.accountId, fileC.id);
      insertFile.run('f_d', '/delta.txt', 'delta.txt', account.accountId, fileD.id);
    } finally {
      db.close();
    }

    const drainRes = await runCli(['--local', 'rm', '/alpha.txt', '--json'], {
      homeDir: outboxHome,
      driveEndpoint: fakeDrive.url,
      driveRetryScale: '0.001',
    });
    const drainCheck = assertJsonCliContract(drainRes, { expectExitCode: 0 });
    assert.equal(drainCheck.stderrRecords.length, 0);
    assert.equal(fakeDrive.getFile(fileA.id)?.trashed, true);

    const noWaitRes = await runCli(['--local', '--no-wait-outbox', 'rm', '/beta.txt', '--json'], {
      homeDir: outboxHome,
      driveEndpoint: fakeDrive.url,
      driveRetryScale: '0.001',
    });
    assertJsonCliContract(noWaitRes, { expectExitCode: 0 });
    assert.equal(fakeDrive.getFile(fileB.id)?.trashed, false);

    const dbClean = new Database(paths.dbPath);
    try {
      dbClean.prepare('DELETE FROM drive_outbox').run();
    } finally {
      dbClean.close();
    }

    const faultId = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${fileC.id}`,
      status: 400,
      reason: 'invalid',
      message: 'Synthetic permanent failure for outbox_drain_warning test',
    });
    try {
      const deadJsonRes = await runCli(['--local', 'rm', '/gamma.txt', '--json'], {
        homeDir: outboxHome,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.001',
      });
      const deadJsonCheck = assertJsonCliContract(deadJsonRes, { expectExitCode: 0 });
      const warningEvents = parseNdjsonLines<{
        event?: string;
        dead?: number;
        timedOut?: boolean;
      }>(deadJsonRes.stderr);
      const drainWarn = warningEvents.find((evt) => evt.event === 'outbox_drain_warning');
      assert.ok(drainWarn, `Expected structured outbox_drain_warning NDJSON event; stderr=${deadJsonRes.stderr}`);
      assert.ok((drainWarn.dead ?? 0) >= 1);
      assert.ok(deadJsonCheck.stderrRecords.length >= 1);
    } finally {
      fakeDrive.removeFault(faultId);
    }

    const quietFaultId = fakeDrive.addFault({
      method: 'PATCH',
      pathPrefix: `/drive/v3/files/${fileD.id}`,
      status: 400,
      reason: 'invalid',
      message: 'Synthetic permanent failure for quiet mode test',
    });
    try {
      const quietRes = await runCli(['--local', '--quiet', 'rm', '/delta.txt'], {
        homeDir: outboxHome,
        driveEndpoint: fakeDrive.url,
        driveRetryScale: '0.001',
      });
      assert.equal(quietRes.exitCode, 0, `stderr=${quietRes.stderr}`);
      assert.equal(quietRes.stderr, '', 'Outbox drain warning must be silent under --quiet');
    } finally {
      fakeDrive.removeFault(quietFaultId);
    }
  });

  it('db backup avoids creating missing DB, rejects --server with exit 2, snapshots active WAL server, and blocks self-overwrite', async () => {
    const missingHome = allocTempHome('tsubasa-cli-db-missing-');
    const missingPaths = resolveTsubasaPaths(missingHome);
    const missingBackupDest = path.join(missingHome, 'backups', 'missing.db');

    const missingRes = await runCli(['db', 'backup', missingBackupDest, '--json'], {
      homeDir: missingHome,
    });
    const missingCheck = assertJsonCliContract(missingRes, { expectExitCode: 6 });
    assert.equal(missingCheck.errorEnvelope?.error.code, 'NOT_FOUND');
    assert.equal(fs.existsSync(missingPaths.dbPath), false);
    assert.equal(fs.existsSync(missingBackupDest), false);

    const dryMissingRes = await runCli(['db', 'backup', missingBackupDest, '--dry-run', '--json'], {
      homeDir: missingHome,
    });
    const dryMissingCheck = assertJsonCliContract(dryMissingRes, { expectExitCode: 6 });
    assert.equal(dryMissingCheck.errorEnvelope?.error.code, 'NOT_FOUND');
    assert.equal(fs.existsSync(missingPaths.dbPath), false);
    assert.equal(fs.existsSync(missingBackupDest), false);

    const deadUrl = await getUnusedLoopbackUrl();
    const deadFlagRes = await runCli(['--server', deadUrl, 'db', 'backup', missingBackupDest, '--json'], {
      homeDir: missingHome,
    });
    const deadFlagCheck = assertJsonCliContract(deadFlagRes, { expectExitCode: 2 });
    assert.equal(deadFlagCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
    assert.equal(fs.existsSync(missingPaths.dbPath), false);

    const deadEnvRes = await runCli(['db', 'backup', missingBackupDest, '--json'], {
      homeDir: missingHome,
      apiUrl: deadUrl,
    });
    const deadEnvCheck = assertJsonCliContract(deadEnvRes, { expectExitCode: 2 });
    assert.equal(deadEnvCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
    assert.equal(fs.existsSync(missingPaths.dbPath), false);

    const server = await env.startServer();
    try {
      const mkRes = await runCli(['mkdir', '/wal-backup-check', '--json'], {
        homeDir: env.homeDir,
      });
      assertJsonCliContract(mkRes, { expectExitCode: 0 });

      const outDir = allocTempHome('tsubasa-cli-db-out-');
      const activeBackupDest = path.join(outDir, 'nested', 'active.db');
      const backupRes = await runCli(['db', 'backup', activeBackupDest, '--json'], {
        homeDir: env.homeDir,
      });
      const backupCheck = assertJsonCliContract<{
        ok: boolean;
        sourceDbPath: string;
        destPath: string;
        sizeBytes: number;
      }>(backupRes, { expectExitCode: 0 });
      assert.equal(backupCheck.stdoutJson?.ok, true);
      assert.ok((backupCheck.stdoutJson?.sizeBytes ?? 0) > 0);
      assert.ok(fs.existsSync(activeBackupDest));

      const verifiedDb = new Database(activeBackupDest, { readonly: true });
      try {
        const integrity = String(verifiedDb.pragma('integrity_check', { simple: true }));
        assert.equal(integrity, 'ok');
        const folderRow = verifiedDb
          .prepare('SELECT virtual_path FROM folders WHERE virtual_path = ?')
          .get('/wal-backup-check') as { virtual_path: string } | undefined;
        assert.equal(folderRow?.virtual_path, '/wal-backup-check');
      } finally {
        verifiedDb.close();
      }

      const liveServerFlagRes = await runCli(
        ['--server', server.url, 'db', 'backup', path.join(outDir, 'blocked.db'), '--json'],
        { homeDir: env.homeDir }
      );
      const liveServerFlagCheck = assertJsonCliContract(liveServerFlagRes, { expectExitCode: 2 });
      assert.equal(liveServerFlagCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
    } finally {
      await server.close();
    }

    const exactSelfRes = await runCli(['db', 'backup', env.dbPath, '--json'], {
      homeDir: env.homeDir,
    });
    const exactSelfCheck = assertJsonCliContract(exactSelfRes, { expectExitCode: 2 });
    assert.equal(exactSelfCheck.errorEnvelope?.error.code, 'USAGE_ERROR');

    const variantSelfPath =
      process.platform === 'win32'
        ? env.dbPath.toUpperCase()
        : path.join(path.dirname(env.dbPath), '.', path.basename(env.dbPath));
    const variantSelfRes = await runCli(['db', 'backup', variantSelfPath, '--json'], {
      homeDir: env.homeDir,
    });
    const variantSelfCheck = assertJsonCliContract(variantSelfRes, { expectExitCode: 2 });
    assert.equal(variantSelfCheck.errorEnvelope?.error.code, 'USAGE_ERROR');

    const linkRoot = allocTempHome('tsubasa-cli-db-link-');
    const linkedDataDir = path.join(linkRoot, 'data-link');
    fs.symlinkSync(
      path.dirname(env.dbPath),
      linkedDataDir,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const linkedDbDest = path.join(linkedDataDir, path.basename(env.dbPath));
    const symlinkSelfRes = await runCli(['db', 'backup', linkedDbDest, '--json'], {
      homeDir: env.homeDir,
    });
    const symlinkSelfCheck = assertJsonCliContract(symlinkSelfRes, { expectExitCode: 2 });
    assert.equal(symlinkSelfCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
  });

  it('missing or unknown subcommands exit 2 USAGE_ERROR under an active writer lock instead of 4 WRITER_LOCK_HELD', async () => {
    const homeDir = allocTempHome('tsubasa-cli-usage-lock-');
    const initRes = await runCli(['status', '--json'], { homeDir });
    assertJsonCliContract(initRes, { expectExitCode: 0 });

    const holder = await spawnExternalLockHolder(homeDir);
    try {
      const invalidInvocations = [
        ['pool', 'bogus', '--json'],
        ['trash', '--json'],
        ['job', 'bogus', '--json'],
        ['account', 'bogus', '--json'],
        ['outbox', '--json'],
        ['share', 'bogus', '--json'],
        ['sync', '--json'],
        ['auth', 'bogus', '--json'],
        ['import', 'tokens', 'bogus', '--json'],
        ['db', 'bogus', '--json'],
        ['download', '/file.bin', '-', '--json'],
      ];

      for (const args of invalidInvocations) {
        const res = await runCli(args, { homeDir });
        const check = assertJsonCliContract(res, { expectExitCode: 2 });
        assert.equal(
          check.errorEnvelope?.error.code,
          'USAGE_ERROR',
          `Expected USAGE_ERROR for ${JSON.stringify(args)}`
        );
      }

      const realWriteRes = await runCli(['pool', 'create', 'BlockedPool', '--json'], { homeDir });
      const realWriteCheck = assertJsonCliContract(realWriteRes, { expectExitCode: 4 });
      assert.equal(realWriteCheck.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');

      const pauseWriteRes = await runCli(['job', 'pause', 'job-test-123', '--json'], { homeDir });
      const pauseWriteCheck = assertJsonCliContract(pauseWriteRes, { expectExitCode: 4 });
      assert.equal(pauseWriteCheck.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
    } finally {
      await holder.stop();
    }
  });

  it('maps HTTP 499 / pause / auth error codes and classifies abort errors accurately', () => {
    const err499 = buildCliErrorFromHttpResponse(499, '');
    assert.equal(err499.code, 'UPLOAD_ABORTED');
    assert.equal(err499.exitCode, EXIT_CODES.CONFLICT);

    for (const code of ['UPLOAD_ABORTED', 'JOB_NOT_PAUSABLE', 'JOB_NOT_ACTIVE', 'JOB_NOT_CANCELLABLE']) {
      assert.equal(mapErrorCodeToExitCode(code), EXIT_CODES.CONFLICT);
    }
    assert.equal(mapErrorCodeToExitCode('AUTH_REQUIRED'), EXIT_CODES.AUTH_UPSTREAM);
    assert.equal(mapErrorCodeToExitCode(undefined, 499), EXIT_CODES.CONFLICT);

    assert.equal(isAbortError(new DOMException('aborted', 'AbortError')), true);
    assert.equal(isAbortError(new CliError('INTERRUPTED', 'Interrupted.')), true);
    assert.equal(isAbortError(new CliError('SERVER_UNREACHABLE', 'down')), false);
    assert.equal(isAbortError(new Error('plain')), false);
    assert.equal(isAbortError(null), false);
  });

  it('HTTP transport preserves AbortError instead of wrapping as SERVER_UNREACHABLE, and listPoolsCached caches per context with rejection eviction', async () => {
    const homeDir = allocTempHome('tsubasa-cli-http-abort-cache-');
    let poolHits = 0;
    const pendingSlowResponses = new Set<http.ServerResponse>();

    const srv = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'test-fp' }));
        return;
      }
      if (req.url === '/api/slow') {
        pendingSlowResponses.add(res);
        res.on('close', () => pendingSlowResponses.delete(res));
        return;
      }
      if (req.url === '/api/pools') {
        poolHits += 1;
        if (poolHits === 1) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'transient failure', code: 'RUNTIME_ERROR' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            pools: [
              {
                id: 1,
                name: 'Main Pool',
                slug: 'main',
                sortOrder: 0,
                driveFolderName: '.tsubasa-pool-1',
                isSharePool: false,
                accountCount: 1,
                fileCount: 0,
                totalBytes: 0,
              },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const serverUrl = await new Promise<string>((resolve, reject) => {
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind test HTTP server'));
          return;
        }
        resolve(`http://127.0.0.1:${addr.port}`);
      });
      srv.on('error', reject);
    });

    const transport = await createCliTransport({ homeDir, server: serverUrl });
    try {
      const domAbort = new AbortController();
      const slowReq1 = transport.request('/api/slow', { signal: domAbort.signal });
      domAbort.abort();
      await assert.rejects(slowReq1, (err: unknown) => {
        assert.equal(isAbortError(err), true);
        assert.equal(err instanceof CliError && err.code === 'SERVER_UNREACHABLE', false);
        return true;
      });

      const interruptedAbort = new AbortController();
      const interruptedReason = new CliError('INTERRUPTED', 'Interrupted.');
      const slowReq2 = transport.request('/api/slow', { signal: interruptedAbort.signal });
      interruptedAbort.abort(interruptedReason);
      await assert.rejects(slowReq2, (err: unknown) => {
        assert.equal(err, interruptedReason);
        assert.equal(isAbortError(err), true);
        return true;
      });

      const ctx1: CliContext = {
        flags: createDefaultGlobalFlags(),
        transport,
        stdout: process.stdout,
        stderr: process.stderr,
        isTTY: false,
      };

      await assert.rejects(() => listPoolsCached(ctx1), /transient failure/);
      assert.equal(poolHits, 1);

      const firstSuccess = await listPoolsCached(ctx1);
      assert.equal(firstSuccess.length, 1);
      assert.equal(firstSuccess[0].slug, 'main');
      assert.equal(poolHits, 2);

      const cachedAgain = await listPoolsCached(ctx1);
      assert.equal(cachedAgain, firstSuccess);
      const resolved = await resolvePoolArg(ctx1, 'main');
      assert.equal(resolved.id, 1);
      assert.equal(poolHits, 2);

      const ctx2: CliContext = {
        flags: createDefaultGlobalFlags(),
        transport,
        stdout: process.stdout,
        stderr: process.stderr,
        isTTY: false,
      };
      await listPoolsCached(ctx2);
      assert.equal(poolHits, 3);
    } finally {
      await transport.close();
      for (const res of pendingSlowResponses) {
        res.destroy();
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('cooperative options.signal abort in local write transport skips outbox drain and releases writer lock cleanly', async () => {
    const homeDir = allocTempHome('tsubasa-cli-coop-abort-');
    const paths = resolveTsubasaPaths(homeDir);
    const transportUrl = new URL('../../src/cli/transport.ts', import.meta.url).href;
    const errorsUrl = new URL('../../src/cli/lib/errors.ts', import.meta.url).href;

    const initRes = await runCli(['--local', 'status', '--json'], { homeDir });
    assertJsonCliContract(initRes, { expectExitCode: 0 });

    const script = `
      import fs from 'node:fs';
      import Database from 'better-sqlite3';
      import { createCliTransport } from ${JSON.stringify(transportUrl)};
      import { CliError } from ${JSON.stringify(errorsUrl)};
      const ac = new AbortController();
      const transport = await createCliTransport({
        homeDir: ${JSON.stringify(homeDir)},
        local: true,
        write: true,
        outboxTimeoutMs: 20000,
        quiet: true,
        signal: ac.signal,
      });
      const db = new Database(${JSON.stringify(paths.dbPath)});
      db.prepare(
        "INSERT OR IGNORE INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state) VALUES ('blocked@example.com', 'blocked@example.com', 'Blocked', 1, 1000000, 0, 'root-blocked', 'idle')"
      ).run();
      db.prepare(
        "INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status, attempts, next_retry_at, created_at, updated_at) VALUES ('outbox-abort-test-1', 'blocked@example.com', 1, 'file_delete', '{}', 'pending', 0, (unixepoch() + 3600) * 1000, unixepoch(), unixepoch())"
      ).run();
      db.close();
      const lockExistedDuringRun = fs.existsSync(${JSON.stringify(paths.writerLockPath)});
      const startedClose = Date.now();
      ac.abort(new CliError('INTERRUPTED', 'Interrupted.'));
      await transport.close();
      const closeDurationMs = Date.now() - startedClose;
      const lockExistsAfterClose = fs.existsSync(${JSON.stringify(paths.writerLockPath)});
      process.stdout.write(JSON.stringify({ lockExistedDuringRun, lockExistsAfterClose, closeDurationMs }) + '\\n');
    `;

    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: REPO_ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TSUBASA_HOME: homeDir },
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });

    assert.equal(exitCode, 0, `stderr:\n${stderr}`);
    const parsed = JSON.parse(stdout.trim()) as {
      lockExistedDuringRun: boolean;
      lockExistsAfterClose: boolean;
      closeDurationMs: number;
    };
    assert.equal(parsed.lockExistedDuringRun, true);
    assert.equal(parsed.lockExistsAfterClose, false);
    assert.ok(
      parsed.closeDurationMs < 5000,
      `Expected aborted close() to skip 20s outbox drain, took ${parsed.closeDurationMs}ms`
    );
    assert.equal(fs.existsSync(paths.writerLockPath), false);
  });
});
