import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const TSX_LOADER_PATH = path.join(PROJECT_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const DIST_INDEX_PATH = path.join(DIST_DIR, 'index.html');
const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
const DEFAULT_READY_TIMEOUT_MS = 25_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_ACCOUNT_COUNT = 2;

export const RUN_MANIFEST_VERSION = 1;

function normalizeEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  let real = resolved;
  try {
    real = (fs.realpathSync.native ?? fs.realpathSync)(resolved);
  } catch {
    real = resolved;
  }
  const normalized = path.normalize(real);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isMainModule(metaUrl) {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    return normalizeEntryPath(fileURLToPath(metaUrl)) === normalizeEntryPath(entryArg);
  } catch {
    return false;
  }
}

function resolveRealPathOrAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
  try {
    return realpathFn(resolved);
  } catch {
    const tailSegments = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tailSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = realpathFn(current);
        return path.join(realAncestor, ...tailSegments);
      } catch {
        continue;
      }
    }
  }
}

export function canonicalizeVerifyPath(targetPath) {
  const canonical = path.normalize(resolveRealPathOrAncestor(targetPath));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function computeVerifyDbFingerprint(dbPath) {
  const canonical = canonicalizeVerifyPath(dbPath);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isPathInsideOrEqual(targetPath, dirPath) {
  const canonicalTarget = canonicalizeVerifyPath(targetPath).replace(/[\\/]+$/, '');
  const canonicalDir = canonicalizeVerifyPath(dirPath).replace(/[\\/]+$/, '');
  return canonicalTarget === canonicalDir || canonicalTarget.startsWith(`${canonicalDir}${path.sep}`);
}

export function assertIsolatedRunDir(runDir, projectRoot = PROJECT_ROOT) {
  if (typeof runDir !== 'string' || !runDir.trim()) {
    throw new Error('runDir must be a non-empty path');
  }
  const resolved = path.resolve(runDir);
  if (isPathInsideOrEqual(resolved, projectRoot)) {
    throw new Error(`Refusing to use runDir inside repository root: ${resolved}`);
  }
  const evidenceDir = path.join(projectRoot, '.agents', 'verification-evidence');
  if (isPathInsideOrEqual(resolved, evidenceDir) || isPathInsideOrEqual(evidenceDir, resolved)) {
    throw new Error(`Refusing to use runDir overlapping verification evidence: ${resolved}`);
  }
  return resolved;
}

export function buildIsolatedVerifyEnv(runDir, extra = {}) {
  const resolvedRunDir = assertIsolatedRunDir(runDir);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (
      /^TSUBASA_/i.test(key) ||
      /^PORT$/i.test(key) ||
      /^ELECTRON_RUN_AS_NODE$/i.test(key) ||
      /^NODE_OPTIONS$/i.test(key)
    ) {
      continue;
    }
    env[key] = value;
  }

  env.TSUBASA_HOME = path.join(resolvedRunDir, 'home');
  env.TSUBASA_ELECTRON_USER_DATA = path.join(resolvedRunDir, 'userdata');
  env.TSUBASA_NO_ERROR_DIALOG = '1';
  env.TSUBASA_DEBUG = '1';
  env.TSUBASA_DRIVE_RETRY_SCALE = '0.01';

  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  return env;
}

function parseNonNegativeInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`${flagName} requires a non-negative integer, got "${String(raw)}"`);
  }
  return Number.parseInt(raw, 10);
}

function parsePortInt(raw, flagName) {
  const num = parseNonNegativeInt(raw, flagName);
  if (num < 1 || num > 65535) {
    throw new Error(`${flagName} must be between 1 and 65535, got ${num}`);
  }
  return num;
}

