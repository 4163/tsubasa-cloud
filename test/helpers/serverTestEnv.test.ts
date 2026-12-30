import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { getPackageRootDir, resolveWriterLockPath } from '../../src/server/paths.js';
import type { DebugStateResponse } from '../../src/server/routes/debug.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
  withTempEnv,
} from './serverTestEnv.js';

const execFileAsync = promisify(execFile);

describe('withTempEnv', () => {
  it('sets, overrides, deletes, and restores env keys for sync callbacks', () => {
    const existingKey = 'TSUBASA_TEST_EXISTING_SYNC';
    const deleteKey = 'TSUBASA_TEST_DELETE_SYNC';
    const freshKey = 'TSUBASA_TEST_FRESH_SYNC';

    process.env[existingKey] = 'before';
    process.env[deleteKey] = 'present';
    delete process.env[freshKey];

    try {
      const value = withTempEnv(
        {
          [existingKey]: 'during',
          [deleteKey]: undefined,
          [freshKey]: 'created',
        },
        () => {
          assert.equal(process.env[existingKey], 'during');
          assert.equal(Object.prototype.hasOwnProperty.call(process.env, deleteKey), false);
          assert.equal(process.env[freshKey], 'created');
          return 42;
        }
      );

      assert.equal(value, 42);
      assert.equal(process.env[existingKey], 'before');
      assert.equal(process.env[deleteKey], 'present');
      assert.equal(Object.prototype.hasOwnProperty.call(process.env, freshKey), false);
    } finally {
      delete process.env[existingKey];
      delete process.env[deleteKey];
      delete process.env[freshKey];
    }
  });

  it('restores env keys when a sync callback throws', () => {
    const key = 'TSUBASA_TEST_THROW_SYNC';
    delete process.env[key];

    assert.throws(
      () =>
        withTempEnv({ [key]: 'transient' }, () => {
          assert.equal(process.env[key], 'transient');
          throw new Error('sync boom');
        }),
      /sync boom/
    );

    assert.equal(Object.prototype.hasOwnProperty.call(process.env, key), false);
  });

  it('keeps overrides across awaits and restores on resolve and reject', async () => {
    const key = 'TSUBASA_TEST_ASYNC';
    process.env[key] = 'initial';

    try {
      const resolved = await withTempEnv({ [key]: 'async-val' }, async () => {
        await Promise.resolve();
        assert.equal(process.env[key], 'async-val');
        return 'ok';
      });

      assert.equal(resolved, 'ok');
      assert.equal(process.env[key], 'initial');

      await assert.rejects(
        () =>
          withTempEnv({ [key]: 'failing-val' }, async () => {
            await Promise.resolve();
            assert.equal(process.env[key], 'failing-val');
            throw new Error('async boom');
          }),
        /async boom/
      );

      assert.equal(process.env[key], 'initial');
    } finally {
      delete process.env[key];
    }
  });
});

describe('src/server/index.ts import isolation', () => {
  it('does not load .env from cwd when imported as a module', async () => {
    const tempCwd = createTempHomeDir('tsubasa-dotenv-test-');
    const repoRoot = getPackageRootDir();
    const serverIndexUrl = pathToFileURL(path.join(repoRoot, 'src', 'server', 'index.ts')).href;
    const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

    fs.writeFileSync(path.join(tempCwd, '.env'), 'TSUBASA_DOTENV_SENTINEL=leaked\n', 'utf8');

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.TSUBASA_DOTENV_SENTINEL;

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          tsxCliPath,
          '-e',
          `import(${JSON.stringify(serverIndexUrl)}).then(() => { console.log(process.env.TSUBASA_DOTENV_SENTINEL ?? ''); });`,
        ],
        {
          cwd: tempCwd,
          env: childEnv,
        }
      );

      assert.equal(stdout.trim(), '');
    } finally {
      await removeTempDir(tempCwd);
    }
  });
});

