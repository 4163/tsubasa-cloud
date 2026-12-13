import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AuthCompletedEvent } from '../server/app.js';
import { isProcessAlive, readWriterLock } from '../server/lock.js';
import { computeDbFingerprint, resolveDbPath, resolveWriterLockPath } from '../server/paths.js';
import { getDefaultServerPort, getDefaultWebDevUrl, isValidPort } from '../server/ports.js';

export interface ServerHostExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface StartServerHostOptions {
  isPackaged: boolean;
  homeDir: string;
  packageRoot: string;
  preferredPort?: number;
  probeTimeoutMs?: number;
  viteDevUrl?: string;
  onAuthCompleted?: (payload: AuthCompletedEvent) => void;
  onUnexpectedExit?: (event: ServerHostExitEvent) => void;
}

export interface ServerHostHandle {
  mode: 'attached' | 'embedded' | 'spawned';
  port: number;
  serverUrl: string;
  rendererUrl: string;
  close(): Promise<void>;
}

interface HealthProbeResponse {
  service?: unknown;
  dbFingerprint?: unknown;
}

interface ServerReadyIpcMessage {
  type: 'tsubasa-server-ready';
  port: number;
  hostname?: string;
  url: string;
}

interface AuthCompletedIpcMessage {
  type: 'tsubasa-auth-completed';
  payload: AuthCompletedEvent;
}

const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_HTML_PROBE_TIMEOUT_MS = 2_000;
const SPAWN_READY_TIMEOUT_MS = 15_000;
const SPAWN_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_VITE_DEV_URL = `${getDefaultWebDevUrl()}/`;

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export type BackendProbeResult =
  | { status: 'attach'; serverUrl: string }
  | { status: 'occupied' }
  | { status: 'timeout' }
  | { status: 'free' };

function resolveProbeTimeoutMs(override: number | undefined, fallback: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return fallback;
}

function classifyProbeFetchError(err: unknown): 'free' | 'timeout' | 'occupied' {
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  const codes: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) {
      continue;
    }
    seen.add(current);

    const record = current as {
      name?: unknown;
      code?: unknown;
      cause?: unknown;
      errors?: unknown;
    };

    if (record.name === 'TimeoutError' || record.name === 'AbortError') {
      return 'timeout';
    }

    if (typeof record.code === 'string') {
      if (TIMEOUT_ERROR_CODES.has(record.code)) {
        return 'timeout';
      }
      codes.push(record.code);
    }

    if (record.cause !== undefined) {
      queue.push(record.cause);
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        queue.push(nested);
      }
    }
  }

  if (codes.length > 0 && codes.every((code) => UNREACHABLE_ERROR_CODES.has(code))) {
    return 'free';
  }

  return 'occupied';
}

export function resolveHostDbPath(homeDir: string): string {
  const envDbPath = process.env.TSUBASA_DB_PATH?.trim();
  if (envDbPath) {
    return envDbPath === ':memory:' ? ':memory:' : path.resolve(envDbPath);
  }
  return resolveDbPath(homeDir);
}