export function parseVerifyEnvArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0) {
    throw new Error('Missing subcommand. Expected one of: up, doctor, down');
  }

  const command = args[0];
  if (command === '--daemon') {
    let configPath = '';
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === '--config' && i + 1 < args.length) {
        configPath = args[i + 1];
        i += 1;
      } else {
        throw new Error(`Unsupported daemon argument: ${args[i]}`);
      }
    }
    if (!configPath) {
      throw new Error('--daemon requires --config <path>');
    }
    return { command: 'daemon', configPath };
  }

  if (command === 'up') {
    let accounts = DEFAULT_ACCOUNT_COUNT;
    let serveStatic = null;
    let runDir = null;
    for (let i = 1; i < args.length; i += 1) {
      const token = args[i];
      if (token === '--accounts') {
        if (i + 1 >= args.length) {
          throw new Error('--accounts requires a value');
        }
        accounts = parseNonNegativeInt(args[i + 1], '--accounts');
        if (accounts > 10) {
          throw new Error(`--accounts must be <= 10, got ${accounts}`);
        }
        i += 1;
      } else if (token === '--serve-static') {
        serveStatic = true;
      } else if (token === '--no-serve-static') {
        serveStatic = false;
      } else if (token === '--run-dir') {
        if (i + 1 >= args.length) {
          throw new Error('--run-dir requires a value');
        }
        runDir = args[i + 1];
        i += 1;
      } else {
        throw new Error(`Unsupported argument for up: ${token}`);
      }
    }
    return { command: 'up', accounts, serveStatic, runDir };
  }

  if (command === 'doctor') {
    let runTarget = '';
    let expectedPools = null;
    let cdpPort = null;
    for (let i = 1; i < args.length; i += 1) {
      const token = args[i];
      if (token === '--run') {
        if (i + 1 >= args.length) {
          throw new Error('--run requires a path to run.json or runDir');
        }
        runTarget = args[i + 1];
        i += 1;
      } else if (token === '--expected-pools') {
        if (i + 1 >= args.length) {
          throw new Error('--expected-pools requires a value');
        }
        expectedPools = parseNonNegativeInt(args[i + 1], '--expected-pools');
        i += 1;
      } else if (token === '--cdp-port') {
        if (i + 1 >= args.length) {
          throw new Error('--cdp-port requires a value');
        }
        cdpPort = parsePortInt(args[i + 1], '--cdp-port');
        i += 1;
      } else {
        throw new Error(`Unsupported argument for doctor: ${token}`);
      }
    }
    if (!runTarget) {
      throw new Error('doctor requires --run <path-to-run.json-or-runDir>');
    }
    return { command: 'doctor', runTarget, expectedPools, cdpPort };
  }

  if (command === 'down') {
    let runTarget = '';
    for (let i = 1; i < args.length; i += 1) {
      const token = args[i];
      if (token === '--run') {
        if (i + 1 >= args.length) {
          throw new Error('--run requires a path to run.json or runDir');
        }
        runTarget = args[i + 1];
        i += 1;
      } else {
        throw new Error(`Unsupported argument for down: ${token}`);
      }
    }
    if (!runTarget) {
      throw new Error('down requires --run <path-to-run.json-or-runDir>');
    }
    return { command: 'down', runTarget };
  }

  throw new Error(`Unknown subcommand "${command}". Expected one of: up, doctor, down`);
}

export function resolveRunManifestPaths(runTarget) {
  if (typeof runTarget !== 'string' || !runTarget.trim()) {
    throw new Error('runTarget must be a non-empty path');
  }
  const resolved = path.resolve(runTarget);
  if (resolved.toLowerCase().endsWith(`${path.sep}run.json`) || path.basename(resolved).toLowerCase() === 'run.json') {
    return {
      runDir: path.dirname(resolved),
      runJsonPath: resolved,
    };
  }
  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      return {
        runDir: path.dirname(resolved),
        runJsonPath: resolved,
      };
    }
  }
  return {
    runDir: resolved,
    runJsonPath: path.join(resolved, 'run.json'),
  };
}