describe('serverTestEnv and server core contracts', () => {
  let env: ServerTestEnv;
  let CURRENT_SCHEMA_VERSION: number;
  let bumpPoolRevision: (poolId?: number) => number;
  let reserveAccountCapacity: (accountId: string, bytes: number) => () => void;
  let getPooledStorageOverview: typeof import('../../src/server/storage/quota.js').getPooledStorageOverview;
  let getDbTotalChanges: () => number;
  let mapDomainErrorToResponse: typeof import('../../src/server/routes/shared.js').mapDomainErrorToResponse;

  before(async () => {
    env = await createServerTestEnv({ debug: true });

    const [initMod, dbMod, placementMod, quotaMod, sharedMod] = await Promise.all([
      import('../../src/server/db/init.js'),
      import('../../src/server/db/index.js'),
      import('../../src/server/storage/placement.js'),
      import('../../src/server/storage/quota.js'),
      import('../../src/server/routes/shared.js'),
    ]);

    CURRENT_SCHEMA_VERSION = initMod.CURRENT_SCHEMA_VERSION;
    bumpPoolRevision = dbMod.bumpPoolRevision;
    reserveAccountCapacity = placementMod.reserveAccountCapacity;
    getPooledStorageOverview = quotaMod.getPooledStorageOverview;
    getDbTotalChanges = quotaMod.getDbTotalChanges;
    mapDomainErrorToResponse = sharedMod.mapDomainErrorToResponse;
  });

  after(async () => {
    await env?.cleanup();
  });

  it('serves GET /api/health with fingerprint and WAL journal mode', async () => {
    const app = env.createApp({ enableHttpLogger: false });
    const res = await app.request('/api/health');
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      status: string;
      service: string;
      dbFingerprint: string;
      timestamp: number;
      sqlite: { journalMode: string };
    };

    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'tsubasa-backend');
    assert.equal(body.dbFingerprint, env.dbFingerprint);
    assert.equal(body.sqlite.journalMode, 'wal');
    assert.equal(typeof body.timestamp, 'number');
  });

  it('gates GET /api/debug/state behind TSUBASA_DEBUG=1', async () => {
    const unsetStatus = await withTempEnv({ TSUBASA_DEBUG: undefined }, async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const res = await app.request('/api/debug/state');
      return res.status;
    });
    assert.equal(unsetStatus, 404);

    const zeroStatus = await withTempEnv({ TSUBASA_DEBUG: '0' }, async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const res = await app.request('/api/debug/state');
      return res.status;
    });
    assert.equal(zeroStatus, 404);

    const enabledStatus = await withTempEnv({ TSUBASA_DEBUG: '1' }, async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const res = await app.request('/api/debug/state');
      return res.status;
    });
    assert.equal(enabledStatus, 200);
  });

  it('exposes live in-memory state in /api/debug/state and clears it on env.reset()', async () => {
    env.reset();
    const app = env.createApp({ enableHttpLogger: false });

    reserveAccountCapacity('acct-debug-test', 4096);
    await getPooledStorageOverview(1);
    bumpPoolRevision(1);

    const claimRes = await app.request('/api/instance/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instanceId: 'inst-debug-1', ownerKind: 'browser' }),
    });
    assert.equal(claimRes.status, 200);

    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id)
         VALUES ('acct-debug-test', 'acct-debug@example.com', 'Debug Account', 1)`
      )
      .run();

    const beforeResetRes = await app.request('/api/debug/state');
    assert.equal(beforeResetRes.status, 200);
    const beforeReset = (await beforeResetRes.json()) as DebugStateResponse;

    assert.equal(beforeReset.serverCore.inFlightAccountReservations['acct-debug-test'], 4096);
    assert.equal(beforeReset.serverCore.overviewCache.some((entry) => entry.key === '1'), true);
    assert.ok(Number(beforeReset.serverCore.poolRevisions[1]) >= 1);
    assert.ok(beforeReset.serverCore.activeInstanceLease !== null);
    assert.equal(beforeReset.serverCore.activeInstanceLease.instanceId, 'inst-debug-1');
    assert.equal(beforeReset.serverCore.activeInstanceLease.ownerKind, 'browser');
    assert.ok(beforeReset.serverCore.activeInstanceLease.expiresAtMs > Date.now());
    assert.equal(beforeReset.serverCore.sqlite.journalMode, 'wal');
    assert.ok(beforeReset.serverCore.sqlite.totalChanges > 0);
    assert.ok(beforeReset.serverCore.sqlite.walBytes >= 0);

    let extraResetCalled = false;
    env.reset(() => {
      extraResetCalled = true;
    });
    assert.equal(extraResetCalled, true);

    assert.throws(
      () => env.reset(undefined as unknown as () => void),
      TypeError
    );

    const afterResetRes = await app.request('/api/debug/state');
    assert.equal(afterResetRes.status, 200);
    const afterReset = (await afterResetRes.json()) as DebugStateResponse;

    assert.deepEqual(afterReset.serverCore.inFlightAccountReservations, {});
    assert.deepEqual(afterReset.serverCore.overviewCache, []);
    assert.deepEqual(afterReset.serverCore.poolRevisions, {});
    assert.equal(afterReset.serverCore.activeInstanceLease, null);
    assert.equal(afterReset.serverCore.sqlite.userVersion, CURRENT_SCHEMA_VERSION);

    const accountCount = env.sqlite.prepare('SELECT COUNT(*) as c FROM accounts').get() as { c: number };
    assert.equal(accountCount.c, 0);

    const pool1 = env.sqlite.prepare('SELECT id, slug FROM pools WHERE id = 1').get() as
      | { id: number; slug: string }
      | undefined;
    assert.deepEqual(pool1, { id: 1, slug: 'pool-1' });

    assert.ok(getDbTotalChanges() > 0);
    const overviewAfterReset = await getPooledStorageOverview(1);
    assert.equal(overviewAfterReset.poolId, 1);
    assert.equal(overviewAfterReset.totalAccounts, 0);
  });

  it('runs full HTTP startServer() lifecycle twice without closing shared SQLite handle', async () => {
    env.reset();
    const lockPath = resolveWriterLockPath(env.homeDir);

    const server1 = await env.startServer();
    try {
      assert.ok(server1.port > 0);
      assert.equal(server1.hostname, '127.0.0.1');
      assert.equal(server1.url, `http://127.0.0.1:${server1.port}`);

      const healthRes = await fetch(`${server1.url}/api/health`);
      assert.equal(healthRes.status, 200);

      const debugRes = await fetch(`${server1.url}/api/debug/state`);
      assert.equal(debugRes.status, 200);
      const debugState = (await debugRes.json()) as DebugStateResponse;
      assert.ok(debugState.serverCore.writerLock !== null);
      assert.equal(debugState.serverCore.writerLock.pid, process.pid);
      assert.equal(debugState.serverCore.writerLock.port, server1.port);
      assert.equal(debugState.serverCore.writerLock.hostname, '127.0.0.1');
    } finally {
      await server1.close();
    }

    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(env.buildDebugState().serverCore.writerLock, null);
    assert.equal(env.sqlite.open, true);

    const server2 = await env.startServer();
    try {
      const healthRes = await fetch(`${server2.url}/api/health`);
      assert.equal(healthRes.status, 200);

      const debugRes = await fetch(`${server2.url}/api/debug/state`);
      assert.equal(debugRes.status, 200);
      const debugState = (await debugRes.json()) as DebugStateResponse;
      assert.ok(debugState.serverCore.writerLock !== null);
      assert.equal(debugState.serverCore.writerLock.port, server2.port);
    } finally {
      await server2.close();
    }

    assert.equal(fs.existsSync(lockPath), false);
  });

  it('closes unclosed tracked servers and treats repeated cleanup() calls as a no-op', async () => {
    const repoRoot = getPackageRootDir();
    const serverTestEnvUrl = pathToFileURL(path.join(repoRoot, 'test', 'helpers', 'serverTestEnv.ts')).href;
    const pathsUrl = pathToFileURL(path.join(repoRoot, 'src', 'server', 'paths.ts')).href;
    const sentinelKey = 'TSUBASA_CLEANUP_SENTINEL';
    const childEnv: NodeJS.ProcessEnv = { ...process.env, [sentinelKey]: 'original-value' };
    const tempHome = createTempHomeDir('tsubasa-cleanup-test-');

    const script = `
      import fs from 'node:fs';
      import net from 'node:net';
      const { createServerTestEnv } = await import(${JSON.stringify(serverTestEnvUrl)});
      const { resolveWriterLockPath, resolveTsubasaHome } = await import(${JSON.stringify(pathsUrl)});

      const childEnv = await createServerTestEnv({
        homeDir: ${JSON.stringify(tempHome)},
        env: { ${sentinelKey}: 'overridden-value' },
      });
      const lockPath = resolveWriterLockPath(childEnv.homeDir);
      let lockExistsWhileOpen = false;
      let overrideInside = '';
      let homeInside = '';
      let serverPort = 0;
      try {
        const server = await childEnv.startServer();
        serverPort = server.port;
        lockExistsWhileOpen = fs.existsSync(lockPath);
        overrideInside = process.env[${JSON.stringify(sentinelKey)}] ?? '';
        homeInside = resolveTsubasaHome();
      } finally {
        await childEnv.cleanup();
      }

      const portRefused = await new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port: serverPort });
        socket.once('connect', () => {
          socket.destroy();
          resolve(false);
        });
        socket.once('error', (err) => {
          resolve(err && err.code === 'ECONNREFUSED');
        });
      });

      await childEnv.cleanup();

      console.log(JSON.stringify({
        lockExistsWhileOpen,
        overrideInside,
        homeInside,
        homeDir: childEnv.homeDir,
        homeExistsAfter: fs.existsSync(childEnv.homeDir),
        lockExistsAfter: fs.existsSync(lockPath),
        sqliteOpenAfter: childEnv.sqlite.open,
        portRefused,
        envAfter: process.env[${JSON.stringify(sentinelKey)}],
        homeAfter: resolveTsubasaHome(),
      }));
    `;

    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        { cwd: repoRoot, env: childEnv, timeout: 45_000, killSignal: 'SIGKILL' }
      );

      const lastLine = stdout.trim().split(/\r?\n/).pop() ?? '';
      const result = JSON.parse(lastLine) as {
        lockExistsWhileOpen: boolean;
        overrideInside: string;
        homeInside: string;
        homeDir: string;
        homeExistsAfter: boolean;
        lockExistsAfter: boolean;
        sqliteOpenAfter: boolean;
        portRefused: boolean;
        envAfter: string;
        homeAfter: string;
      };

      assert.equal(result.lockExistsWhileOpen, true);
      assert.equal(result.overrideInside, 'overridden-value');
      assert.equal(result.homeInside, result.homeDir);
      assert.equal(result.homeDir, tempHome);
      assert.equal(result.homeExistsAfter, false);
      assert.equal(result.lockExistsAfter, false);
      assert.equal(result.sqliteOpenAfter, false);
      assert.equal(result.portRefused, true);
      assert.equal(result.envAfter, 'original-value');
      assert.notEqual(result.homeAfter, result.homeDir);
    } finally {
      if (fs.existsSync(tempHome)) {
        await removeTempDir(tempHome);
      }
    }
  });

  it('logs full stack trace on HTTP 500 in mapDomainErrorToResponse', async () => {
    const app = new Hono().get('/boom', (c) => {
      return mapDomainErrorToResponse(c, new Error('boom-500'));
    });

    const loggedCalls: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      loggedCalls.push(args);
    };

    try {
      const res = await app.request('/boom');
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, 'boom-500');
    } finally {
      console.error = originalConsoleError;
    }

    const loggedText = loggedCalls.flat().map((part) => String(part)).join(' ');
    assert.match(loggedText, /boom-500/);
    assert.match(loggedText, /\n\s+at\s+/);
  });
});

