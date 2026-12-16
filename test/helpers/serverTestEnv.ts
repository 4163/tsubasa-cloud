import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CreateAppOptions } from '../../src/server/app.js';
import type { DatabaseInstance } from '../../src/server/db/index.js';
import type { StartedTsubasaServer, StartTsubasaServerOptions } from '../../src/server/index.js';
import {
  canonicalizePathForFingerprint,
  getPackageRootDir,
  setTsubasaHomeOverride,
} from '../../src/server/paths.js';
import type { DebugStateResponse } from '../../src/server/routes/debug.js';

const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

const APPLICATION_TABLES = [
  'transfer_job_shares',
  'transfer_job_items',
  'transfer_jobs',
  'drive_outbox',
  'pending_drive_sync',
  'drive_folder_paths',
  'share_links',
  'transfer_logs',
  'files',
  'folders',
  'accounts',
  'pools',
] as const;

export interface CreateServerTestEnvOptions {
  debug?: boolean;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export interface ServerTestEnv {
  homeDir: string;
  dbPath: string;
  dbFingerprint: string;
  sqlite: typeof import('../../src/server/db/index.js').sqlite;
  db: DatabaseInstance;
  createApp: (options?: CreateAppOptions) => ReturnType<typeof import('../../src/server/app.js').createApp>;
  startTsubasaServer: (options?: StartTsubasaServerOptions) => Promise<StartedTsubasaServer>;
  buildDebugState: () => DebugStateResponse;
  resetServerCoreStateForTests: () => void;
  startServer: (overrides?: Partial<StartTsubasaServerOptions>) => Promise<StartedTsubasaServer>;
  truncateTables: () => void;
  reset: (extraReset?: () => void) => void;
  cleanup: () => Promise<void>;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function applyEnvOverrides(
  overrides: Record<string, string | undefined>
): Map<string, string | undefined> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return saved;
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [key, prev] of saved) {
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
}

export function withTempEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T
): T {
  const saved = applyEnvOverrides(overrides);

  let result: T;
  try {
    result = fn();
  } catch (err) {
    restoreEnv(saved);
    throw err;
  }

  if (isPromiseLike(result)) {
    return Promise.resolve(result).finally(() => {
      restoreEnv(saved);
    }) as unknown as T;
  }

  restoreEnv(saved);
  return result;
}

export function createTempHomeDir(prefix = 'tsubasa-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function removeTempDir(dirPath: string): Promise<void> {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const canonicalTarget = canonicalizePathForFingerprint(targetPath);
  const canonicalDir = canonicalizePathForFingerprint(dirPath).replace(/[\\/]+$/, '');
  return canonicalTarget === canonicalDir || canonicalTarget.startsWith(`${canonicalDir}${path.sep}`);
}

function assertIsolatedPath(
  targetPath: string,
  expectedRoot: string | null,
  repoRoot: string,
  label: string
): void {
  if (targetPath === ':memory:') {
    return;
  }

  if (isPathInsideDir(targetPath, repoRoot)) {
    throw new Error(
      `Refusing to use ${label} inside repository root (${targetPath}). Pass an isolated temp directory outside ${repoRoot}.`
    );
  }

  if (expectedRoot !== null && !isPathInsideDir(targetPath, expectedRoot)) {
    throw new Error(
      `Refusing to use ${label} (${targetPath}) outside isolated test home (${expectedRoot}). Ensure no DB-backed module was imported before createServerTestEnv().`
    );
  }
}

