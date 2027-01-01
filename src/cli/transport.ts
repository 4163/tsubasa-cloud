import {
  computeDbFingerprint,
  resolveTsubasaPaths,
  setTsubasaHomeOverride,
  type TsubasaPaths,
} from '../server/paths.js';
import {
  acquireWriterLock,
  readWriterLock,
  WriterLockError,
  type WriterLockHandle,
} from '../server/lock.js';
import { getDefaultServerPort, isValidPort } from '../server/ports.js';
import {
  buildCliErrorFromHttpResponse,
  CliError,
  EXIT_CODES,
  isAbortError,
} from './lib/errors.js';
import { formatStderrEvent } from './lib/format.js';
import type {
  CliTransport,
  OAuthCallbackResult,
  TransportOptions,
} from './lib/transportTypes.js';

type ProbeOnlyTransportOptions = Pick<TransportOptions, 'homeDir' | 'server' | 'local'> & {
  skipServerProbe?: boolean;
};

type ResolvedTransportTarget = {
  paths: TsubasaPaths;
  dbFingerprint: string;
} & (
  | { mode: 'http'; serverUrl: string; isExplicitServer: boolean }
  | { mode: 'local'; serverUrl: null; isExplicitServer: false; allowHttpFallback: boolean }
);

interface HealthResponse {
  service?: unknown;
  dbFingerprint?: unknown;
}

const AUTO_PROBE_TIMEOUT_MS = 250;
const EXPLICIT_SERVER_TIMEOUT_MS = 2_000;

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

function getDefaultServerUrl(): string {
  return `http://127.0.0.1:${getDefaultServerPort()}`;
}

function getAutoProbeCandidateUrls(writerLockPath: string): string[] {
  const defaultUrl = getDefaultServerUrl();
  const lockPort = readWriterLock(writerLockPath)?.port;
  const lockUrl = isValidPort(lockPort) ? `http://127.0.0.1:${lockPort}` : null;
  const hasExplicitEnvPort = Boolean(process.env.PORT?.trim());

  const ordered = hasExplicitEnvPort ? [defaultUrl, lockUrl] : [lockUrl, defaultUrl];
  const unique: string[] = [];
  for (const url of ordered) {
    if (url && !unique.includes(url)) {
      unique.push(url);
    }
  }
  return unique;
}

async function probeAutoServer(
  writerLockPath: string,
  expectedFingerprint: string
): Promise<string | null> {
  for (const candidateUrl of getAutoProbeCandidateUrls(writerLockPath)) {
    const probe = await probeHealth(candidateUrl, AUTO_PROBE_TIMEOUT_MS);
    if (probe.ok && probe.dbFingerprint === expectedFingerprint) {
      return candidateUrl;
    }
  }
  return null;
}

async function probeHealth(
  baseUrl: string,
  timeoutMs: number
): Promise<{ ok: true; dbFingerprint: string | null } | { ok: false; reason: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, reason: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as HealthResponse;
    if (body?.service !== 'tsubasa-backend') {
      return { ok: false, reason: 'Target is not a Tsubasa backend' };
    }
    const fingerprint = typeof body.dbFingerprint === 'string' ? body.dbFingerprint : null;
    return { ok: true, dbFingerprint: fingerprint };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function parseResponseJsonOrThrow<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    throw buildCliErrorFromHttpResponse(response.status, text);
  }

  if (text.length === 0) {
    return null as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return { error: text } as T;
  }
}

interface ManagedWriterLock {
  release(): void;
}

function guardLocalServerConsole(options: { json?: boolean; quiet?: boolean }): () => void {
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const noop = () => {};

  if (options.json || options.quiet) {
    console.log = noop;
    console.info = noop;
    console.warn = noop;
    console.error = noop;
  } else {
    console.log = (...args: unknown[]) => origError(...args);
    console.info = (...args: unknown[]) => origError(...args);
  }

  let restored = false;
  return () => {
    if (restored) {
      return;
    }
    restored = true;
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
  };
}