export function readRunManifest(runTarget) {
  const { runDir, runJsonPath } = resolveRunManifestPaths(runTarget);
  if (!fs.existsSync(runJsonPath)) {
    throw new Error(`Run manifest not found: ${runJsonPath}`);
  }
  let raw;
  try {
    raw = fs.readFileSync(runJsonPath, 'utf8');
  } catch (err) {
    throw new Error(
      `Failed to read run manifest ${runJsonPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Corrupt JSON in run manifest ${runJsonPath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Run manifest ${runJsonPath} must be a JSON object`);
  }
  if (parsed.version !== RUN_MANIFEST_VERSION) {
    throw new Error(`Unsupported run manifest version in ${runJsonPath}: ${String(parsed.version)}`);
  }
  if (typeof parsed.runDir !== 'string' || typeof parsed.homeDir !== 'string' || typeof parsed.dbPath !== 'string') {
    throw new Error(`Run manifest ${runJsonPath} is missing required path fields`);
  }
  if (typeof parsed.dbFingerprint !== 'string' || !parsed.dbFingerprint) {
    throw new Error(`Run manifest ${runJsonPath} is missing dbFingerprint`);
  }
  if (!parsed.pids || typeof parsed.pids !== 'object' || Array.isArray(parsed.pids)) {
    throw new Error(`Run manifest ${runJsonPath} is missing pids`);
  }
  if (
    !parsed.urls ||
    typeof parsed.urls !== 'object' ||
    typeof parsed.urls.server !== 'string' ||
    typeof parsed.urls.fakeDrive !== 'string'
  ) {
    throw new Error(`Run manifest ${runJsonPath} is missing server/fakeDrive URLs`);
  }
  const root = canonicalizeVerifyPath(assertIsolatedRunDir(runDir));
  const home = path.join(root, 'home');
  const paths = {
    runDir: root,
    runJsonPath: path.join(root, 'run.json'),
    homeDir: home,
    userDataDir: path.join(root, 'userdata'),
    dbPath: path.join(home, 'data', 'tsubasa.db'),
    writerLockPath: path.join(home, 'data', 'tsubasa.writer.lock'),
    oauthsDir: path.join(home, '.oauths'),
  };
  if (canonicalizeVerifyPath(runJsonPath) !== paths.runJsonPath) {
    throw new Error('Expected run.json in the selected run directory');
  }
  for (const [name, expected] of Object.entries(paths)) {
    const value = parsed[name];
    if (typeof value !== 'string' || !path.isAbsolute(value) || canonicalizeVerifyPath(value) !== expected) {
      throw new Error(`Run manifest ${name} does not match ${expected}`);
    }
  }
  if (parsed.dbFingerprint !== computeVerifyDbFingerprint(paths.dbPath)) {
    throw new Error(`Run manifest dbFingerprint does not match ${paths.dbPath}`);
  }
  const { daemon, server, fakeDrive } = parsed.pids;
  if (!Number.isSafeInteger(daemon) || daemon <= 0 || server !== daemon || fakeDrive !== daemon ||
      Object.keys(parsed.pids).length !== 3) {
    throw new Error('Expected a single daemon PID for the server and Fake Drive');
  }
  for (const name of ['server', 'fakeDrive', 'control']) {
    const port = parsed.ports?.[name];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || parsed.urls[name] !== `http://127.0.0.1:${port}`) {
      throw new Error(`Invalid loopback URL for ${name}`);
    }
  }
  return { manifest: parsed, runDir, runJsonPath };
}

export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function hasDaemonWriterLock(serverCore, daemonPid) {
  return Number.isSafeInteger(daemonPid) && daemonPid > 0 && serverCore?.writerLock?.pid === daemonPid;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function fetchJsonWithTimeout(url, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  } finally {
    clearTimeout(timer);
  }
}

function runDirectoryId(runDir) {
  const stat = fs.lstatSync(runDir, { bigint: true });
  if (!stat.isDirectory()) {
    throw new Error(`Expected a run directory at ${runDir}`);
  }
  return `${stat.dev}:${stat.ino}`;
}

async function removeDirWithRetry(dirPath, directoryId) {
  const resolved = assertIsolatedRunDir(dirPath);
  const maxAttempts = 10;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      if (runDirectoryId(resolved) !== directoryId) {
        throw new Error(`Run directory changed during teardown: ${resolved}`);
      }
      await fs.promises.rm(resolved, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err?.code;
      if (!code || !RETRYABLE_RM_CODES.has(code) || attempt === maxAttempts - 1) {
        throw err;
      }
      await sleep(50 * (attempt + 1));
    }
  }
}

