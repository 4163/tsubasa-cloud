import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { createProbeOnlyTransport } from '../src/cli/transport.ts';
import { readWriterLock } from '../src/server/lock.ts';
import { resolveWriterLockPath } from '../src/server/paths.ts';
import { getDefaultServerPort, DEFAULT_SERVER_PORT, DEFAULT_WEB_DEV_PORT, isValidPort } from '../src/server/ports.ts';
import { buildLanControlUrl, isLoopbackHostname } from '../src/shared/lanAccess.ts';
import { buildLanWeb, PROJECT_ROOT } from './lanWebBuild.mjs';

const START_HINT = 'Start npm run dev, npm start, or the desktop app, then run this again.';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

export function loadLanEnvironment() {
  loadDotenv({ path: path.join(PROJECT_ROOT, '.env'), override: false });
}

export function parseLanArgs(args) {
  const options = { noOpen: process.env.TSUBASA_NO_OPEN === '1' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--no-open') options.noOpen = true;
    else if (arg === '--server' || arg === '--home') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error(`Expected a value after ${arg}.`);
      options[arg === '--server' ? 'server' : 'homeDir'] = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function loopbackUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'http:' || !isLoopbackHostname(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('LAN control requires a loopback HTTP server URL without credentials or a path.');
  }
  return url.origin;
}

export function requestLanApi(serverUrl, pathname, { body, signal, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(new URL(pathname, serverUrl), {
      method, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      headers: payload === undefined ? {} : {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024) res.destroy(new Error('LAN response too large.'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          let serverError = '';
          try {
            const parsed = JSON.parse(raw);
            if (isRecord(parsed) && typeof parsed.error === 'string') {
              serverError = parsed.error.trim();
            }
          } catch {}
          reject(new Error(
            serverError
              ? `LAN request failed with HTTP ${res.statusCode}: ${serverError}`
              : `LAN request failed with HTTP ${res.statusCode}.`
          ));
          return;
        }
        try { resolve(JSON.parse(raw)); }
        catch { reject(new Error('Invalid LAN response.')); }
      });
    });
    req.setTimeout(10_000, () => req.destroy(new Error('LAN request timed out.')));
    req.on('error', reject);
    req.end(payload);
  });
}

export async function discoverLanServer(options = {}) {
  loadLanEnvironment();
  const explicit = options.server ?? process.env.TSUBASA_API_URL?.trim();
  if (explicit) loopbackUrl(explicit);
  const probe = await createProbeOnlyTransport({ homeDir: options.homeDir, skipServerProbe: true });
  const lockPort = readWriterLock(resolveWriterLockPath(probe.homeDir))?.port;
  const defaultPort = getDefaultServerPort();
  const ports = process.env.PORT?.trim() ? [defaultPort, lockPort] : [lockPort, defaultPort];
  const candidates = explicit ? [loopbackUrl(explicit)] :
    [...new Set(ports.filter(isValidPort))].map((port) => `http://127.0.0.1:${port}`);
  for (const serverUrl of candidates) {
    try {
      const health = await verifyLanServer(serverUrl, probe.dbFingerprint, options.signal);
      return { serverUrl, health, dbFingerprint: probe.dbFingerprint };
    } catch (error) {
      if (options.signal?.aborted || explicit) throw error;
    }
  }
  throw new Error(`No matching Tsubasa server is running. ${START_HINT}`);
}

export async function verifyLanServer(serverUrl, dbFingerprint, signal) {
  const health = await requestLanApi(serverUrl, '/api/health', { signal });
  if (!isRecord(health) || health.service !== 'tsubasa-backend' || health.dbFingerprint !== dbFingerprint ||
      !['dev', 'static', 'none'].includes(health.lanFrontend)) {
    throw new Error('Server identity does not match this Tsubasa home.');
  }
  return health;
}

export async function controlUrlFor(serverUrl, frontend, dbFingerprint, signal, viteUrl = `http://localhost:${DEFAULT_WEB_DEV_PORT}`) {
  if (frontend === 'dev' && Number(new URL(serverUrl).port || 80) === DEFAULT_SERVER_PORT) {
    try {
      const timeout = AbortSignal.timeout(2000);
      const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      await verifyLanServer(viteUrl, dbFingerprint, probeSignal);
      const res = await fetch(viteUrl, { redirect: 'error', signal: probeSignal });
      const available = res.ok && res.headers.get('content-type')?.includes('text/html');
      await res.body?.cancel();
      if (available) return buildLanControlUrl(viteUrl);
    } catch (error) { if (signal?.aborted) throw error; }
  }
  return buildLanControlUrl(serverUrl);
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Browser launcher exited ${code}.`)));
  });
}

export function printLanStatus(serverUrl, status) {
  if (!isRecord(status) || status.enabled !== true || !Array.isArray(status.addresses) ||
      !status.addresses.every((address) => typeof address === 'string')) throw new Error('Invalid LAN status.');
  console.log(`Tsubasa server: ${serverUrl}`);
  console.log('Mobile browser access is on for this session.');
  if (status.addresses.length === 0) {
    console.log('No network address found. Connect to Wi-Fi or Ethernet, then run this again.');
    return;
  }
  for (const address of status.addresses) console.log(`LAN URL: ${address}`);
}

export async function runDevLan(args = process.argv.slice(2), { signal, build = buildLanWeb, open = openBrowser } = {}) {
  loadLanEnvironment();
  let options;
  try { options = parseLanArgs(args); }
  catch (error) { console.error(error.message); return 2; }
  if (options.help) {
    console.log('Usage: npm run dev:lan -- [--server <url>] [--home <dir>] [--no-open]');
    return 0;
  }
  try {
    const target = await discoverLanServer({ ...options, signal });
    if (target.health.lanFrontend === 'dev') {
      await build({ signal });
      await verifyLanServer(target.serverUrl, target.dbFingerprint, signal);
    }
    const status = await requestLanApi(target.serverUrl, '/api/lan/config', { method: 'POST', body: { enabled: true }, signal });
    printLanStatus(target.serverUrl, status);
    console.log(`Frontend: ${target.health.lanFrontend}`);
    const result = await requestLanApi(target.serverUrl, '/api/lan/open-window', { method: 'POST', signal });
    if (!isRecord(result) || typeof result.opened !== 'boolean') throw new Error('Invalid desktop window response.');
    if (result.opened) {
      console.log('Opened in the Tsubasa~ desktop app.');
      return 0;
    }
    const controlUrl = await controlUrlFor(target.serverUrl, target.health.lanFrontend, target.dbFingerprint, signal);
    console.log(`LAN controls: ${controlUrl}`);
    if (!options.noOpen) {
      try { await open(controlUrl); }
      catch { console.error(`Could not open a browser. Open ${controlUrl}`); }
    }
    return 0;
  } catch (error) {
    if (!signal?.aborted) console.error(error.message);
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  const controller = new AbortController();
  let interrupted = 0;
  const stop = (code) => { interrupted = code; controller.abort(); };
  const onInterrupt = () => stop(130);
  const onTerminate = () => stop(143);
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  const result = await runDevLan(undefined, { signal: controller.signal });
  process.off('SIGINT', onInterrupt);
  process.off('SIGTERM', onTerminate);
  process.exitCode = interrupted || result;
}