function bindWriterLockCleanup(
  lock: WriterLockHandle,
  getSqlite?: () => { close(): unknown } | null,
  signal?: AbortSignal
): ManagedWriterLock {
  let active: WriterLockHandle | null = lock;
  let signalsArmed = false;

  const cleanupForSignal = (exitCode: number) => {
    try {
      getSqlite?.()?.close();
    } catch {
    }
    release();
    process.exit(exitCode);
  };

  const onExit = () => {
    release();
  };
  const onSigInt = () => {
    cleanupForSignal(130);
  };
  const onSigTerm = () => {
    cleanupForSignal(143);
  };

  const armSignalListeners = () => {
    if (!active || signalsArmed) {
      return;
    }
    signalsArmed = true;
    process.prependOnceListener('SIGINT', onSigInt);
    process.prependOnceListener('SIGTERM', onSigTerm);
  };

  const onAbort = () => {
    queueMicrotask(armSignalListeners);
  };

  const release = () => {
    if (!active) {
      return;
    }
    const handle = active;
    active = null;
    process.off('exit', onExit);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    signal?.removeEventListener('abort', onAbort);
    handle.release();
  };

  process.once('exit', onExit);
  if (!signal) {
    armSignalListeners();
  } else if (signal.aborted) {
    queueMicrotask(armSignalListeners);
  } else {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return { release };
}

async function backupSqliteDatabase(
  dbPath: string,
  destPath: string,
  isExplicitServer: boolean
): Promise<void> {
  if (isExplicitServer) {
    throw new CliError(
      'USAGE_ERROR',
      'db backup cannot run against a remote --server target; run it locally on the database host.',
      { exitCode: EXIT_CODES.USAGE }
    );
  }
  const { default: Database } = await import('better-sqlite3');
  const snapshot = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    snapshot.pragma('busy_timeout = 5000');
    await snapshot.backup(destPath);
  } finally {
    snapshot.close();
  }
}

function createHttpTransport(
  serverUrl: string,
  paths: TsubasaPaths,
  dbFingerprint: string,
  isExplicitServer: boolean
): CliTransport {
  const request = async (requestPath: string, init?: RequestInit): Promise<Response> => {
    const normalizedPath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
    try {
      return await fetch(`${serverUrl}${normalizedPath}`, init);
    } catch (err) {
      if (init?.signal?.aborted || isAbortError(err)) {
        throw init?.signal?.reason ?? err;
      }
      throw new CliError(
        'SERVER_UNREACHABLE',
        `Failed to reach Tsubasa server at ${serverUrl}: ${err instanceof Error ? err.message : String(err)}`,
        {
          exitCode: EXIT_CODES.AUTH_UPSTREAM,
          hint: 'Verify the server is running or pass --local for standalone execution.',
        }
      );
    }
  };

  return {
    mode: 'http',
    serverUrl,
    homeDir: paths.homeDir,
    dbPath: paths.dbPath,
    oauthsDir: paths.oauthsDir,
    dbFingerprint,
    request,
    async requestJson<T = unknown>(requestPath: string, init?: RequestInit): Promise<T> {
      const response = await request(requestPath, init);
      return parseResponseJsonOrThrow<T>(response);
    },
    async handleOAuthCallback(): Promise<OAuthCallbackResult> {
      throw new CliError(
        'USAGE_ERROR',
        'Local OAuth callback exchange is only available in standalone --local mode.',
        { exitCode: EXIT_CODES.USAGE }
      );
    },
    async backupDatabase(destPath: string): Promise<void> {
      await backupSqliteDatabase(paths.dbPath, destPath, isExplicitServer);
    },
    async close(): Promise<void> {},
  };
}