async function waitForDaemonExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for daemon ${pid} to exit`);
    }
    await sleep(50);
  }
}

function shutdownProof(token, directoryId, fingerprint, pid, direction, nonce) {
  return crypto.createHmac('sha256', token)
    .update(JSON.stringify([directoryId, fingerprint, pid, direction, nonce]))
    .digest('hex');
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function createControlServer(shutdownToken, directoryId, fingerprint, onShutdown) {
  return new Promise((resolve, reject) => {
    let shutdownTriggered = false;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/shutdown') {
        const authHeader = req.headers.authorization ?? '';
        const nonce = req.headers['x-verify-nonce'];
        const proof = shutdownProof(shutdownToken, directoryId, fingerprint, process.pid, 'request', nonce);
        if (!nonce || authHeader !== `Bearer ${proof}`) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          proof: shutdownProof(shutdownToken, directoryId, fingerprint, process.pid, 'response', nonce),
        }));
        if (!shutdownTriggered) {
          shutdownTriggered = true;
          setTimeout(() => process.exit(1), 3000).unref();
          setImmediate(() => {
            void onShutdown();
          });
        }
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind verify-env control server')));
        return;
      }
      resolve({
        server,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function runDaemon(configPath) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const runDir = assertIsolatedRunDir(config.runDir);
  const homeDir = assertIsolatedRunDir(config.homeDir);
  const userDataDir = assertIsolatedRunDir(config.userDataDir);
  const runJsonPath = path.join(runDir, 'run.json');
  const errorJsonPath = path.join(runDir, 'daemon-error.json');

  let fakeDrive = null;
  let env = null;
  let server = null;
  let control = null;
  let shuttingDown = false;

  const gracefulShutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      if (server) {
        await server.close();
      }
    } catch {
      server = null;
    }
    try {
      if (env && env.sqlite.open) {
        env.sqlite.close();
      }
    } catch {
      env = null;
    }
    try {
      if (fakeDrive) {
        await fakeDrive.close();
      }
    } catch {
      fakeDrive = null;
    }
    try {
      if (control) {
        await new Promise((resolve) => control.server.close(() => resolve()));
      }
    } catch {
      control = null;
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void gracefulShutdown();
  });
  process.on('SIGTERM', () => {
    void gracefulShutdown();
  });

  try {
    const [{ startFakeDriveServer }, { createServerTestEnv }] = await Promise.all([
      import('../test/helpers/fakeDriveServer.ts'),
      import('../test/helpers/serverTestEnv.ts'),
    ]);

    fakeDrive = await startFakeDriveServer();

    env = await createServerTestEnv({
      homeDir,
      debug: true,
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
        TSUBASA_ELECTRON_USER_DATA: userDataDir,
        TSUBASA_NO_ERROR_DIALOG: '1',
      },
    });

    const [{ CURRENT_SCHEMA_VERSION }, { authPool }, { resolveWriterLockPath }] = await Promise.all([
      import('../src/server/db/init.ts'),
      import('../src/server/drive/core/auth.ts'),
      import('../src/server/paths.ts'),
    ]);

    server = await env.startServer({
      port: 0,
      hostname: '127.0.0.1',
      skipBackgroundStartup: true,
      staticDir: config.staticDir || undefined,
      closeDbOnClose: true,
    });

    const oauthsDir = path.join(homeDir, '.oauths');
    fs.mkdirSync(oauthsDir, { recursive: true });
    const seededAccounts = [];

    for (let i = 1; i <= config.accountCount; i += 1) {
      const accountId = `verify-${i}`;
      const email = `verify${i}@example.com`;
      const displayName = `Verify Account ${i}`;
      const handle = fakeDrive.addAccount({
        accountId,
        email,
        displayName,
        quotaLimitBytes: QUOTA_15GB,
        quotaUsedBytes: 0,
      });

      fs.writeFileSync(
        path.join(oauthsDir, `${accountId}.json`),
        JSON.stringify({
          installed: {
            client_id: handle.clientId,
            client_secret: handle.clientSecret,
            redirect_uris: [`${server.url}/api/auth/callback`],
          },
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(oauthsDir, `${accountId}.tokens.json`),
        JSON.stringify({
          access_token: handle.accessToken,
          refresh_token: handle.refreshToken,
          expiry_date: Date.now() + 3_600_000,
        }),
        'utf8'
      );

      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
           VALUES (?, ?, ?, 1, ?, 0, ?, 'idle')`
        )
        .run(accountId, handle.email, displayName, handle.quotaLimitBytes, handle.rootFolderId);

      seededAccounts.push({
        accountId,
        email: handle.email,
        displayName,
        rootFolderId: handle.rootFolderId,
        poolId: 1,
      });
    }

    authPool.scan();

    const poolCountRow = env.sqlite.prepare('SELECT COUNT(*) as count FROM pools').get();
    const expectedPoolCount = Number(poolCountRow?.count ?? 1);

    control = await createControlServer(config.shutdownToken, runDirectoryId(runDir), env.dbFingerprint, gracefulShutdown);

    const manifest = {
      version: RUN_MANIFEST_VERSION,
      createdAt: new Date().toISOString(),
      runDir,
      runJsonPath,
      homeDir,
      userDataDir,
      dbPath: env.dbPath,
      writerLockPath: resolveWriterLockPath(homeDir),
      oauthsDir,
      dbFingerprint: env.dbFingerprint,
      expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
      expectedPoolCount,
      pids: {
        daemon: process.pid,
        server: process.pid,
        fakeDrive: process.pid,
      },
      ports: {
        server: server.port,
        fakeDrive: fakeDrive.port,
        control: control.port,
      },
      urls: {
        server: server.url,
        fakeDrive: fakeDrive.url,
        control: control.url,
      },
      control: {
        shutdownUrl: `${control.url}/shutdown`,
        shutdownToken: config.shutdownToken,
      },
      env: {
        TSUBASA_HOME: homeDir,
        TSUBASA_ELECTRON_USER_DATA: userDataDir,
        TSUBASA_NO_ERROR_DIALOG: '1',
        TSUBASA_DEBUG: '1',
        TSUBASA_DRIVE_RETRY_SCALE: '0.01',
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
      },
      accounts: seededAccounts,
    };

    atomicWriteJson(runJsonPath, manifest);
  } catch (err) {
    const message = err instanceof Error ? err.stack || err.message : String(err);
    try {
      atomicWriteJson(errorJsonPath, { error: message });
    } catch {
      console.error(message);
    }
    try {
      if (server) {
        await server.close();
      }
    } catch {
      server = null;
    }
    try {
      if (env && env.sqlite.open) {
        env.sqlite.close();
      }
    } catch {
      env = null;
    }
    try {
      if (fakeDrive) {
        await fakeDrive.close();
      }
    } catch {
      fakeDrive = null;
    }
    process.exit(1);
  }
}

