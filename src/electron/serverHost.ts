import path from 'node:path';
import type { AuthCompletedEvent } from '../shared/desktop.js';
import { isProcessAlive, readWriterLock } from '../server/lock.js';
import { computeDbFingerprint, resolveWriterLockPath } from '../server/paths.js';
import { getDefaultServerPort, isValidPort } from '../server/ports.js';
import {
  DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  probeExistingBackend,
  resolveAttachedRendererUrl,
  resolveHostDbPath,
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
  resolveAttachedRendererUrl,
  resolveHostDbPath,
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