export async function createServerTestEnv(
  options: CreateServerTestEnvOptions = {}
): Promise<ServerTestEnv> {
  const repoRoot = getPackageRootDir();
  const homeDir = options.homeDir ? path.resolve(options.homeDir) : createTempHomeDir();
  assertIsolatedPath(homeDir, null, repoRoot, 'test homeDir');

  const callerPassedDbPath =
    options.env !== undefined && Object.prototype.hasOwnProperty.call(options.env, 'TSUBASA_DB_PATH');
  if (callerPassedDbPath && options.env?.TSUBASA_DB_PATH) {
    assertIsolatedPath(options.env.TSUBASA_DB_PATH, null, repoRoot, 'TSUBASA_DB_PATH');
  }

  fs.mkdirSync(homeDir, { recursive: true });

  const envOverrides: Record<string, string | undefined> = {
    TSUBASA_HOME: homeDir,
  };

  if (!callerPassedDbPath) {
    envOverrides.TSUBASA_DB_PATH = undefined;
  }

  if (options.debug === true) {
    envOverrides.TSUBASA_DEBUG = '1';
  } else if (options.debug === false) {
    envOverrides.TSUBASA_DEBUG = undefined;
  }

  if (options.env) {
    Object.assign(envOverrides, options.env);
  }

  const savedEnv = applyEnvOverrides(envOverrides);
  setTsubasaHomeOverride(homeDir);

  let dbModule: typeof import('../../src/server/db/index.js');
  let initModule: typeof import('../../src/server/db/init.js');
  let appModule: typeof import('../../src/server/app.js');
  let serverModule: typeof import('../../src/server/index.js');
  let debugModule: typeof import('../../src/server/routes/debug.js');

  try {
    [dbModule, initModule, appModule, serverModule, debugModule] = await Promise.all([
      import('../../src/server/db/index.js'),
      import('../../src/server/db/init.js'),
      import('../../src/server/app.js'),
      import('../../src/server/index.js'),
      import('../../src/server/routes/debug.js'),
    ]);
    assertIsolatedPath(
      dbModule.dbPath,
      callerPassedDbPath ? null : homeDir,
      repoRoot,
      'SQLite dbPath'
    );
    initModule.initializeDatabase();
  } catch (err) {
    setTsubasaHomeOverride(undefined);
    restoreEnv(savedEnv);
    throw err;
  }

  const { dbPath, dbFingerprint, sqlite, db } = dbModule;
  const { initializeDatabase } = initModule;
  const { createApp } = appModule;
  const { startTsubasaServer } = serverModule;
  const { buildDebugState, resetServerCoreStateForTests } = debugModule;

  const activeServers = new Set<StartedTsubasaServer>();

  async function startServer(
    overrides: Partial<StartTsubasaServerOptions> = {}
  ): Promise<StartedTsubasaServer> {
    const started = await startTsubasaServer({
      homeDir,
      port: 0,
      hostname: '127.0.0.1',
      skipBackgroundStartup: true,
      closeDbOnClose: false,
      enableHttpLogger: false,
      ...overrides,
    });

    const tracked: StartedTsubasaServer = {
      port: started.port,
      hostname: started.hostname,
      url: started.url,
      close: async () => {
        try {
          await started.close();
        } finally {
          activeServers.delete(tracked);
        }
      },
    };

    activeServers.add(tracked);
    return tracked;
  }

  function truncateTables(): void {
    assertIsolatedPath(
      dbPath,
      callerPassedDbPath ? null : homeDir,
      repoRoot,
      'SQLite dbPath'
    );
    const fkWasEnabled = Boolean(sqlite.pragma('foreign_keys', { simple: true }));
    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.transaction(() => {
        for (const table of APPLICATION_TABLES) {
          sqlite.prepare(`DELETE FROM ${table}`).run();
        }
      }).immediate();
      sqlite.pragma('user_version = 0');
    } finally {
      sqlite.pragma(`foreign_keys = ${fkWasEnabled ? 'ON' : 'OFF'}`);
    }
    initializeDatabase();
  }

  function reset(extraReset?: () => void): void {
    if (arguments.length > 0 && typeof extraReset !== 'function') {
      throw new TypeError('env.reset(extraReset) expects a function when an argument is provided');
    }
    truncateTables();
    resetServerCoreStateForTests();
    extraReset?.();
  }

  let cleanedUp = false;

  async function cleanup(): Promise<void> {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    try {
      const servers = Array.from(activeServers);
      for (const server of servers) {
        await server.close();
      }

      if (sqlite.open) {
        sqlite.close();
      }
    } finally {
      setTsubasaHomeOverride(undefined);
      restoreEnv(savedEnv);
    }

    await removeTempDir(homeDir);
  }

  return {
    homeDir,
    dbPath,
    dbFingerprint,
    sqlite,
    db,
    createApp,
    startTsubasaServer,
    buildDebugState,
    resetServerCoreStateForTests,
    startServer,
    truncateTables,
    reset,
    cleanup,
  };
}