async function resolveTransportTarget(
  options: ProbeOnlyTransportOptions
): Promise<ResolvedTransportTarget> {
  if (options.homeDir) {
    setTsubasaHomeOverride(options.homeDir);
  }

  const paths = resolveTsubasaPaths(options.homeDir);
  const dbFingerprint = computeDbFingerprint(paths.dbPath);

  const serverFlag = options.server?.trim();
  const rawExplicitServer = serverFlag || process.env.TSUBASA_API_URL?.trim() || '';
  const local = options.local || (!serverFlag && process.env.TSUBASA_TRANSPORT?.trim() === 'local');
  if (rawExplicitServer && local) {
    throw new CliError(
      'USAGE_ERROR',
      options.local
        ? 'Cannot combine --server / TSUBASA_API_URL with --local.'
        : 'Cannot combine TSUBASA_API_URL with TSUBASA_TRANSPORT=local.',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  if (rawExplicitServer) {
    const explicitUrl = normalizeBaseUrl(rawExplicitServer);
    if (options.skipServerProbe) {
      return {
        paths,
        dbFingerprint,
        mode: 'http',
        serverUrl: explicitUrl,
        isExplicitServer: true,
      };
    }
    const probe = await probeHealth(explicitUrl, EXPLICIT_SERVER_TIMEOUT_MS);
    if (!probe.ok) {
      throw new CliError(
        'SERVER_UNREACHABLE',
        `Tsubasa server at ${explicitUrl} is unreachable (${probe.reason}).`,
        {
          exitCode: EXIT_CODES.AUTH_UPSTREAM,
          hint: 'Start the server or remove --server / TSUBASA_API_URL to allow local execution.',
        }
      );
    }
    return {
      paths,
      dbFingerprint,
      mode: 'http',
      serverUrl: explicitUrl,
      isExplicitServer: true,
    };
  }

  if (!local && !options.skipServerProbe) {
    const discoveredUrl = await probeAutoServer(paths.writerLockPath, dbFingerprint);
    if (discoveredUrl) {
      return {
        paths,
        dbFingerprint,
        mode: 'http',
        serverUrl: discoveredUrl,
        isExplicitServer: false,
      };
    }
  }

  return {
    paths,
    dbFingerprint,
    mode: 'local',
    serverUrl: null,
    isExplicitServer: false,
    allowHttpFallback: !local,
  };
}

export async function createProbeOnlyTransport(
  options: ProbeOnlyTransportOptions = {}
): Promise<CliTransport> {
  const target = await resolveTransportTarget(options);

  const unsupported = async (): Promise<never> => {
    throw new CliError('RUNTIME_ERROR', 'Probe-only transport does not execute API requests.', {
      exitCode: EXIT_CODES.RUNTIME,
    });
  };

  return {
    mode: target.mode,
    serverUrl: target.serverUrl,
    homeDir: target.paths.homeDir,
    dbPath: target.paths.dbPath,
    oauthsDir: target.paths.oauthsDir,
    dbFingerprint: target.dbFingerprint,
    request: unsupported,
    requestJson: unsupported,
    handleOAuthCallback: unsupported,
    async backupDatabase(destPath: string): Promise<void> {
      await backupSqliteDatabase(target.paths.dbPath, destPath, target.isExplicitServer);
    },
    async close(): Promise<void> {},
  };
}

export async function createCliTransport(options: TransportOptions = {}): Promise<CliTransport> {
  const target = await resolveTransportTarget(options);
  const { paths, dbFingerprint } = target;

  if (target.mode === 'http') {
    return createHttpTransport(target.serverUrl, paths, dbFingerprint, target.isExplicitServer);
  }

  let openedSqlite: { close(): unknown } | null = null;
  let writerLock: ManagedWriterLock | null = null;
  const releaseWriterLock = () => {
    writerLock?.release();
    writerLock = null;
  };
  let restoreConsole: (() => void) | null = null;

  const switchToHttpFallback = (discoveredUrl: string): CliTransport => {
    try {
      openedSqlite?.close();
    } catch {
    }
    openedSqlite = null;
    restoreConsole?.();
    restoreConsole = null;
    return createHttpTransport(discoveredUrl, paths, dbFingerprint, false);
  };

  if (options.write) {
    try {
      const handle = acquireWriterLock({
        homeDir: paths.homeDir,
        command: process.argv.join(' '),
        cwd: process.cwd(),
      });
      writerLock = bindWriterLockCleanup(handle, () => openedSqlite, options.signal);
    } catch (err) {
      if (err instanceof WriterLockError) {
        if (target.allowHttpFallback) {
          const discoveredUrl = await probeAutoServer(paths.writerLockPath, dbFingerprint);
          if (discoveredUrl) {
            return createHttpTransport(discoveredUrl, paths, dbFingerprint, false);
          }
        }
        throw new CliError('WRITER_LOCK_HELD', err.message, {
          exitCode: EXIT_CODES.CONFLICT,
          details: err.holder,
          hint: 'Wait for the active Tsubasa server or CLI write command to finish.',
        });
      }
      throw err;
    }

    if (target.allowHttpFallback) {
      const discoveredUrl = await probeAutoServer(paths.writerLockPath, dbFingerprint);
      if (discoveredUrl) {
        releaseWriterLock();
        return createHttpTransport(discoveredUrl, paths, dbFingerprint, false);
      }
    }
  }

  try {
    restoreConsole = guardLocalServerConsole({ json: options.json, quiet: options.quiet });
    const [dbMod, initMod, authMod, outboxMod, appMod] = await Promise.all([
      import('../server/db/index.js'),
      import('../server/db/init.js'),
      import('../server/drive/core/auth.js'),
      import('../server/drive/outbox/worker.js'),
      import('../server/app.js'),
    ]);
    openedSqlite = dbMod.sqlite;

    if (!options.write) {
      authMod.authPool.setReadOnlyMode(true);
      const userVersion = Number(dbMod.sqlite.pragma('user_version', { simple: true }));
      if (userVersion < initMod.CURRENT_SCHEMA_VERSION) {
        let migrationLock: ManagedWriterLock | null = null;
        try {
          const handle = acquireWriterLock({
            homeDir: paths.homeDir,
            command: `${process.argv.join(' ')} (schema-init)`,
            cwd: process.cwd(),
          });
          migrationLock = bindWriterLockCleanup(handle, () => openedSqlite, options.signal);
        } catch (err) {
          if (err instanceof WriterLockError) {
            if (target.allowHttpFallback) {
              const discoveredUrl = await probeAutoServer(paths.writerLockPath, dbFingerprint);
              if (discoveredUrl) {
                return switchToHttpFallback(discoveredUrl);
              }
            }
            throw new CliError('WRITER_LOCK_HELD', err.message, {
              exitCode: EXIT_CODES.CONFLICT,
              details: err.holder,
              hint: 'Database schema initialization requires the writer lock. Wait for the active process to finish.',
            });
          }
          throw err;
        }
        try {
          if (target.allowHttpFallback) {
            const discoveredUrl = await probeAutoServer(paths.writerLockPath, dbFingerprint);
            if (discoveredUrl) {
              migrationLock.release();
              migrationLock = null;
              return switchToHttpFallback(discoveredUrl);
            }
          }
          initMod.initializeDatabase();
        } finally {
          migrationLock?.release();
        }
      }
    } else {
      initMod.initializeDatabase();
    }

    let minOutboxId = 0;
    if (options.write) {
      authMod.authPool.ensureScanned({ readOnly: false });
      if (options.recoverOrphanedJobs) {
        await appMod.recoverOrphanedJobsForLocalCli();
      }
      if (options.noWaitOutbox) {
        outboxMod.stopOutboxWorker();
      } else {
        minOutboxId = outboxMod.getMaxOutboxId();
      }
    }

    const app = appMod.createApp({
      enableHttpLogger: false,
      enableCompress: false,
    });

    let closed = false;

    const request = async (requestPath: string, init?: RequestInit): Promise<Response> => {
      const normalizedPath = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
      const url = new URL(normalizedPath, 'http://tsubasa.local');
      return app.fetch(new Request(url, init));
    };

    return {
      mode: 'local',
      serverUrl: null,
      homeDir: paths.homeDir,
      dbPath: paths.dbPath,
      oauthsDir: paths.oauthsDir,
      dbFingerprint,
      request,
      async requestJson<T = unknown>(requestPath: string, init?: RequestInit): Promise<T> {
        const response = await request(requestPath, init);
        return parseResponseJsonOrThrow<T>(response);
      },
      async handleOAuthCallback(
        accountId: string,
        code: string,
        redirectUri: string,
        state: string
      ): Promise<OAuthCallbackResult> {
        const callbackRes = await authMod.authPool.handleCallback(accountId, code, redirectUri, state);
        return { accountId: callbackRes.accountId };
      },
      async backupDatabase(destPath: string): Promise<void> {
        await backupSqliteDatabase(paths.dbPath, destPath, false);
      },
      async quiesceJobs(timeoutMs?: number): Promise<void> {
        await appMod.quiesceActiveJobsForShutdown(timeoutMs);
      },
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;

        try {
          appMod.closeSourceAuthSessionsForLocalCli();
          if (options.write) {
            await appMod.quiesceActiveJobsForShutdown().catch(() => {});
          }
          if (options.write && !options.noWaitOutbox && !options.signal?.aborted) {
            const drainRes = await outboxMod.drainOutbox({
              minId: minOutboxId,
              timeoutMs: options.outboxTimeoutMs ?? 30_000,
            });
            if ((drainRes.timedOut || drainRes.dead > 0) && !options.quiet) {
              if (options.json) {
                process.stderr.write(
                  formatStderrEvent({
                    event: 'outbox_drain_warning',
                    timedOut: drainRes.timedOut,
                    remaining: drainRes.remaining,
                    pending: drainRes.pending,
                    failed: drainRes.failed,
                    dead: drainRes.dead,
                  })
                );
              } else {
                process.stderr.write(
                  `Warning: outbox drain finished with ${drainRes.remaining} remaining (${drainRes.pending} pending, ${drainRes.failed} failed, ${drainRes.dead} dead). Run 'tsubasa outbox list' to inspect.\n`
                );
              }
            }
          }
        } finally {
          try {
            outboxMod.stopOutboxWorker();
          } finally {
            try {
              authMod.authPool.stopWatching();
            } finally {
              try {
                dbMod.sqlite.close();
              } finally {
                restoreConsole?.();
                restoreConsole = null;
                releaseWriterLock();
              }
            }
          }
        }
      },
    };
  } catch (err) {
    try {
      openedSqlite?.close();
    } catch {
    }
    restoreConsole?.();
    restoreConsole = null;
    releaseWriterLock();
    throw err;
  }
}