describe('repository database isolation guards', () => {
  it('rejects createServerTestEnv() when homeDir is inside the repository root', async () => {
    const repoRoot = getPackageRootDir();
    await assert.rejects(
      () => createServerTestEnv({ homeDir: repoRoot }),
      /inside repository root/i
    );
    await assert.rejects(
      () => createServerTestEnv({ homeDir: path.join(repoRoot, 'data') }),
      /inside repository root/i
    );
  });

  it('rejects createServerTestEnv() when cached db/index.ts points outside the new isolated homeDir', async () => {
    const otherTempDir = createTempHomeDir('tsubasa-isolated-mismatch-');
    try {
      for (const overrides of [
        {},
        { TSUBASA_DB_PATH: undefined },
        { TSUBASA_DB_PATH: path.join(otherTempDir, 'custom.db') },
        { TSUBASA_DB_PATH: ':memory:' },
      ]) {
        await assert.rejects(
          () => createServerTestEnv({ homeDir: otherTempDir, env: overrides }),
          /SQLite dbPath .*outside isolated test home/i
        );
      }
      await assert.rejects(
        () => createServerTestEnv({
          homeDir: otherTempDir,
          env: { TSUBASA_DB_PATH: path.join(otherTempDir, '..', 'outside.db') },
        }),
        /TSUBASA_DB_PATH .*outside isolated test home/i
      );
    } finally {
      await removeTempDir(otherTempDir);
    }
  });
});