export async function runVerifyEnvUp(options = {}) {
  const accountCount = options.accounts ?? DEFAULT_ACCOUNT_COUNT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const hasDist = fs.existsSync(DIST_INDEX_PATH);
  let staticDir = null;
  if (options.serveStatic === true) {
    if (!hasDist) {
      throw new Error(`--serve-static requested but ${DIST_INDEX_PATH} is missing. Run npm run build:web first.`);
    }
    staticDir = DIST_DIR;
  } else if (options.serveStatic !== false && hasDist) {
    staticDir = DIST_DIR;
  }

  if (!fs.existsSync(TSX_LOADER_PATH)) {
    throw new Error(`tsx loader not found at ${TSX_LOADER_PATH}`);
  }

  let runDir;
  if (options.runDir != null) {
    runDir = assertIsolatedRunDir(options.runDir);
    fs.mkdirSync(runDir, { mode: 0o700 });
  } else {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsubasa-verify-'));
  }
  const directoryId = runDirectoryId(runDir);
  let child;
  try {
    child = spawnVerifyDaemon(runDir, accountCount, staticDir);
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    return await waitForVerifyDaemon(runDir, child.pid, timeoutMs);
  } catch (err) {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await waitForDaemonExit(child.pid, DEFAULT_SHUTDOWN_TIMEOUT_MS);
    }
    await removeDirWithRetry(runDir, directoryId);
    throw err;
  }
}