export async function probeExistingBackend(
  port: number,
  expectedFingerprint: string,
  timeoutMs: number = DEFAULT_HEALTH_PROBE_TIMEOUT_MS
): Promise<BackendProbeResult> {
  const serverUrl = `http://127.0.0.1:${port}`;
  const effectiveTimeoutMs = resolveProbeTimeoutMs(timeoutMs, DEFAULT_HEALTH_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${serverUrl}/api/health`, {
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { status: 'occupied' };
    }
    try {
      const body = (await res.json()) as HealthProbeResponse;
      if (body.service === 'tsubasa-backend' && body.dbFingerprint === expectedFingerprint) {
        return { status: 'attach', serverUrl };
      }
    } catch (err) {
      if (classifyProbeFetchError(err) === 'timeout') {
        return { status: 'timeout' };
      }
    }
    return { status: 'occupied' };
  } catch (err) {
    return { status: classifyProbeFetchError(err) };
  }
}

async function isHtmlEndpointAvailable(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = res.headers.get('content-type') ?? '';
    const available = res.ok && contentType.toLowerCase().includes('text/html');
    await res.body?.cancel().catch(() => {});
    return available;
  } catch {
    return false;
  }
}

export async function resolveAttachedRendererUrl(
  serverUrl: string,
  options: {
    viteDevUrl?: string;
    probeTimeoutMs?: number;
  } = {}
): Promise<string> {
  const envRendererUrl = process.env.TSUBASA_RENDERER_URL?.trim();
  if (envRendererUrl) {
    return envRendererUrl;
  }

  const timeoutMs = resolveProbeTimeoutMs(options.probeTimeoutMs, DEFAULT_HTML_PROBE_TIMEOUT_MS);
  const staticRootUrl = `${serverUrl}/`;
  if (await isHtmlEndpointAvailable(staticRootUrl, timeoutMs)) {
    return staticRootUrl;
  }

  const viteDevUrl = options.viteDevUrl?.trim() || DEFAULT_VITE_DEV_URL;
  if (await isHtmlEndpointAvailable(viteDevUrl, timeoutMs)) {
    return viteDevUrl;
  }

  return staticRootUrl;
}

function isServerReadyMessage(msg: unknown): msg is ServerReadyIpcMessage {
  if (!msg || typeof msg !== 'object') return false;
  const record = msg as Record<string, unknown>;
  return (
    record.type === 'tsubasa-server-ready' &&
    typeof record.port === 'number' &&
    typeof record.url === 'string'
  );
}

function isAuthCompletedMessage(msg: unknown): msg is AuthCompletedIpcMessage {
  if (!msg || typeof msg !== 'object') return false;
  const record = msg as Record<string, unknown>;
  return (
    record.type === 'tsubasa-auth-completed' &&
    record.payload !== null &&
    typeof record.payload === 'object'
  );
}

function shutdownSpawnedServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      resolve();
    };

    child.once('exit', finish);

    if (child.connected) {
      try {
        child.send({ type: 'tsubasa-server-shutdown' });
      } catch {
        // Fall through to signal fallback if IPC channel is already closed.
      }
    }

    const termTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
    }, SPAWN_SHUTDOWN_TIMEOUT_MS);

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      finish();
    }, SPAWN_SHUTDOWN_TIMEOUT_MS + 1500);
  });
}

async function startSpawnedDevServer(options: {
  homeDir: string;
  packageRoot: string;
  staticDir: string;
  preferredPort: number;
  onAuthCompleted?: (payload: AuthCompletedEvent) => void;
  onUnexpectedExit?: (event: ServerHostExitEvent) => void;
}): Promise<ServerHostHandle> {
  const serverEntryPath = path.join(options.packageRoot, 'dist', 'server', 'index.js');
  const child = spawn('node', [serverEntryPath], {
    cwd: options.packageRoot,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      TSUBASA_HOME: options.homeDir,
      PORT: String(options.preferredPort),
      TSUBASA_HOSTNAME: '127.0.0.1',
      TSUBASA_FALLBACK_EPHEMERAL: '1',
      TSUBASA_SERVE_STATIC: '1',
      TSUBASA_STATIC_DIR: options.staticDir,
    },
  });

  let closing = false;
  let unexpectedExitNotified = false;
  let closePromise: Promise<void> | null = null;

  const notifyUnexpectedExit = (event: ServerHostExitEvent) => {
    if (closing || unexpectedExitNotified) {
      return;
    }
    unexpectedExitNotified = true;
    const detail = event.error
      ? `error=${event.error.message}`
      : `code=${String(event.code)}, signal=${String(event.signal)}`;
    console.error(`Spawned Tsubasa server exited unexpectedly (${detail}).`);
    try {
      options.onUnexpectedExit?.(event);
    } catch {
      return;
    }
  };

  const onRuntimeError = (err: Error) => {
    notifyUnexpectedExit({
      code: child.exitCode,
      signal: child.signalCode,
      error: err,
    });
  };

  let onMessage: ((msg: unknown) => void) | null = null;

  const onRuntimeExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (onMessage) {
      child.off('message', onMessage);
    }
    notifyUnexpectedExit({ code, signal });
  };

  const close = (): Promise<void> => {
    closing = true;
    if (!closePromise) {
      closePromise = shutdownSpawnedServer(child).finally(() => {
        if (onMessage) {
          child.off('message', onMessage);
        }
        child.off('exit', onRuntimeExit);
      });
    }
    return closePromise;
  };

  const ready = await new Promise<ServerReadyIpcMessage>((resolve, reject) => {
    let settled = false;

    const cleanupStartupListeners = () => {
      clearTimeout(readyTimer);
      child.off('error', onError);
      child.off('exit', onEarlyExit);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupStartupListeners();
      if (onMessage) {
        child.off('message', onMessage);
      }
      reject(new Error(`Failed to spawn Tsubasa server process: ${err.message}`));
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanupStartupListeners();
      if (onMessage) {
        child.off('message', onMessage);
      }
      reject(
        new Error(
          `Tsubasa server process exited before ready (code=${String(code)}, signal=${String(signal)})`
        )
      );
    };

    const readyTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupStartupListeners();
      void close();
      reject(new Error('Timed out waiting for Tsubasa server startup'));
    }, SPAWN_READY_TIMEOUT_MS);

    onMessage = (msg: unknown) => {
      if (isServerReadyMessage(msg) && !settled) {
        settled = true;
        cleanupStartupListeners();
        child.on('error', onRuntimeError);
        child.once('exit', onRuntimeExit);
        if (child.exitCode !== null || child.signalCode !== null) {
          onRuntimeExit(child.exitCode, child.signalCode);
        }
        resolve(msg);
        return;
      }
      if (isAuthCompletedMessage(msg)) {
        try {
          options.onAuthCompleted?.(msg.payload);
        } catch {
          // Ignore renderer notification failures.
        }
      }
    };

    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onEarlyExit);
  });

  const envRendererUrl = process.env.TSUBASA_RENDERER_URL?.trim();
  return {
    mode: 'spawned',
    port: ready.port,
    serverUrl: ready.url,
    rendererUrl: envRendererUrl || `${ready.url}/`,
    close,
  };
}

export async function startServerHost(options: StartServerHostOptions): Promise<ServerHostHandle> {
  const preferredPort = options.preferredPort ?? getDefaultServerPort();
  const probeTimeoutMs = resolveProbeTimeoutMs(
    options.probeTimeoutMs,
    DEFAULT_HEALTH_PROBE_TIMEOUT_MS
  );
  const expectedFingerprint = computeDbFingerprint(resolveHostDbPath(options.homeDir));

  const probe = await probeExistingBackend(preferredPort, expectedFingerprint, probeTimeoutMs);
  if (probe.status === 'attach') {
    const rendererUrl = await resolveAttachedRendererUrl(probe.serverUrl, {
      viteDevUrl: options.viteDevUrl,
      probeTimeoutMs,
    });
    return {
      mode: 'attached',
      port: preferredPort,
      serverUrl: probe.serverUrl,
      rendererUrl,
      close: async () => {},
    };
  }

  const lock = readWriterLock(resolveWriterLockPath(options.homeDir));
  const lockPort = lock?.port;
  const lockHolderAlive = lock ? isProcessAlive(lock.pid) : false;

  if (probe.status === 'timeout' && lock && lockHolderAlive && lockPort === preferredPort) {
    throw new Error(
      `Timed out probing existing Tsubasa server at http://127.0.0.1:${preferredPort} (pid ${lock.pid})`
    );
  }

  if (isValidPort(lockPort) && lockPort !== preferredPort) {
    const lockProbe = await probeExistingBackend(lockPort, expectedFingerprint, probeTimeoutMs);
    if (lockProbe.status === 'attach') {
      const rendererUrl = await resolveAttachedRendererUrl(lockProbe.serverUrl, {
        viteDevUrl: options.viteDevUrl,
        probeTimeoutMs,
      });
      return {
        mode: 'attached',
        port: lockPort,
        serverUrl: lockProbe.serverUrl,
        rendererUrl,
        close: async () => {},
      };
    }
    if (lockProbe.status === 'timeout' && lock && lockHolderAlive) {
      throw new Error(
        `Timed out probing existing Tsubasa server at http://127.0.0.1:${lockPort} (pid ${lock.pid})`
      );
    }
  }

  const bindPort = probe.status === 'free' ? preferredPort : 0;
  const staticDir = path.join(options.packageRoot, 'dist');

  if (options.isPackaged) {
    const { startTsubasaServer } = await import('../server/index.js');
    const started = await startTsubasaServer({
      hostname: '127.0.0.1',
      port: bindPort,
      fallbackToEphemeralPort: true,
      staticDir,
      homeDir: options.homeDir,
      registerSignalHandlers: false,
      onAuthCompleted: options.onAuthCompleted,
    });
    const envRendererUrl = process.env.TSUBASA_RENDERER_URL?.trim();
    return {
      mode: 'embedded',
      port: started.port,
      serverUrl: started.url,
      rendererUrl: envRendererUrl || `${started.url}/`,
      close: () => started.close(),
    };
  }

  return startSpawnedDevServer({
    homeDir: options.homeDir,
    packageRoot: options.packageRoot,
    staticDir,
    preferredPort: bindPort,
    onAuthCompleted: options.onAuthCompleted,
    onUnexpectedExit: options.onUnexpectedExit,
  });
}
