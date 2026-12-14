import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AuthCompletedEvent } from '../shared/desktop.js';

export interface ServerHostExitEvent {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface ServerHostHandle {
  mode: 'attached' | 'embedded' | 'spawned';
  port: number;
  serverUrl: string;
  rendererUrl: string;
  close(): Promise<void>;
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

const SPAWN_READY_TIMEOUT_MS = 15_000;
const SPAWN_SHUTDOWN_TIMEOUT_MS = 5_000;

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
        // IPC channel may already be closed; signal fallback below handles teardown.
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

export async function startSpawnedDevServer(options: {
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
      void close().finally(() => {
        reject(new Error('Timed out waiting for Tsubasa server startup'));
      });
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
          return;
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