function spawnVerifyDaemon(runDir, accountCount, staticDir) {
  const homeDir = path.join(runDir, 'home');
  const userDataDir = path.join(runDir, 'userdata');
  fs.mkdirSync(path.join(homeDir, '.oauths'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'data'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const shutdownToken = crypto.randomBytes(24).toString('hex');
  const configPath = path.join(runDir, 'daemon-config.json');

  atomicWriteJson(configPath, {
    runDir,
    homeDir,
    userDataDir,
    accountCount,
    staticDir,
    shutdownToken,
  });

  const env = buildIsolatedVerifyEnv(runDir);
  const logFd = fs.openSync(path.join(runDir, 'daemon.log'), 'a');
  try {
    return spawn(
      process.execPath,
      ['--import', pathToFileURL(TSX_LOADER_PATH).href, SCRIPT_PATH, '--daemon', '--config', configPath],
      {
        cwd: PROJECT_ROOT,
        env,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
      }
    );
  } finally {
    fs.closeSync(logFd);
  }
}

async function waitForVerifyDaemon(runDir, daemonPid, timeoutMs) {
  const runJsonPath = path.join(runDir, 'run.json');
  const errorJsonPath = path.join(runDir, 'daemon-error.json');
  const logPath = path.join(runDir, 'daemon.log');
  const deadline = Date.now() + timeoutMs;
  let manifest = null;

  while (Date.now() < deadline) {
    if (fs.existsSync(errorJsonPath)) {
      const errPayload = JSON.parse(fs.readFileSync(errorJsonPath, 'utf8'));
      throw new Error(`verify-env daemon failed during startup: ${errPayload.error ?? 'unknown error'}`);
    }
    if (fs.existsSync(runJsonPath)) {
      manifest = readRunManifest(runJsonPath).manifest;
      break;
    }
    if (!isPidAlive(daemonPid)) {
      const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim() : '';
      throw new Error(
        `verify-env daemon (pid ${daemonPid}) exited before writing run.json.${logText ? ` log:\n${logText}` : ''}`
      );
    }
    await sleep(50);
  }

  if (!manifest) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for verify-env daemon to start`);
  }

  const expectedFingerprint = manifest.dbFingerprint;
  const health = await fetchJsonWithTimeout(`${manifest.urls.server}/api/health`);
  if (
    health.status !== 200 ||
    health.json?.service !== 'tsubasa-backend' ||
    health.json?.dbFingerprint !== expectedFingerprint
  ) {
    throw new Error(
      `Ready check /api/health failed: status=${health.status}, service=${String(health.json?.service)}, fingerprintMatch=${String(health.json?.dbFingerprint === expectedFingerprint)}`
    );
  }

  const debug = await fetchJsonWithTimeout(`${manifest.urls.server}/api/debug/state`);
  if (
    debug.status !== 200 ||
    debug.json?.serverCore?.sqlite?.userVersion !== manifest.expectedSchemaVersion ||
    manifest.pids.daemon !== daemonPid ||
    !hasDaemonWriterLock(debug.json?.serverCore, daemonPid)
  ) {
    throw new Error(
      `Ready check /api/debug/state failed: status=${debug.status}, userVersion=${String(debug.json?.serverCore?.sqlite?.userVersion)}, writerLockPid=${String(debug.json?.serverCore?.writerLock?.pid)}, daemonPid=${daemonPid}`
    );
  }

  return manifest;
}

async function verifyElectronPage(port, serverUrl) {
  const deadline = Date.now() + DEFAULT_HTTP_TIMEOUT_MS;
  const endpoint = `127.0.0.1:${port}`;
  const targets = await fetchJsonWithTimeout(`http://${endpoint}/json/list`);
  if (!targets.ok || !Array.isArray(targets.json)) {
    throw new Error(`Invalid CDP target list (status ${targets.status})`);
  }
  const page = targets.json.find((target) =>
    target?.type === 'page' && URL.canParse(target.url) && new URL(target.url).origin === serverUrl
  );
  if (!page || !page.webSocketDebuggerUrl?.startsWith(`ws://${endpoint}/devtools/page/`)) {
    throw new Error(`No CDP page for ${serverUrl}`);
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Electron bridge check timed out')), deadline - Date.now());
      socket.onerror = () => reject(new Error('CDP connection failed'));
      socket.onclose = () => reject(new Error('CDP connection closed before bridge check'));
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: `location.origin === ${JSON.stringify(serverUrl)} && window.tsubasaDesktop?.isElectron === true`,
          returnByValue: true,
        },
      }));
      socket.onmessage = (event) => {
        try {
          const response = JSON.parse(event.data);
          if (response.id !== 1) return;
          if (response.result?.result?.value !== true) {
            throw new Error(`Missing Electron bridge on ${serverUrl}`);
          }
          resolve();
        } catch (err) {
          reject(err);
        }
      };
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

