import assert from 'node:assert/strict';
import { createDesktopSession, requestDesktopApi } from '../../src/electron/desktopSession.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  probeExistingBackend,
  resolveAttachedRendererUrl,
  resolveHostDbPath,
  startServerHost,
  type ServerHostExitEvent,
  type ServerHostHandle,
} from '../../src/electron/serverHost.js';
import { resolveProbeTimeoutMs } from '../../src/electron/serverProbe.js';
import { shutdownSpawnedServer, startSpawnedDevServer } from '../../src/electron/spawnedServer.js';
import type { AuthCompletedEvent } from '../../src/shared/desktop.js';
import { acquireWriterLock, readWriterLock } from '../../src/server/lock.js';
import {
  computeDbFingerprint,
  getPackageRootDir,
  resolveDbPath,
  resolveWriterLockPath,
} from '../../src/server/paths.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import { createTempHomeDir, removeTempDir, withTempEnv } from '../helpers/serverTestEnv.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const REPO_ROOT = getPackageRootDir();
const DIST_SERVER_ENTRY = path.join(REPO_ROOT, 'dist', 'server', 'index.js');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

interface StubHttpServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

function startStubHttpServer(handler: http.RequestListener): Promise<StubHttpServer> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to resolve stub HTTP server port'));
        return;
      }
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

async function allocateUnusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs = 10_000): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return raceWithTimeout(
    new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    }),
    timeoutMs,
    `child pid ${String(child.pid)} exit`
  );
}

function seedOAuthClientFixture(
  fakeDrive: FakeDriveServer,
  homeDir: string,
  accountId: string,
  email: string,
  authCode: string
): { email: string; clientId: string } {
  const fakeAcc = fakeDrive.addAccount({
    accountId,
    email,
    quotaLimitBytes: QUOTA_15GB,
  });
  fakeDrive.issueAuthCode(authCode, {
    email: fakeAcc.email,
    clientId: fakeAcc.clientId,
    accessToken: fakeAcc.accessToken,
    refreshToken: fakeAcc.refreshToken,
  });

  const oauthsDir = path.join(homeDir, '.oauths');
  fs.mkdirSync(oauthsDir, { recursive: true });
  fs.writeFileSync(
    path.join(oauthsDir, `${accountId}.json`),
    JSON.stringify({
      installed: {
        client_id: fakeAcc.clientId,
        client_secret: fakeAcc.clientSecret,
        redirect_uris: ['http://localhost'],
      },
    }),
    'utf8'
  );
  return { email: fakeAcc.email, clientId: fakeAcc.clientId };
}

