import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
export const SHUTDOWN_TIMEOUT_MS = 5000;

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

export function findMissingBuildArtifacts(projectRoot = PROJECT_ROOT) {
  const missing = [];
  if (!fs.existsSync(path.join(projectRoot, 'dist', 'server', 'index.js'))) {
    missing.push('dist/server/index.js');
  }
  if (!fs.existsSync(path.join(projectRoot, 'dist', 'index.html'))) {
    missing.push('dist/index.html');
  }
  return missing;
}

export function runStart(options = {}) {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code) => process.exit(code));
  const env = options.env ?? process.env;
  const stdio = options.stdio ?? ['inherit', 'inherit', 'inherit', 'ipc'];
  const args = options.args ?? process.argv.slice(2);
  if (args.some((arg) => arg !== '--lan')) {
    console.error('Usage: npm start -- [--lan]');
    exit(2);
    return null;
  }

  const missing = findMissingBuildArtifacts(projectRoot);
  if (missing.length > 0) {
    console.error(`Missing compiled bundle: ${missing.join(', ')}.`);
    console.error('Run `npm run build` first, then retry `npm start`.');
    exit(1);
    return null;
  }

  const serverEntry = path.join(projectRoot, 'dist', 'server', 'index.js');
  const child = spawn(process.execPath, [serverEntry, ...(args.includes('--lan') ? ['--lan'] : [])], {
    cwd: projectRoot,
    env: {
      ...env,
      TSUBASA_SERVE_STATIC: '1',
    },
    stdio,
  });

  let shuttingDown = false;
  let shutdownSignal = 'SIGINT';
  let forceKillTimer = null;
  let finished = false;

  const clearForceKillTimer = () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
  };

  const sendShutdownIpc = (signal) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    if (child.connected) {
      try {
        child.send({ type: 'tsubasa-server-shutdown' }, (err) => {
          if (err && child.exitCode === null && child.signalCode === null) {
            child.kill(signal);
          }
        });
        return;
      } catch {
        child.kill(signal);
        return;
      }
    }
    child.kill(signal);
  };

  const requestGracefulShutdown = (signal = 'SIGINT') => {
    if (shuttingDown || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    shuttingDown = true;
    shutdownSignal = signal;

    sendShutdownIpc(signal);

    forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, shutdownTimeoutMs);
    forceKillTimer.unref();
  };

  const onSigint = () => requestGracefulShutdown('SIGINT');
  const onSigterm = () => requestGracefulShutdown('SIGTERM');
  const onParentMessage = (msg) => {
    if (msg && typeof msg === 'object' && msg.type === 'tsubasa-server-shutdown') {
      requestGracefulShutdown('SIGINT');
    }
  };

  const cleanupListeners = () => {
    clearForceKillTimer();
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (typeof process.send === 'function') {
      process.off('message', onParentMessage);
    }
  };

  const finish = (code) => {
    if (finished) {
      return;
    }
    finished = true;
    cleanupListeners();
    exit(code);
  };

  child.on('message', (msg) => {
    if (msg && typeof msg === 'object' && msg.type === 'tsubasa-server-ready' && shuttingDown) {
      sendShutdownIpc(shutdownSignal);
      return;
    }
    if (typeof process.send === 'function') {
      try {
        process.send(msg);
      } catch {
        return;
      }
    }
  });

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  if (typeof process.send === 'function') {
    process.on('message', onParentMessage);
  }

  child.once('error', (err) => {
    console.error(`Failed to start server: ${err.message}`);
    finish(1);
  });

  child.once('exit', (code, signal) => {
    if (signal) {
      finish(signal === 'SIGINT' ? 130 : 143);
      return;
    }
    finish(code ?? 1);
  });

  return {
    child,
    requestGracefulShutdown,
  };
}

if (isMainModule(import.meta.url)) {
  runStart();
}