export async function runVerifyEnvDoctor(options) {
  const errors = [];
  const checks = {
    manifestValid: false,
    pidsAlive: false,
    healthOk: false,
    fingerprintMatch: false,
    debugStateOk: false,
    zeroInFlightReservations: false,
    poolCountMatch: false,
    fakeDriveOk: false,
    cdpOk: options.cdpPort ? false : null,
  };

  let loaded;
  try {
    loaded = readRunManifest(options.runTarget);
    checks.manifestValid = true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      runJsonPath: resolveRunManifestPaths(options.runTarget).runJsonPath,
      checks,
      errors: [message],
    };
  }

  const { manifest, runJsonPath } = loaded;
  const daemonPid = manifest.pids.daemon;
  checks.pidsAlive = isPidAlive(daemonPid);
  if (!checks.pidsAlive) {
    errors.push(`Recorded daemon PID is not alive: ${daemonPid}`);
  }

  const expectedFingerprint = manifest.dbFingerprint;
  try {
    const health = await fetchJsonWithTimeout(`${manifest.urls.server}/api/health`);
    if (health.status !== 200 || health.json?.service !== 'tsubasa-backend') {
      errors.push(
        `/api/health failed at ${manifest.urls.server}: status=${health.status}, service=${String(health.json?.service)}`
      );
    } else {
      checks.healthOk = true;
      if (health.json?.dbFingerprint !== expectedFingerprint) {
        errors.push(
          `Port ${manifest.ports?.server ?? 'unknown'} belongs to a different Tsubasa instance: /api/health dbFingerprint=${String(health.json?.dbFingerprint)}, expected=${expectedFingerprint}`
        );
      } else {
        checks.fingerprintMatch = true;
      }
    }
  } catch (err) {
    errors.push(
      `Failed to reach /api/health at ${manifest.urls.server}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    const debug = await fetchJsonWithTimeout(`${manifest.urls.server}/api/debug/state`);
    if (debug.status !== 200 || !debug.json?.serverCore) {
      errors.push(`/api/debug/state failed at ${manifest.urls.server}: status=${debug.status}`);
    } else {
      const serverCore = debug.json.serverCore;
      const schemaOk = serverCore.sqlite?.userVersion === manifest.expectedSchemaVersion;
      const lockPid = serverCore.writerLock?.pid;
      const lockOk = hasDaemonWriterLock(serverCore, daemonPid);
      if (!schemaOk) {
        errors.push(
          `SQLite userVersion mismatch: got ${String(serverCore.sqlite?.userVersion)}, expected ${String(manifest.expectedSchemaVersion)}`
        );
      }
      if (!lockOk) {
        errors.push(
          `Writer lock missing or held by unexpected PID: lockPid=${String(lockPid)}, expected ${daemonPid}`
        );
      }
      if (schemaOk && lockOk) {
        checks.debugStateOk = true;
      }

      const reservations = serverCore.inFlightAccountReservations;
      const activeKeys =
        reservations && typeof reservations === 'object' ? Object.keys(reservations) : null;
      if (!activeKeys || activeKeys.length > 0) {
        errors.push(
          `Leaked inFlightAccountReservations detected: ${JSON.stringify(reservations)}`
        );
      } else {
        checks.zeroInFlightReservations = true;
      }
    }
  } catch (err) {
    errors.push(
      `Failed to reach /api/debug/state at ${manifest.urls.server}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const expectedPools = options.expectedPools ?? manifest.expectedPoolCount;
  try {
    const poolsRes = await fetchJsonWithTimeout(`${manifest.urls.server}/api/pools`);
    const poolList = Array.isArray(poolsRes.json?.pools)
      ? poolsRes.json.pools
      : Array.isArray(poolsRes.json)
        ? poolsRes.json
        : null;
    if (poolsRes.status !== 200 || !poolList) {
      errors.push(`/api/pools failed at ${manifest.urls.server}: status=${poolsRes.status}`);
    } else if (poolList.length !== expectedPools) {
      errors.push(`Expected ${expectedPools} pool(s), found ${poolList.length}`);
    } else {
      checks.poolCountMatch = true;
    }
  } catch (err) {
    errors.push(
      `Failed to reach /api/pools at ${manifest.urls.server}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    const fakeRes = await fetchJsonWithTimeout(`${manifest.urls.fakeDrive}/_control/state`);
    if (fakeRes.status !== 200 || !Array.isArray(fakeRes.json?.accounts)) {
      errors.push(`Fake Drive /_control/state failed at ${manifest.urls.fakeDrive}: status=${fakeRes.status}`);
    } else {
      checks.fakeDriveOk = true;
    }
  } catch (err) {
    errors.push(
      `Failed to reach Fake Drive at ${manifest.urls.fakeDrive}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (options.cdpPort) {
    try {
      await verifyElectronPage(options.cdpPort, manifest.urls.server);
      checks.cdpOk = true;
    } catch (err) {
      errors.push(
        `Electron CDP check failed on port ${options.cdpPort}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return {
    ok: errors.length === 0,
    runJsonPath,
    checks,
    errors,
  };
}

export async function runVerifyEnvDown(options) {
  const { runDir, runJsonPath } = resolveRunManifestPaths(options.runTarget);
  assertIsolatedRunDir(runDir);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  if (!fs.existsSync(runDir) && !fs.existsSync(runJsonPath)) {
    return {
      ok: true,
      alreadyCleaned: true,
      runDir,
      stoppedPids: [],
      removedRunDir: false,
      writerLockExists: false,
    };
  }

  const directoryId = runDirectoryId(runDir);
  const { manifest } = readRunManifest(runJsonPath);
  const { daemon } = manifest.pids;
  const { shutdownToken, shutdownUrl } = manifest.control ?? {};
  if (!isPidAlive(daemon) || !shutdownToken || shutdownUrl !== `${manifest.urls.control}/shutdown`) {
    throw new Error('Cannot verify live daemon for shutdown');
  }

  const nonce = crypto.randomBytes(24).toString('hex');
  const proof = (direction) => shutdownProof(shutdownToken, directoryId, manifest.dbFingerprint, daemon, direction, nonce);
  const res = await fetchJsonWithTimeout(shutdownUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${proof('request')}`,
      'x-verify-nonce': nonce,
    },
    timeoutMs,
  });
  if (!res.ok || res.json?.ok !== true || res.json.proof !== proof('response')) {
    throw new Error('Daemon failed shutdown authentication');
  }
  await waitForDaemonExit(daemon, timeoutMs);
  await removeDirWithRetry(runDir, directoryId);

  const { writerLockPath } = manifest;
  const writerLockExists = fs.existsSync(writerLockPath);
  if (writerLockExists) {
    throw new Error(`Writer lock still exists after teardown: ${writerLockPath}`);
  }

  return {
    ok: true,
    alreadyCleaned: false,
    runDir,
    stoppedPids: [daemon],
    removedRunDir: !fs.existsSync(runDir),
    writerLockExists: false,
  };
}

async function main() {
  const parsed = parseVerifyEnvArgs(process.argv.slice(2));
  if (parsed.command === 'daemon') {
    await runDaemon(parsed.configPath);
    return;
  }
  if (parsed.command === 'up') {
    const manifest = await runVerifyEnvUp({
      accounts: parsed.accounts,
      serveStatic: parsed.serveStatic,
      runDir: parsed.runDir,
    });
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  if (parsed.command === 'doctor') {
    const result = await runVerifyEnvDoctor({
      runTarget: parsed.runTarget,
      expectedPools: parsed.expectedPools,
      cdpPort: parsed.cdpPort,
    });
    if (!result.ok) {
      console.error(JSON.stringify(result, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (parsed.command === 'down') {
    const result = await runVerifyEnvDown({
      runTarget: parsed.runTarget,
    });
    console.log(JSON.stringify(result, null, 2));
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    process.exit(1);
  });
}