describe('S5-2: src/electron/serverHost.ts', () => {
  let fakeDrive: FakeDriveServer;
  const tempDirs: string[] = [];
  const activeStubs = new Set<{ close(): Promise<void> }>();
  const activeHandles = new Set<ServerHostHandle>();
  const activeChildren = new Set<ChildProcess>();

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  function trackStub<T extends { close(): Promise<void> }>(stub: T): T {
    activeStubs.add(stub);
    return stub;
  }

  function trackHandle(handle: ServerHostHandle): ServerHostHandle {
    activeHandles.add(handle);
    return handle;
  }

  async function closeStub(stub: { close(): Promise<void> }): Promise<void> {
    activeStubs.delete(stub);
    await stub.close();
  }

  async function closeHandle(handle: ServerHostHandle): Promise<void> {
    activeHandles.delete(handle);
    await handle.close();
  }

  before(async () => {
    assert.equal(
      fs.existsSync(DIST_SERVER_ENTRY),
      true,
      `Missing compiled server artifact at ${DIST_SERVER_ENTRY}. Run "npm run build:server" first.`
    );
    fakeDrive = await startFakeDriveServer();
  });

  after(async () => {
    for (const handle of Array.from(activeHandles)) {
      await handle.close().catch(() => {});
    }
    activeHandles.clear();

    for (const child of Array.from(activeChildren)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child, 3_000).catch(() => {});
      }
    }
    activeChildren.clear();

    for (const stub of Array.from(activeStubs)) {
      await stub.close().catch(() => {});
    }
    activeStubs.clear();

    await fakeDrive?.close();

    for (const dir of tempDirs) {
      await removeTempDir(dir);
    }
  });

  describe('probeExistingBackend and Finding #4 timeout classification', () => {
    it('classifies free, slow-healthy attach, timeout, occupied HTTP, and non-HTTP TCP sockets accurately', async () => {
      const homeDir = allocTempDir('tsubasa-sh-probe-');
      const expectedFp = computeDbFingerprint(resolveDbPath(homeDir));

      const freePort = await allocateUnusedLoopbackPort();
      const freeResult = await probeExistingBackend(freePort, expectedFp);
      assert.deepEqual(freeResult, { status: 'free' });

      const slowHealthy = trackStub(
        await startStubHttpServer((req, res) => {
          if (req.url === '/api/health') {
            setTimeout(() => {
              if (res.writableEnded) return;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: expectedFp }));
            }, 500);
            return;
          }
          res.writeHead(404);
          res.end();
        })
      );
      try {
        const attachResult = await probeExistingBackend(slowHealthy.port, expectedFp);
        assert.deepEqual(attachResult, { status: 'attach', serverUrl: slowHealthy.url });
      } finally {
        await closeStub(slowHealthy);
      }

      const hungServer = trackStub(
        await startStubHttpServer((_req, _res) => {
          return;
        })
      );
      try {
        const timeoutResult = await probeExistingBackend(hungServer.port, expectedFp, 150);
        assert.deepEqual(timeoutResult, { status: 'timeout' });
      } finally {
        await closeStub(hungServer);
      }

      const wrongFingerprint = trackStub(
        await startStubHttpServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'deadbeef' }));
        })
      );
      try {
        assert.deepEqual(await probeExistingBackend(wrongFingerprint.port, expectedFp), {
          status: 'occupied',
        });
      } finally {
        await closeStub(wrongFingerprint);
      }

      const nonJsonOrError = trackStub(
        await startStubHttpServer((req, res) => {
          if (req.url === '/api/health') {
            res.writeHead(503, { 'Content-Type': 'text/plain' });
            res.end('unavailable');
            return;
          }
          res.writeHead(404);
          res.end();
        })
      );
      try {
        assert.deepEqual(await probeExistingBackend(nonJsonOrError.port, expectedFp), {
          status: 'occupied',
        });
      } finally {
        await closeStub(nonJsonOrError);
      }

      const rawTcpReset = await new Promise<{ port: number; close(): Promise<void> }>((resolve, reject) => {
        const tcp = net.createServer((socket) => {
          socket.destroy();
        });
        tcp.once('error', reject);
        tcp.listen(0, '127.0.0.1', () => {
          tcp.off('error', reject);
          const addr = tcp.address() as net.AddressInfo;
          resolve({
            port: addr.port,
            close: () => new Promise<void>((done) => tcp.close(() => done())),
          });
        });
      });
      trackStub(rawTcpReset);
      try {
        assert.deepEqual(await probeExistingBackend(rawTcpReset.port, expectedFp), {
          status: 'occupied',
        });
      } finally {
        await closeStub(rawTcpReset);
      }
    });
  });

  describe('resolveHostDbPath, TSUBASA_DB_PATH matching, and writer.lock attach', () => {
    it('honors TSUBASA_DB_PATH (including :memory:) and attaches to a backend matching that fingerprint', async () => {
      const homeDir = allocTempDir('tsubasa-sh-dbpath-home-');
      const customDbDir = allocTempDir('tsubasa-sh-dbpath-custom-');
      const customDbPath = path.join(customDbDir, 'custom.sqlite');

      withTempEnv({ TSUBASA_DB_PATH: undefined }, () => {
        assert.equal(resolveHostDbPath(homeDir), path.join(path.resolve(homeDir), 'data', 'tsubasa.db'));
      });

      withTempEnv({ TSUBASA_DB_PATH: ':memory:' }, () => {
        assert.equal(resolveHostDbPath(homeDir), ':memory:');
      });

      await withTempEnv({ TSUBASA_DB_PATH: customDbPath, TSUBASA_RENDERER_URL: undefined }, async () => {
        assert.equal(resolveHostDbPath(homeDir), path.resolve(customDbPath));
        const customFp = computeDbFingerprint(customDbPath);
        assert.notEqual(customFp, computeDbFingerprint(resolveDbPath(homeDir)));

        const stub = trackStub(
          await startStubHttpServer((req, res) => {
            if (req.url === '/api/health') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: customFp }));
              return;
            }
            if (req.url === '/') {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end('<!doctype html><title>Tsubasa</title>');
              return;
            }
            res.writeHead(404);
            res.end();
          })
        );

        try {
          const handle = trackHandle(
            await startServerHost({
              isPackaged: false,
              homeDir,
              packageRoot: REPO_ROOT,
              preferredPort: stub.port,
            })
          );
          assert.equal(handle.mode, 'attached');
          assert.equal(handle.port, stub.port);
          assert.equal(handle.serverUrl, stub.url);
          assert.equal(handle.rendererUrl, `${stub.url}/`);
          await closeHandle(handle);
        } finally {
          await closeStub(stub);
        }
      });
    });

    it('attaches via writer.lock port when preferredPort is free or occupied by another service', async () => {
      const homeDir = allocTempDir('tsubasa-sh-lockattach-');
      const expectedFp = computeDbFingerprint(resolveDbPath(homeDir));

      const backendStub = trackStub(
        await startStubHttpServer((req, res) => {
          if (req.url === '/api/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: expectedFp }));
            return;
          }
          if (req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html></html>');
            return;
          }
          res.writeHead(404);
          res.end();
        })
      );

      const lockHandle = acquireWriterLock({ homeDir, command: 'stub-backend' });
      lockHandle.updateMetadata({ port: backendStub.port, hostname: '127.0.0.1' });

      try {
        const unusedPreferred = await allocateUnusedLoopbackPort();
        await withTempEnv({ TSUBASA_DB_PATH: undefined, TSUBASA_RENDERER_URL: undefined }, async () => {
          const handle = trackHandle(
            await startServerHost({
              isPackaged: false,
              homeDir,
              packageRoot: REPO_ROOT,
              preferredPort: unusedPreferred,
            })
          );
          assert.equal(handle.mode, 'attached');
          assert.equal(handle.port, backendStub.port);
          assert.equal(handle.serverUrl, backendStub.url);
          await closeHandle(handle);
        });
      } finally {
        lockHandle.release();
        await closeStub(backendStub);
      }
    });
  });

  describe('TSUBASA_RENDERER_URL and Vite-vs-static renderer fallback', () => {
    it('selects TSUBASA_RENDERER_URL, static HTML, slow Vite dev HTML (> 350ms), and static fallback in order', async () => {
      const apiOnlyStub = trackStub(
        await startStubHttpServer((req, res) => {
          if (req.url === '/') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
            return;
          }
          res.writeHead(404);
          res.end();
        })
      );

      const staticStub = trackStub(
        await startStubHttpServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html>');
        })
      );

      const slowViteStub = trackStub(
        await startStubHttpServer((_req, res) => {
          setTimeout(() => {
            if (res.writableEnded) return;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><script type="module"></script>');
          }, 500);
        })
      );

      const deadVitePort = await allocateUnusedLoopbackPort();

      try {
        await withTempEnv({ TSUBASA_RENDERER_URL: 'http://127.0.0.1:9999/custom' }, async () => {
          const url = await resolveAttachedRendererUrl(apiOnlyStub.url, {
            viteDevUrl: `${slowViteStub.url}/`,
          });
          assert.equal(url, 'http://127.0.0.1:9999/custom');
        });

        await withTempEnv({ TSUBASA_RENDERER_URL: undefined }, async () => {
          const staticUrl = await resolveAttachedRendererUrl(staticStub.url, {
            viteDevUrl: `${slowViteStub.url}/`,
          });
          assert.equal(staticUrl, `${staticStub.url}/`);

          const viteUrl = await resolveAttachedRendererUrl(apiOnlyStub.url, {
            viteDevUrl: `${slowViteStub.url}/`,
          });
          assert.equal(viteUrl, `${slowViteStub.url}/`);

          const fallbackUrl = await resolveAttachedRendererUrl(apiOnlyStub.url, {
            viteDevUrl: `http://127.0.0.1:${deadVitePort}/`,
          });
          assert.equal(fallbackUrl, `${apiOnlyStub.url}/`);
        });
      } finally {
        await closeStub(apiOnlyStub);
        await closeStub(staticStub);
        await closeStub(slowViteStub);
      }
    });
  });

  describe('occupied-port fallback, hung-port handling, and compiled dist/server/index.js lifecycle', () => {
    it('falls back to an ephemeral port when preferredPort is occupied or hung by an unrelated listener', async () => {
      const homeDir = allocTempDir('tsubasa-sh-occupied-');
      const occupiedStub = trackStub(
        await startStubHttpServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ service: 'other-service' }));
        })
      );
      const hungStub = trackStub(
        await startStubHttpServer((_req, _res) => {
          return;
        })
      );

      try {
        await withTempEnv(
          {
            TSUBASA_DB_PATH: undefined,
            TSUBASA_RENDERER_URL: undefined,
            TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
            TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          },
          async () => {
            const handle1 = trackHandle(
              await startServerHost({
                isPackaged: false,
                homeDir,
                packageRoot: REPO_ROOT,
                preferredPort: occupiedStub.port,
              })
            );
            try {
              assert.equal(handle1.mode, 'spawned');
              assert.notEqual(handle1.port, occupiedStub.port);
              const healthRes = await fetch(`${handle1.serverUrl}/api/health`);
              assert.equal(healthRes.status, 200);
              const health = (await healthRes.json()) as { dbFingerprint: string };
              assert.equal(health.dbFingerprint, computeDbFingerprint(resolveDbPath(homeDir)));
            } finally {
              await closeHandle(handle1);
            }
            assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);

            const handle2 = trackHandle(
              await startServerHost({
                isPackaged: false,
                homeDir,
                packageRoot: REPO_ROOT,
                preferredPort: hungStub.port,
                probeTimeoutMs: 150,
              })
            );
            try {
              assert.equal(handle2.mode, 'spawned');
              assert.notEqual(handle2.port, hungStub.port);
            } finally {
              await closeHandle(handle2);
            }
            assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);
          }
        );
      } finally {
        await closeStub(occupiedStub);
        await closeStub(hungStub);
      }
    });

    it('fails fast instead of spawning a duplicate server when the live writer.lock backend times out on /api/health', async () => {
      const homeDir = allocTempDir('tsubasa-sh-live-timeout-');
      const hungBackend = trackStub(
        await startStubHttpServer((_req, _res) => {
          return;
        })
      );
      const lockHandle = acquireWriterLock({ homeDir, command: 'hung-tsubasa-backend' });
      lockHandle.updateMetadata({ port: hungBackend.port, hostname: '127.0.0.1' });

      try {
        await withTempEnv({ TSUBASA_DB_PATH: undefined }, async () => {
          await assert.rejects(
            () =>
              startServerHost({
                isPackaged: false,
                homeDir,
                packageRoot: REPO_ROOT,
                preferredPort: hungBackend.port,
                probeTimeoutMs: 150,
              }),
            /Timed out probing existing Tsubasa server/
          );
        });
      } finally {
        lockHandle.release();
        await closeStub(hungBackend);
      }
    });

    it('roundtrips tsubasa-server-ready, tsubasa-auth-completed, and tsubasa-server-shutdown IPC and cleans writer.lock', async () => {
      const homeDir = allocTempDir('tsubasa-sh-ipc-');
      fakeDrive.reset();
      const { email } = seedOAuthClientFixture(
        fakeDrive,
        homeDir,
        'ipc-host-acc',
        'ipc-host@example.com',
        'serverhost-oauth-code'
      );

      const authEvents: AuthCompletedEvent[] = [];
      let resolveAuthEvent!: (event: AuthCompletedEvent) => void;
      const authEventPromise = new Promise<AuthCompletedEvent>((resolve) => {
        resolveAuthEvent = resolve;
      });
      const unexpectedExits: ServerHostExitEvent[] = [];

      const freePort = await allocateUnusedLoopbackPort();

      await withTempEnv(
        {
          TSUBASA_DB_PATH: undefined,
          TSUBASA_RENDERER_URL: 'http://127.0.0.1:28301/override',
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
        },
        async () => {
          const handle = trackHandle(
            await startServerHost({
              isPackaged: false,
              homeDir,
              packageRoot: REPO_ROOT,
              preferredPort: freePort,
              onAuthCompleted: (payload) => {
                authEvents.push(payload);
                resolveAuthEvent(payload);
              },
              onUnexpectedExit: (event) => {
                unexpectedExits.push(event);
              },
            })
          );

          try {
            assert.equal(handle.mode, 'spawned');
            await verifyDesktopSession(handle.serverUrl);
            assert.equal(handle.port, freePort);
            assert.equal(handle.rendererUrl, 'http://127.0.0.1:28301/override');

            const lock = readWriterLock(resolveWriterLockPath(homeDir));
            assert.ok(lock !== null);
            assert.equal(lock.port, handle.port);

            const cbRes = await fetch(
              `${handle.serverUrl}/api/auth/callback?code=serverhost-oauth-code&state=${await oauthState(handle.serverUrl, 'ipc-host-acc')}`,
              { redirect: 'manual' }
            );
            assert.equal(cbRes.status, 302);
            await cbRes.body?.cancel().catch(() => {});

            const received = await raceWithTimeout(authEventPromise, 10_000, 'tsubasa-auth-completed IPC');
            assert.equal(received.seq, 1);
            assert.ok(received.authGeneration.length > 0);
            assert.equal(received.account, email);
            assert.equal(received.poolId, 1);
            assert.equal(received.conflicts, 0);
            assert.equal(authEvents.length, 1);
          } finally {
            await closeHandle(handle);
          }

          assert.equal(unexpectedExits.length, 0, 'Intentional close() must not trigger onUnexpectedExit');
          assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);
          assert.deepEqual(
            await probeExistingBackend(freePort, computeDbFingerprint(resolveDbPath(homeDir))),
            { status: 'free' }
          );
        }
      );
    });

    it('detects mid-session spawned-server crash after ready without firing twice on subsequent close()', async () => {
      const homeDir = allocTempDir('tsubasa-sh-crash-');
      const freePort = await allocateUnusedLoopbackPort();

      const unexpectedExits: ServerHostExitEvent[] = [];
      let resolveCrash!: (event: ServerHostExitEvent) => void;
      const crashPromise = new Promise<ServerHostExitEvent>((resolve) => {
        resolveCrash = resolve;
      });

      const loggedErrors: unknown[][] = [];
      const originalConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        loggedErrors.push(args);
      };

      try {
        await withTempEnv(
          {
            TSUBASA_DB_PATH: undefined,
            TSUBASA_RENDERER_URL: undefined,
            TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
            TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          },
          async () => {
            const handle = trackHandle(
              await startServerHost({
                isPackaged: false,
                homeDir,
                packageRoot: REPO_ROOT,
                preferredPort: freePort,
                onUnexpectedExit: (event) => {
                  unexpectedExits.push(event);
                  resolveCrash(event);
                },
              })
            );

            try {
              const lock = readWriterLock(resolveWriterLockPath(homeDir));
              assert.ok(lock !== null && Number.isInteger(lock.pid));

              process.kill(lock.pid, 'SIGKILL');

              const crashEvent = await raceWithTimeout(
                crashPromise,
                10_000,
                'mid-session onUnexpectedExit'
              );
              assert.equal(
                crashEvent.code !== 0 || crashEvent.signal !== null,
                true,
                `Expected non-zero exit code or signal, got ${JSON.stringify(crashEvent)}`
              );
              assert.equal(unexpectedExits.length, 1);
              assert.equal(
                loggedErrors.some((args) => /exited unexpectedly/i.test(String(args[0]))),
                true
              );
            } finally {
              await closeHandle(handle);
            }

            assert.equal(unexpectedExits.length, 1);
          }
        );
      } finally {
        console.error = originalConsoleError;
      }
    });

    it('keeps attached-mode close() non-destructive and surfaces OAuth via /api/instance/heartbeat lastAuthCompleted', async () => {
      const homeDir = allocTempDir('tsubasa-sh-attached-oauth-');
      fakeDrive.reset();
      const { email } = seedOAuthClientFixture(
        fakeDrive,
        homeDir,
        'attached-acc',
        'attached@example.com',
        'attached-oauth-code'
      );

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TSUBASA_HOME: homeDir,
        PORT: '0',
        TSUBASA_HOSTNAME: '127.0.0.1',
        TSUBASA_SERVE_STATIC: '0',
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      };
      delete childEnv.TSUBASA_DB_PATH;

      const standalone = spawn(process.execPath, [DIST_SERVER_ENTRY], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: childEnv,
      });
      activeChildren.add(standalone);

      let stderr = '';
      standalone.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const ready = await raceWithTimeout(
        new Promise<{ port: number; url: string }>((resolve, reject) => {
          const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            reject(new Error(`Standalone exited early (code=${String(code)}, signal=${String(signal)}): ${stderr}`));
          };
          const onMsg = (msg: unknown) => {
            if (msg && typeof msg === 'object' && (msg as { type?: unknown }).type === 'tsubasa-server-ready') {
              standalone.off('exit', onExit);
              standalone.off('message', onMsg);
              resolve(msg as { port: number; url: string });
            }
          };
          standalone.once('exit', onExit);
          standalone.on('message', onMsg);
        }),
        15_000,
        'standalone tsubasa-server-ready'
      );

      const viteStub = trackStub(
        await startStubHttpServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<!doctype html><title>Vite Dev</title>');
        })
      );

      try {
        await withTempEnv({ TSUBASA_DB_PATH: undefined, TSUBASA_RENDERER_URL: undefined }, async () => {
          const ipcAuthEvents: AuthCompletedEvent[] = [];
          const handle = trackHandle(
            await startServerHost({
              isPackaged: false,
              homeDir,
              packageRoot: REPO_ROOT,
              preferredPort: ready.port,
              viteDevUrl: `${viteStub.url}/`,
              onAuthCompleted: (payload) => {
                ipcAuthEvents.push(payload);
              },
            })
          );

          assert.equal(handle.mode, 'attached');
          await verifyDesktopSession(handle.serverUrl);
          assert.equal(handle.port, ready.port);
          assert.equal(handle.rendererUrl, `${viteStub.url}/`);

          const { proof } = await requestDesktopApi<{ proof: string }>(handle.serverUrl, '/api/lan/desktop-session', 'POST', { visible: true }, { 'Sec-Tsubasa-Electron': '1' });
          const claimRes = await fetch(`${handle.serverUrl}/api/instance/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-tsubasa-electron-proof': proof },
            body: JSON.stringify({ instanceId: 'electron-attached-1', ownerKind: 'electron' }),
          });
          assert.equal(claimRes.status, 200);
          const claimBody = (await claimRes.json()) as { authGeneration: string; lastAuthCompleted: unknown };
          assert.ok(claimBody.authGeneration.length > 0);
          assert.equal(claimBody.lastAuthCompleted, null);

          const cbRes = await fetch(
            `${handle.serverUrl}/api/auth/callback?code=attached-oauth-code&state=${await oauthState(handle.serverUrl, 'attached-acc')}`,
            { redirect: 'manual' }
          );
          assert.equal(cbRes.status, 302);
          await cbRes.body?.cancel().catch(() => {});

          assert.equal(ipcAuthEvents.length, 0);

          const hbRes = await fetch(`${handle.serverUrl}/api/instance/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-tsubasa-electron-proof': proof },
            body: JSON.stringify({ instanceId: 'electron-attached-1', ownerKind: 'electron' }),
          });
          assert.equal(hbRes.status, 200);
          const hbBody = (await hbRes.json()) as {
            active: boolean;
            authGeneration: string;
            lastAuthCompleted: AuthCompletedEvent | null;
          };
          assert.equal(hbBody.active, true);
          assert.equal(hbBody.authGeneration, claimBody.authGeneration);
          assert.deepEqual(hbBody.lastAuthCompleted, {
            authGeneration: claimBody.authGeneration,
            seq: 1,
            account: email,
            poolId: 1,
            conflicts: 0,
          });

          await requestDesktopApi(handle.serverUrl, '/api/lan/desktop-session', 'DELETE', undefined, { 'x-tsubasa-electron-proof': proof });
          await closeHandle(handle);

          const stillAliveRes = await fetch(`${ready.url}/api/health`);
          assert.equal(stillAliveRes.status, 200);
          await stillAliveRes.body?.cancel().catch(() => {});
          assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), true);
        });
      } finally {
        await closeStub(viteStub);
        if (standalone.exitCode === null && standalone.signalCode === null) {
          standalone.send({ type: 'tsubasa-server-shutdown' });
          const code = await waitForChildExit(standalone, 10_000);
          assert.equal(code, 0);
        }
        activeChildren.delete(standalone);
        assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);
      }
    });
  });

  describe('probe timeout clamping, spawned shutdown races, and packaged TSUBASA_DB_PATH parity', () => {
    it('clamps positive fractional probe timeouts in (0, 1) to 1ms and falls back on non-positive values', () => {
      assert.equal(resolveProbeTimeoutMs(0.5, 2_000), 1);
      assert.equal(resolveProbeTimeoutMs(0.01, 2_000), 1);
      assert.equal(resolveProbeTimeoutMs(1.9, 2_000), 1);
      assert.equal(resolveProbeTimeoutMs(150.7, 2_000), 150);
      assert.equal(resolveProbeTimeoutMs(0, 2_000), 2_000);
      assert.equal(resolveProbeTimeoutMs(-10, 2_000), 2_000);
      assert.equal(resolveProbeTimeoutMs(Number.NaN, 2_000), 2_000);
      assert.equal(resolveProbeTimeoutMs(Number.POSITIVE_INFINITY, 2_000), 2_000);
      assert.equal(resolveProbeTimeoutMs(undefined, 2_000), 2_000);
    });

    it('re-sends shutdown on late tsubasa-server-ready during pre-ready shutdown and cleans listeners', async () => {
      const childScript = [
        'let readySent = false;',
        'let ignoredPreReadyShutdown = false;',
        'process.on("message", (msg) => {',
        '  if (msg && msg.type === "tsubasa-server-shutdown") {',
        '    if (!readySent) {',
        '      ignoredPreReadyShutdown = true;',
        '      return;',
        '    }',
        '    process.exit(ignoredPreReadyShutdown ? 0 : 7);',
        '  }',
        '});',
        'setTimeout(() => {',
        '  readySent = true;',
        '  process.send({ type: "tsubasa-server-ready", port: 12345, url: "http://127.0.0.1:12345" });',
        '}, 120);',
        'setTimeout(() => process.exit(42), 10000);',
      ].join('\n');

      const child = spawn(process.execPath, ['-e', childScript], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      activeChildren.add(child);

      try {
        await raceWithTimeout(
          new Promise<void>((resolve, reject) => {
            child.once('spawn', () => resolve());
            child.once('error', reject);
          }),
          5_000,
          'pre-ready child spawn'
        );

        const startedAt = Date.now();
        await raceWithTimeout(shutdownSpawnedServer(child, 5_000), 4_000, 'pre-ready shutdown');
        const elapsedMs = Date.now() - startedAt;

        assert.equal(child.exitCode, 0);
        assert.equal(child.signalCode, null);
        assert.equal(elapsedMs < 3_500, true, `Expected late-ready shutdown < 3500ms, got ${elapsedMs}ms`);
        assert.equal(child.listenerCount('exit'), 0);
        assert.equal(child.listenerCount('message'), 0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForChildExit(child, 3_000).catch(() => {});
        }
        activeChildren.delete(child);
      }
    });

    it('falls back immediately to SIGTERM when IPC is not connected instead of waiting for shutdown timeout', async () => {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);'], {
        stdio: 'ignore',
      });
      activeChildren.add(child);

      try {
        await raceWithTimeout(
          new Promise<void>((resolve, reject) => {
            child.once('spawn', () => resolve());
            child.once('error', reject);
          }),
          5_000,
          'disconnected child spawn'
        );

        assert.equal(child.connected, false);
        const startedAt = Date.now();
        await raceWithTimeout(shutdownSpawnedServer(child, 5_000), 3_000, 'disconnected child shutdown');
        const elapsedMs = Date.now() - startedAt;

        assert.equal(child.exitCode !== null || child.signalCode !== null, true);
        assert.equal(elapsedMs < 2_500, true, `Expected immediate SIGTERM fallback < 2500ms, got ${elapsedMs}ms`);
        assert.equal(child.listenerCount('exit'), 0);
        assert.equal(child.listenerCount('message'), 0);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForChildExit(child, 3_000).catch(() => {});
        }
        activeChildren.delete(child);
      }
    });

    it('shuts down timed-out spawned servers cleanly without unhandled error events or unexpected exit callbacks', async () => {
      const homeDir = allocTempDir('tsubasa-sh-timeout-home-');
      const fakePkgRoot = allocTempDir('tsubasa-sh-timeout-pkg-');
      const fakeServerDir = path.join(fakePkgRoot, 'dist', 'server');
      fs.mkdirSync(fakeServerDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeServerDir, 'index.js'),
        [
          'setTimeout(() => {',
          '  if (typeof process.disconnect === "function" && process.connected) {',
          '    process.disconnect();',
          '  }',
          '}, 40);',
          'setTimeout(() => {}, 30000);',
        ].join('\n'),
        'utf8'
      );

      const unexpectedExits: ServerHostExitEvent[] = [];
      const freePort = await allocateUnusedLoopbackPort();
      const startedAt = Date.now();

      await assert.rejects(
        () =>
          startSpawnedDevServer({
            homeDir,
            packageRoot: fakePkgRoot,
            staticDir: path.join(fakePkgRoot, 'dist'),
            preferredPort: freePort,
            readyTimeoutMs: 150,
            shutdownTimeoutMs: 5_000,
            onUnexpectedExit: (event) => {
              unexpectedExits.push(event);
            },
          }),
        /Timed out waiting for Tsubasa server startup/
      );

      const elapsedMs = Date.now() - startedAt;
      assert.equal(elapsedMs < 3_000, true, `Expected timed-out server shutdown < 3000ms, got ${elapsedMs}ms`);
      assert.equal(unexpectedExits.length, 0);
    });

    it('honors TSUBASA_DB_PATH in packaged embedded mode while keeping writer.lock and .oauths under homeDir', async () => {
      const homeDir = allocTempDir('tsubasa-sh-packaged-home-');
      const staleHomeDir = allocTempDir('tsubasa-sh-packaged-stale-');
      const customDbDir = allocTempDir('tsubasa-sh-packaged-db-');
      const scriptDir = allocTempDir('tsubasa-sh-packaged-script-');
      const customDbPath = path.join(customDbDir, 'packaged-custom.sqlite');
      const freePort = await allocateUnusedLoopbackPort();

      const serverHostUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'electron', 'serverHost.ts')).href;
      const desktopSessionUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'electron', 'desktopSession.ts')).href;
      const pathsUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'server', 'paths.ts')).href;
      const scriptPath = path.join(scriptDir, 'verify-packaged-db-path.mts');

      fs.writeFileSync(
        scriptPath,
        [
          'import assert from "node:assert/strict";',
          'import fs from "node:fs";',
          'import path from "node:path";',
          `import { resolveHostDbPath, startServerHost } from ${JSON.stringify(serverHostUrl)};`,
          `import { createDesktopSession, requestDesktopApi } from ${JSON.stringify(desktopSessionUrl)};`,
          `import { computeDbFingerprint, resolveOAuthsDir, resolveWriterLockPath, setTsubasaHomeOverride } from ${JSON.stringify(pathsUrl)};`,
          `const homeDir = ${JSON.stringify(homeDir)};`,
          `const staleHomeDir = ${JSON.stringify(staleHomeDir)};`,
          `const customDbPath = ${JSON.stringify(customDbPath)};`,
          `const packageRoot = ${JSON.stringify(REPO_ROOT)};`,
          `const preferredPort = ${String(freePort)};`,
          'setTsubasaHomeOverride(staleHomeDir);',
          'const handle = await startServerHost({',
          '  isPackaged: true,',
          '  homeDir,',
          '  packageRoot,',
          '  preferredPort,',
          '});',
          'try {',
          '  assert.equal(handle.mode, "embedded");',
          '  const desktop = await createDesktopSession(handle.serverUrl);',
          '  try {',
          '    assert.equal((await desktop.status()).isLoopback, true);',
          '    await Promise.all([desktop.setVisible(true), desktop.setVisible(false)]);',
          '  } finally { await desktop.close(); }',
          '  assert.equal(fs.existsSync(customDbPath), true);',
          '  assert.equal(fs.existsSync(path.join(homeDir, "data", "tsubasa.db")), false);',
          '  assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), true);',
          '  assert.equal(resolveOAuthsDir(), path.join(path.resolve(homeDir), ".oauths"));',
          '  const res = await fetch(`${handle.serverUrl}/api/health`);',
          '  assert.equal(res.status, 200);',
          '  const body = (await res.json()) as { dbFingerprint: string };',
          '  assert.equal(body.dbFingerprint, computeDbFingerprint(resolveHostDbPath(homeDir)));',
          '} finally {',
          '  await handle.close();',
          '}',
          'assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);',
        ].join('\n'),
        'utf8'
      );

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TSUBASA_HOME: staleHomeDir,
        TSUBASA_DB_PATH: customDbPath,
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
      };
      delete childEnv.TSUBASA_RENDERER_URL;

      const child = spawn(process.execPath, [TSX_CLI, scriptPath], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      activeChildren.add(child);

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      try {
        const exitCode = await waitForChildExit(child, 20_000);
        assert.equal(
          exitCode,
          0,
          `Isolated packaged TSUBASA_DB_PATH check failed (code=${String(exitCode)}):\nstdout:\n${stdout}\nstderr:\n${stderr}`
        );
        assert.equal(fs.existsSync(customDbPath), true);
        assert.equal(fs.existsSync(path.join(homeDir, 'data', 'tsubasa.db')), false);
        assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForChildExit(child, 3_000).catch(() => {});
        }
        activeChildren.delete(child);
      }
    });
  });
});

async function oauthState(serverUrl: string, accountId: string): Promise<string> {
  const res = await fetch(`${serverUrl}/api/accounts/auth-url/${encodeURIComponent(accountId)}`);
  if (!res.ok) throw new Error(`Cannot issue OAuth URL: ${res.status}`);
  const data = await res.json() as { url: string };
  const state = new URL(data.url).searchParams.get('state');
  if (!state) throw new Error('Missing OAuth state');
  return state;
}

async function verifyDesktopSession(serverUrl: string): Promise<void> {
  const session = await createDesktopSession(serverUrl);
  try {
    assert.equal((await session.status()).isLoopback, true);
    const show = session.setVisible(true);
    const hide = session.setVisible(false);
    await Promise.all([show, hide]);
    await session.setVisible(true);
    await session.setVisible(false);
  } finally {
    await session.close();
  }
}
