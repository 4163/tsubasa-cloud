import path from 'node:path';
import type { AuthCompletedEvent } from '../shared/desktop.js';
import { isProcessAlive, readWriterLock } from '../server/lock.js';
import {
  computeDbFingerprint,
  resolveDbPath,
  resolveWriterLockPath,
  setTsubasaHomeOverride,
} from '../server/paths.js';
import {
  DEFAULT_SERVER_PORT,
  getDefaultServerPort,
  getDefaultWebDevUrl,
  isValidPort,
} from '../server/ports.js';
import {
  DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  DEFAULT_HTML_PROBE_TIMEOUT_MS,
  isHtmlEndpointAvailable,
  probeExistingBackend,
  resolveProbeTimeoutMs,
  type BackendProbeResult,
} from './serverProbe.js';
import {
  startSpawnedDevServer,
  type ServerHostExitEvent,
  type ServerHostHandle,
} from './spawnedServer.js';

export {
  probeExistingBackend,
  type BackendProbeResult,
  type ServerHostExitEvent,
  type ServerHostHandle,
};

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

export function resolveHostDbPath(homeDir: string): string {
  const envDbPath = process.env.TSUBASA_DB_PATH?.trim();
  if (envDbPath) {
    return envDbPath === ':memory:' ? ':memory:' : path.resolve(envDbPath);
  }
  return resolveDbPath(homeDir);
}

function parseUrlPort(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) {
      const port = Number(parsed.port);
      return isValidPort(port) ? port : null;
    }
    if (parsed.protocol === 'http:') return 80;
    if (parsed.protocol === 'https:') return 443;
    return null;
  } catch {
    return null;
  }
}

function isDefaultWebDevOrigin(candidateUrl: string): boolean {
  try {
    return new URL(candidateUrl).origin === new URL(getDefaultWebDevUrl()).origin;
  } catch {
    return false;
  }
}

async function isMatchingViteProxy(
  viteDevUrl: string,
  expectedFingerprint: string,
  timeoutMs: number
): Promise<boolean> {
  let healthUrl: string;
  try {
    healthUrl = new URL('/api/health', viteDevUrl).href;
  } catch {
    return false;
  }
  try {
    const res = await fetch(healthUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    const body = (await res.json()) as { service?: unknown; dbFingerprint?: unknown };
    return body.service === 'tsubasa-backend' && body.dbFingerprint === expectedFingerprint;
  } catch {
    return false;
  }
}

export async function resolveAttachedRendererUrl(
  serverUrl: string,
  options: {
    viteDevUrl?: string;
    expectedFingerprint?: string;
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

  const viteDevUrl = options.viteDevUrl?.trim() || `${getDefaultWebDevUrl()}/`;
  if (isDefaultWebDevOrigin(viteDevUrl) && parseUrlPort(serverUrl) !== DEFAULT_SERVER_PORT) {
    return staticRootUrl;
  }

  if (!(await isHtmlEndpointAvailable(viteDevUrl, timeoutMs))) {
    return staticRootUrl;
  }

  if (options.expectedFingerprint) {
    const matchesBackend = await isMatchingViteProxy(
      viteDevUrl,
      options.expectedFingerprint,
      timeoutMs
    );
    if (!matchesBackend) {
      return staticRootUrl;
    }
  }

  return viteDevUrl;
}

async function createAttachedHandle(
  port: number,
  serverUrl: string,
  expectedFingerprint: string,
  options: StartServerHostOptions,
  probeTimeoutMs: number
): Promise<ServerHostHandle> {
  const rendererUrl = await resolveAttachedRendererUrl(serverUrl, {
    viteDevUrl: options.viteDevUrl,
    expectedFingerprint,
    probeTimeoutMs,
  });
  return {
    mode: 'attached',
    port,
    serverUrl,
    rendererUrl,
    close: async () => {},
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
    return createAttachedHandle(
      preferredPort,
      probe.serverUrl,
      expectedFingerprint,
      options,
      probeTimeoutMs
    );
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
      return createAttachedHandle(
        lockPort,
        lockProbe.serverUrl,
        expectedFingerprint,
        options,
        probeTimeoutMs
      );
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
    const hasEnvDbPath = Boolean(process.env.TSUBASA_DB_PATH?.trim());
    if (hasEnvDbPath) {
      setTsubasaHomeOverride(null);
      process.env.TSUBASA_HOME = options.homeDir;
    }
    const { startTsubasaServer } = await import('../server/index.js');
    const started = await startTsubasaServer({
      hostname: '127.0.0.1',
      port: bindPort,
      fallbackToEphemeralPort: true,
      staticDir,
      ...(hasEnvDbPath ? {} : { homeDir: options.homeDir }),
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
