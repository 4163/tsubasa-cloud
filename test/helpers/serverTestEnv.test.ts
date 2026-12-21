import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        assert.equal(process.env[key], 'async-val');
        return 'ok';
      });

      assert.equal(resolved, 'ok');
      assert.equal(process.env[key], 'initial');

      await assert.rejects(
        () =>
          withTempEnv({ [key]: 'failing-val' }, async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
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

  it('matches CURRENT_SCHEMA_VERSION with PRAGMA user_version', () => {
    const userVersion = Number(env.sqlite.pragma('user_version', { simple: true }));
    assert.equal(userVersion, CURRENT_SCHEMA_VERSION);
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

    const enabledPayload = await withTempEnv({ TSUBASA_DEBUG: '1' }, async () => {
      const app = env.createApp({ enableHttpLogger: false });
      const res = await app.request('/api/debug/state');
      assert.equal(res.status, 200);
      return (await res.json()) as DebugStateResponse;
    });

    assert.ok(enabledPayload.drive !== null);
    assert.equal(typeof enabledPayload.drive.outbox.workerStopped, 'boolean');
    assert.equal(Array.isArray(enabledPayload.drive.recentDriveErrors), true);
    assert.equal(enabledPayload.serverCore.sqlite.userVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(enabledPayload.serverCore.sqlite.journalMode, 'wal');
    assert.equal(typeof enabledPayload.serverCore.sqlite.totalChanges, 'number');
    assert.equal(typeof enabledPayload.serverCore.sqlite.walBytes, 'number');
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
    assert.equal(beforeReset.serverCore.sqlite.userVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(beforeReset.serverCore.sqlite.journalMode, 'wal');
    assert.ok(beforeReset.serverCore.sqlite.totalChanges > 0);
    assert.ok(beforeReset.serverCore.sqlite.walBytes >= 0);
    assert.ok(beforeReset.drive !== null);
    assert.equal(typeof beforeReset.drive.outbox.workerStopped, 'boolean');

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
      const health = (await healthRes.json()) as {
        status: string;
        dbFingerprint: string;
        sqlite: { journalMode: string };
      };
      assert.equal(health.status, 'ok');
      assert.equal(health.dbFingerprint, env.dbFingerprint);
      assert.equal(health.sqlite.journalMode, 'wal');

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

    assert.equal(loggedCalls.length, 1);
    const loggedText = loggedCalls[0].map((part) => String(part)).join(' ');
    assert.match(loggedText, /boom-500/);
    assert.match(loggedText, /\n\s+at\s+/);
    assert.ok(loggedText.includes(path.basename(fileURLToPath(import.meta.url))));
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
