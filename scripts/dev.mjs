import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLanWeb, LAN_WEB_DIR } from './lanWebBuild.mjs';
import { controlUrlFor, discoverLanServer, loadLanEnvironment, printLanStatus, requestLanApi } from './dev-lan.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const IS_WIN = process.platform === 'win32';
const FORCE_KILL_DELAY_MS = 1500;

const SERVICES = [
  { name: 'server', script: 'dev:server', color: '\x1b[36m' },
  { name: 'web', script: 'dev:web', color: '\x1b[35m' },
];

const RESET = '\x1b[0m';

function formatPrefix(service, isTty) {
  const label = `[${service.name}]`;
  return isTty ? `${service.color}${label}${RESET} ` : `${label} `;
}

function pipePrefixed(stream, target, prefix) {
  let buffer = '';

  const flushLine = (line) => {
    const cleaned = line.endsWith('\r') ? line.slice(0, -1) : line;
    target.write(`${prefix}${cleaned}\n`);
  };

  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      flushLine(buffer.slice(0, newlineIndex));
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
    }
  });

  stream.on('end', () => {
    if (buffer.length > 0) {
      flushLine(buffer);
      buffer = '';
    }
  });
}

function spawnNpmScript(scriptName, lan) {
  const server = scriptName === 'dev:server';
  const command = server ? process.execPath : IS_WIN ? process.env.ComSpec || 'cmd.exe' : 'npm';
  const args = server ? [path.join(PROJECT_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    'watch', 'src/server/index.ts', ...(lan ? ['--lan'] : [])] :
    IS_WIN ? ['/d', '/c', 'npm', 'run', scriptName] : ['run', scriptName];
  const env = { ...process.env };
  if (server) env.TSUBASA_LAN_STATIC_DIR = LAN_WEB_DIR;
  if (process.stdout.isTTY && env.FORCE_COLOR === undefined) {
    env.FORCE_COLOR = '1';
  }

  return spawn(command, args, {
    cwd: PROJECT_ROOT,
    env,
    // Ignore stdin so Windows cmd.exe wrappers do not prompt "Terminate batch job (Y/N)?".
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isRunning(child) {
  return child.exitCode === null && child.signalCode === null;
}

function forceKillTree(child) {
  if (!isRunning(child) || !child.pid) {
    return;
  }

  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }

  try {
    child.kill('SIGKILL');
  } catch {
  }
}

function requestStop(child, signal) {
  if (!isRunning(child) || !child.pid) {
    return;
  }

  if (IS_WIN) {
    spawn('taskkill', ['/PID', String(child.pid), '/T'], { stdio: 'ignore' });
    return;
  }

  try {
    child.kill(signal);
  } catch {
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--lan' && arg !== '--server')) {
    console.error('Usage: npm run dev -- [--lan]');
    process.exitCode = 2;
    return;
  }
  const lan = args.includes('--lan');
  loadLanEnvironment();
  const controller = new AbortController();
  let buildInterrupted = 0;
  const interruptBuild = () => { buildInterrupted = 130; controller.abort(); };
  const terminateBuild = () => { buildInterrupted = 143; controller.abort(); };
  process.once('SIGINT', interruptBuild);
  process.once('SIGTERM', terminateBuild);
  try {
    if (lan) await buildLanWeb({ signal: controller.signal });
  } catch (error) {
    if (!buildInterrupted) console.error(error.message);
    process.exitCode = buildInterrupted || 1;
    return;
  } finally {
    process.off('SIGINT', interruptBuild);
    process.off('SIGTERM', terminateBuild);
  }
  const services = args.includes('--server') ? SERVICES.slice(0, 1) : SERVICES;
  const entries = services.map((service) => {
    const child = spawnNpmScript(service.script, lan);
    if (child.stdout) {
      pipePrefixed(child.stdout, process.stdout, formatPrefix(service, Boolean(process.stdout.isTTY)));
    }
    if (child.stderr) {
      pipePrefixed(child.stderr, process.stderr, formatPrefix(service, Boolean(process.stderr.isTTY)));
    }
    return { service, child };
  });

  let shuttingDown = false;
  let finalExitCode = 0;
  let forceKillTimer = null;
  let remaining = entries.length;

  const finishIfAllExited = () => {
    if (remaining > 0) {
      return;
    }
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    process.exit(finalExitCode);
  };

  const shutdown = (exitCode, signal = 'SIGTERM') => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    controller.abort();
    finalExitCode = exitCode;

    for (const { child } of entries) {
      requestStop(child, signal);
    }

    forceKillTimer = setTimeout(() => {
      for (const { child } of entries) {
        forceKillTree(child);
      }
      process.exit(finalExitCode);
    }, FORCE_KILL_DELAY_MS);
    forceKillTimer.unref();

    finishIfAllExited();
  };

  for (const { service, child } of entries) {
    child.once('error', (err) => {
      console.error(`[${service.name}] failed to start: ${err.message}`);
      remaining = Math.max(0, remaining - 1);
      shutdown(1);
    });

    child.once('exit', (code, signal) => {
      remaining = Math.max(0, remaining - 1);

      if (!shuttingDown) {
        const exitCode = code && code !== 0 ? code : 1;
        const reason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
        console.error(`[${service.name}] exited unexpectedly (${reason}); stopping remaining processes.`);
        shutdown(exitCode);
        return;
      }

      finishIfAllExited();
    });
  }

  process.once('SIGINT', () => shutdown(130, 'SIGINT'));
  process.once('SIGTERM', () => shutdown(143, 'SIGTERM'));
  if (lan) void printReadyLan(controller.signal).catch((error) => {
    if (!controller.signal.aborted) {
      console.error(`Cannot confirm LAN startup: ${error.message}`);
      shutdown(1);
    }
  });
}

async function printReadyLan(signal) {
  const deadline = Date.now() + 30_000;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const target = await discoverLanServer({ signal });
      const status = await requestLanApi(target.serverUrl, '/api/lan/status', { signal });
      if (status.enabled) {
        printLanStatus(target.serverUrl, status);
        console.log(`LAN controls: ${await controlUrlFor(target.serverUrl, target.health.lanFrontend, target.dbFingerprint, signal)}`);
        return;
      }
    } catch (error) { if (signal.aborted) throw error; }
    await new Promise((resolve) => {
      const timer = setTimeout(done, 200);
      function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
      signal.addEventListener('abort', done, { once: true });
    });
  }
  if (!signal.aborted) throw new Error('Timed out waiting for the LAN listener.');
}

void main().catch((error) => { console.error(error.message); process.exitCode = 1; });
