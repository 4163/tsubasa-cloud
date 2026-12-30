import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import type { ICruiseResult } from 'dependency-cruiser';
import yauzl from 'yauzl';
import { checkSourceText } from '../../scripts/check-guardrails.mjs';
import {
  createSignalTerminationHandler,
  findRecentZipArtifacts,
  injectPortableMarkerIntoZip,
  PORTABLE_MARKER_CONTENT,
  PORTABLE_MARKER_NAME,
  terminateChildTree,
} from '../../scripts/package-win.mjs';
import {
  findMissingBuildArtifacts,
  runStart,
} from '../../scripts/start.mjs';
import {
  BACKDROP_FILE,
  CHROME_SOURCE_FILES,
  collectDirectoryDigests,
  compareDemoDirectories,
  main as runSyncDemoMain,
  replaceInPlace,
  runSyncDemoCheck,
  syncBuiltDemoDir,
  warnOnBackdropDrift,
} from '../../scripts/sync-demo.mjs';
import {
  assertIsolatedRunDir,
  buildIsolatedVerifyEnv,
  computeVerifyDbFingerprint,
  hasDaemonWriterLock,
  isPidAlive as isVerifyPidAlive,
  parseVerifyEnvArgs,
  readRunManifest,
  runVerifyEnvDoctor,
  runVerifyEnvDown,
  runVerifyEnvUp,
  type VerifyEnvRunManifest,
} from '../../scripts/verify-env.mjs';
import { acquireWriterLock } from '../../src/server/lock.js';
import { computeDbFingerprint, getPackageRootDir, resolveWriterLockPath } from '../../src/server/paths.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';

const REPO_ROOT = getPackageRootDir();
const START_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'start.mjs');
const SYNC_DEMO_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'sync-demo.mjs');
const VERIFY_ENV_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'verify-env.mjs');

interface SubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

function allocTempDir(prefix: string): string {
  const dir = createTempHomeDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function buildIsolatedEnv(
  homeDir: string,
  extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^TSUBASA_/i.test(key) || /^PORT$/i.test(key)) {
      delete env[key];
    }
  }
  env.TSUBASA_HOME = homeDir;
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child);
  child.once('exit', () => {
    activeChildren.delete(child);
  });
  return child;
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<SubprocessResult> {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      exitCode: child.exitCode,
      signal: child.signalCode,
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    });
  }

  return new Promise<SubprocessResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void terminateChildTree(child, { timeoutMs: 2000 }).finally(() => {
        reject(
          new Error(
            `Child process timed out after ${timeoutMs}ms.\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
          )
        );
      });
    }, timeoutMs);

    child.once('error', onError);
    child.once('close', onClose);
  });
}

function runNodeScript(
  scriptPath: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<SubprocessResult> {
  const child = trackChild(
    spawn(process.execPath, [scriptPath, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  );
  return waitForChildExit(child, options.timeoutMs ?? 15_000);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function forceKillPidIfAlive(pid: number): void {
  if (pid <= 0 || !isPidAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return;
  }
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function waitForServerReadyIpc(
  child: ChildProcess,
  timeoutMs: number,
  getDiagnostics?: () => string
): Promise<{ port: number; url: string }> {
  const formatDetails = () => {
    const details = getDiagnostics?.();
    return details ? ` stderr=${details}` : '';
  };

  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(
      new Error(
        `Child exited before tsubasa-server-ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)}).${formatDetails()}`
      )
    );
  }

  return new Promise<{ port: number; url: string }>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onEarlyExit);
      child.off('error', onError);
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(
          `Child exited before tsubasa-server-ready (code=${String(code)}, signal=${String(signal)}).${formatDetails()}`
        )
      );
    };

    const onMessage = (msg: unknown) => {
      if (
        settled ||
        !msg ||
        typeof msg !== 'object' ||
        (msg as { type?: unknown }).type !== 'tsubasa-server-ready'
      ) {
        return;
      }
      settled = true;
      cleanup();
      const rec = msg as { port: number; url: string };
      resolve({ port: rec.port, url: rec.url });
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(`Timed out after ${timeoutMs}ms waiting for tsubasa-server-ready.${formatDetails()}`)
      );
    }, timeoutMs);

    child.on('message', onMessage);
    child.once('exit', onEarlyExit);
    child.once('error', onError);
  });
}

function waitForFileContent(
  filePath: string,
  child: ChildProcess,
  timeoutMs: number
): Promise<string> {
  const tryRead = (): string | null => {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const text = fs.readFileSync(filePath, 'utf8').trim();
    return text.length > 0 ? text : null;
  };

  const immediate = tryRead();
  if (immediate !== null) {
    return Promise.resolve(immediate);
  }

  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(
      new Error(
        `Child exited (code=${String(child.exitCode)}, signal=${String(child.signalCode)}) before writing ${filePath}`
      )
    );
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearInterval(pollTimer);
      child.off('exit', onEarlyExit);
      child.off('error', onError);
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      const finalText = tryRead();
      settled = true;
      cleanup();
      if (finalText !== null) {
        resolve(finalText);
        return;
      }
      reject(
        new Error(
          `Child exited (code=${String(code)}, signal=${String(signal)}) before writing ${filePath}`
        )
      );
    };

    const pollTimer = setInterval(() => {
      if (settled) {
        return;
      }
      const text = tryRead();
      if (text !== null) {
        settled = true;
        cleanup();
        resolve(text);
      }
    }, 25);

    const timeoutTimer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${filePath}`));
    }, timeoutMs);

    child.once('exit', onEarlyExit);
    child.once('error', onError);
  });
}

function httpGetText(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
  });
}

function createStoredZipBuffer(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const entryCrc = crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDirSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

async function readZipEntries(zipPath: string): Promise<Map<string, string>> {
  const buf = fs.readFileSync(zipPath);
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const result = new Map<string, string>();
  try {
    for await (const entry of zipfile.eachEntry()) {
      const stream = await zipfile.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      result.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
    }
  } finally {
    zipfile.close();
  }
  return result;
}

function writeTree(rootDir: string, files: Record<string, string>): void {
  fs.mkdirSync(rootDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  }
}

function snapshotTreeState(rootDir: string): Array<[string, string]> {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const entries: Array<[string, string]> = [];
  const walk = (absDir: string, relDir: string) => {
    const dirEntries = fs.readdirSync(absDir, { withFileTypes: true });
    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of dirEntries) {
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? path.posix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        entries.push([`${relPath}/`, 'dir']);
        walk(absPath, relPath);
      } else {
        entries.push([relPath, fs.readFileSync(absPath, 'utf8')]);
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

after(async () => {
  for (const child of Array.from(activeChildren)) {
    await terminateChildTree(child, { timeoutMs: 3000 });
  }
  for (const dir of tempDirs.splice(0)) {
    await removeTempDir(dir);
  }
});

describe('LAN development scripts', () => {
  const lanScript = path.join(REPO_ROOT, 'scripts', 'dev-lan.mjs');
  const devScript = path.join(REPO_ROOT, 'scripts', 'dev.mjs');

  function runLan(args: string[], env: NodeJS.ProcessEnv) {
    return runNodeScript('--import', ['tsx', lanScript, ...args], { env });
  }

  it('rejects unknown flags and missing values before discovery or startup', async () => {
    const home = allocTempDir('tsubasa-lan-usage-');
    for (const args of [['--wat'], ['--server'], ['--home', '--no-open']]) {
      const result = await runLan(args, buildIsolatedEnv(home));
      assert.equal(result.exitCode, 2, result.stderr);
    }
    const help = await runLan(['-h'], buildIsolatedEnv(home));
    assert.equal(help.exitCode, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);
    const dev = await runNodeScript('--import', ['tsx', devScript, '--wat'], { env: buildIsolatedEnv(home) });
    assert.equal(dev.exitCode, 2, dev.stderr);
    assert.equal(fs.existsSync(path.join(home, 'data', 'tsubasa.db')), false);
  });

  it('fails closed without a running server and rejects non-loopback targets', async () => {
    const home = allocTempDir('tsubasa-lan-absent-');
    const reserved = http.createServer();
    await new Promise<void>((resolve) => reserved.listen(0, '127.0.0.1', resolve));
    const address = reserved.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => reserved.close((error) => error ? reject(error) : resolve()));
    const result = await runLan(['--no-open'], buildIsolatedEnv(home, { PORT: String(port) }));
    assert.equal(result.exitCode, 1, result.stderr);
    assert.equal(result.stderr.split('Start npm run dev, npm start, or the desktop app').length - 1, 1);
    for (const target of ['http://192.0.2.1:28300', 'https://127.0.0.1', 'http://user:pass@127.0.0.1']) {
      const rejected = await runLan(['--server', target], buildIsolatedEnv(home));
      assert.equal(rejected.exitCode, 1, rejected.stderr);
      assert.match(rejected.stderr, /loopback HTTP/);
      assert.doesNotMatch(rejected.stderr, /Start npm run dev/);
    }
    assert.equal(fs.existsSync(path.join(home, 'data', 'tsubasa.db')), false);
    assert.equal(fs.existsSync(path.join(home, 'data', 'tsubasa.writer.lock')), false);
  });

  it('checks identity, rejects redirects, opens native controls, and leaves repeat enablement active', async () => {
    const home = allocTempDir('tsubasa-lan-api-');
    const fingerprint = computeDbFingerprint(path.join(home, 'data', 'tsubasa.db'));
    let healthMode = 'valid';
    let opened = true;
    let configs = 0;
    let opens = 0;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') {
        if (healthMode === 'redirect') {
          res.writeHead(302, { Location: '/api/health?redirected' });
          res.end();
          return;
        }
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: healthMode === 'wrong' ? 'wrong' : fingerprint, lanFrontend: 'static' }));
      } else if (req.url === '/api/lan/config') {
        assert.equal(req.headers.origin, undefined);
        assert.equal(req.headers['sec-fetch-mode'], undefined);
        assert.equal(req.method, 'POST');
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { enabled: true });
        configs++;
        res.end(JSON.stringify({ enabled: true, addresses: ['http://192.0.2.1:4321'] }));
      } else if (req.url === '/api/lan/open-window') {
        assert.equal(req.headers.origin, undefined);
        assert.equal(Buffer.concat(chunks).length, 0);
        opens++;
        res.end(JSON.stringify({ opened }));
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    try {
      for (const mode of ['wrong', 'redirect']) {
        healthMode = mode;
        const rejected = await runLan(['--server', url, '--no-open'], buildIsolatedEnv(home));
        assert.equal(rejected.exitCode, 1, rejected.stderr);
        assert.doesNotMatch(rejected.stderr, /Start npm run dev/);
        assert.equal(configs, 0);
      }
      healthMode = 'valid';
      const native = await runLan(['--server', url], buildIsolatedEnv(home));
      assert.equal(native.exitCode, 0, native.stderr);
      assert.match(native.stdout, /Opened in the Tsubasa~ desktop app\./);
      opened = false;
      const browser = await runLan(['--server', url, '--no-open'], buildIsolatedEnv(home));
      assert.equal(browser.exitCode, 0, browser.stderr);
      assert.match(browser.stdout, new RegExp(`${address.port}/lan`));
      assert.match(browser.stdout, /LAN controls: http:/);
      assert.doesNotMatch(browser.stdout, /Mobile browser access: http:/);
      const envNoOpen = await runLan(['--server', url], buildIsolatedEnv(home, { TSUBASA_NO_OPEN: '1' }));
      assert.equal(envNoOpen.exitCode, 0, envNoOpen.stderr);
      assert.equal(configs, 3);
      assert.equal(opens, 3);
      assert.equal(fs.existsSync(path.join(home, 'data', 'tsubasa.db')), false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('builds dev frontend once and rechecks identity before enabling', async () => {
    const home = allocTempDir('tsubasa-lan-build-');
    const fingerprint = computeDbFingerprint(path.join(home, 'data', 'tsubasa.db'));
    let healthReads = 0;
    let configs = 0;
    let rejectAfterBuild = false;
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') {
        healthReads++;
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: rejectAfterBuild && healthReads > 1 ? 'changed' : fingerprint, lanFrontend: 'dev' }));
      } else if (req.url === '/api/lan/config') {
        configs++;
        req.resume();
        res.end(JSON.stringify({ enabled: true, addresses: [] }));
      } else if (req.url === '/api/lan/open-window') res.end('{"opened":true}');
      else { res.writeHead(404); res.end('{}'); }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const script = `import { runDevLan } from ${JSON.stringify(pathToFileURL(lanScript).href)};
      let builds = 0;
      const code = await runDevLan(['--server', 'http://127.0.0.1:${address.port}', '--no-open'], {build: async () => { builds++; }, open: async () => { throw new Error('Unexpected browser'); }});
      console.log('builds=' + builds); process.exitCode = code;`;
    try {
      const success = await runNodeScript('--import', ['tsx', '--input-type=module', '-e', script], { env: buildIsolatedEnv(home) });
      assert.equal(success.exitCode, 0, success.stderr);
      assert.match(success.stdout, /builds=1/);
      assert.equal(configs, 1);
      rejectAfterBuild = true;
      healthReads = 0;
      const failure = await runNodeScript('--import', ['tsx', '--input-type=module', '-e', script], { env: buildIsolatedEnv(home) });
      assert.equal(failure.exitCode, 1, failure.stderr);
      assert.doesNotMatch(failure.stderr, /Start npm run dev/);
      assert.match(failure.stdout, /builds=1/);
      assert.equal(configs, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('forwards startup opt-in without adding a dependency to copied start scripts', async () => {
    const root = allocTempDir('tsubasa-start-lan-');
    writeTree(root, { 'scripts/start.mjs': fs.readFileSync(START_SCRIPT_PATH, 'utf8'), 'dist/index.html': '<!doctype html>',
      'dist/server/index.js': 'console.log(JSON.stringify(process.argv.slice(2)));' });
    for (const args of [[], ['--lan']]) {
      const result = await runNodeScript(path.join(root, 'scripts', 'start.mjs'), args, { env: buildIsolatedEnv(root) });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim()), args);
    }
  });

  it('keeps plain dev build-free and forwards LAN only to the backend with isolated output', async () => {
    const root = allocTempDir('tsubasa-dev-lan-');
    fs.symlinkSync(path.join(REPO_ROOT, 'src'), path.join(root, 'src'), 'junction');
    writeTree(root, {
      'package.json': JSON.stringify({ type: 'module', scripts: { 'dev:web': 'node web.mjs' } }),
      'scripts/dev.mjs': fs.readFileSync(devScript, 'utf8'),
      'scripts/dev-lan.mjs': fs.readFileSync(lanScript, 'utf8'),
      'scripts/lanWebBuild.mjs': fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lanWebBuild.mjs'), 'utf8'),
      '.env': `TSUBASA_DB_PATH=${path.join(root, 'configured.db').replaceAll('\\', '/')}`,
      'web.mjs': 'setInterval(() => {}, 1000);',
      'node_modules/tsx/dist/cli.mjs': `console.log('SERVER=' + JSON.stringify({ args: process.argv.slice(2), frontend: process.env.TSUBASA_LAN_STATIC_DIR, dbPath: process.env.TSUBASA_DB_PATH })); setTimeout(() => process.exit(7), 500);`,
      'node_modules/vite/bin/vite.js': `console.log('BUILD=' + JSON.stringify(process.argv.slice(2)));`,
      'dist/keep.txt': 'untouched',
    });
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'dotenv'), path.join(root, 'node_modules', 'dotenv'), 'junction');
    for (const args of [[], ['--lan'], ['--server']]) {
      const result = await runNodeScript('--import', ['tsx', path.join(root, 'scripts', 'dev.mjs'), ...args], {
        env: buildIsolatedEnv(root), timeoutMs: 45_000,
      });
      assert.equal(result.exitCode, 7, result.stderr);
      const serverLine = result.stdout.split('\n').find((line) => line.includes('SERVER='));
      assert.ok(serverLine, result.stdout);
      const observation = JSON.parse(serverLine.slice(serverLine.indexOf('SERVER=') + 7)) as { args: string[]; frontend: string; dbPath: string };
      assert.deepEqual(observation.args, ['watch', 'src/server/index.ts', ...(args.includes('--lan') ? ['--lan'] : [])]);
      assert.equal(observation.frontend, path.join(root, '.build', 'lan-web'));
      assert.equal(path.resolve(observation.dbPath), path.join(root, 'configured.db'));
      const builds = result.stdout.split('\n').filter((line) => line.startsWith('BUILD='));
      assert.equal(builds.length, args.includes('--lan') ? 1 : 0);
      if (args.includes('--lan')) {
        assert.deepEqual(JSON.parse(builds[0].slice(6)), ['build', '--outDir', path.join(root, '.build', 'lan-web'), '--emptyOutDir']);
      }
      assert.equal(fs.readFileSync(path.join(root, 'dist', 'keep.txt'), 'utf8'), 'untouched');
    }
  });

  it('uses Vite controls only for the default backend port and a matching proxied identity', async () => {
    const home = allocTempDir('tsubasa-lan-vite-');
    let fingerprint = 'wrong-home';
    let requests = 0;
    const server = http.createServer((req, res) => {
      requests++;
      if (req.url === '/api/health') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: fingerprint, lanFrontend: 'dev' }));
      } else {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html>');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const viteUrl = `http://127.0.0.1:${address.port}`;
    async function choose(target: string) {
      const script = `import { controlUrlFor } from ${JSON.stringify(pathToFileURL(lanScript).href)};
        console.log(await controlUrlFor(${JSON.stringify(target)}, 'dev', 'expected-home', undefined, ${JSON.stringify(viteUrl)}));`;
      const result = await runNodeScript('--import', ['tsx', '--input-type=module', '-e', script], { env: buildIsolatedEnv(home) });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    }
    try {
      assert.equal(await choose('http://127.0.0.1:43210'), 'http://127.0.0.1:43210/lan');
      assert.equal(requests, 0);
      assert.equal(await choose('http://127.0.0.1:28300'), 'http://127.0.0.1:28300/lan');
      fingerprint = 'expected-home';
      assert.equal(await choose('http://127.0.0.1:28300'), `${viteUrl}/lan`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('loads package-root dotenv for discovery while preserving explicit environment and home', async () => {
    const root = allocTempDir('tsubasa-lan-dotenv-');
    const configuredHome = path.join(root, 'configured-home');
    const configuredDb = path.join(root, 'configured.db');
    const explicitHome = path.join(root, 'explicit-home');
    const explicitDb = path.join(root, 'explicit.db');
    const flagHome = path.join(root, 'flag-home');
    let expectedFingerprint = computeDbFingerprint(configuredDb);
    let configs = 0;
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/health') {
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: expectedFingerprint, lanFrontend: 'static' }));
      } else if (req.url === '/api/lan/config') {
        configs++;
        req.resume();
        res.end('{"enabled":true,"addresses":[]}');
      } else if (req.url === '/api/lan/open-window') res.end('{"opened":true}');
      else { res.writeHead(404); res.end('{}'); }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    writeTree(root, {
      'scripts/dev-lan.mjs': fs.readFileSync(lanScript, 'utf8'),
      'scripts/lanWebBuild.mjs': fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lanWebBuild.mjs'), 'utf8'),
      '.env': `TSUBASA_HOME=${configuredHome.replaceAll('\\', '/')}\nTSUBASA_DB_PATH=${configuredDb.replaceAll('\\', '/')}\nPORT=${address.port}\n`,
    });
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'dotenv'), path.join(root, 'node_modules', 'dotenv'), 'junction');
    fs.symlinkSync(path.join(REPO_ROOT, 'src'), path.join(root, 'src'), 'junction');
    const env = buildIsolatedEnv(root);
    delete env.TSUBASA_HOME;
    const copiedScript = path.join(root, 'scripts', 'dev-lan.mjs');
    try {
      const dotenv = await runNodeScript('--import', ['tsx', copiedScript, '--no-open'], { env });
      assert.equal(dotenv.exitCode, 0, dotenv.stderr);
      expectedFingerprint = computeDbFingerprint(explicitDb);
      const explicit = await runNodeScript('--import', ['tsx', copiedScript, '--no-open'], {
        env: { ...env, TSUBASA_HOME: explicitHome, TSUBASA_DB_PATH: explicitDb },
      });
      assert.equal(explicit.exitCode, 0, explicit.stderr);
      expectedFingerprint = computeDbFingerprint(path.join(flagHome, 'data', 'tsubasa.db'));
      const flagged = await runNodeScript('--import', ['tsx', copiedScript, '--no-open', '--home', flagHome], { env });
      assert.equal(flagged.exitCode, 0, flagged.stderr);
      assert.equal(configs, 3);
      assert.equal(fs.existsSync(configuredDb), false);
      assert.equal(fs.existsSync(explicitDb), false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('surfaces server error messages on non-200 responses and falls back on malformed bodies', async () => {
    const home = allocTempDir('tsubasa-lan-http-errors-');
    let nextStatus = 503;
    let nextBody = JSON.stringify({ error: 'Build the web frontend before enabling LAN', code: 'LAN_FRONTEND_UNAVAILABLE' });
    const server = http.createServer((_req, res) => {
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(nextBody);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    async function callError(status: number, body: string): Promise<string> {
      nextStatus = status;
      nextBody = body;
      const script = `import { requestLanApi } from ${JSON.stringify(pathToFileURL(lanScript).href)};
        try { await requestLanApi(${JSON.stringify(url)}, '/api/lan/config', { method: 'POST', body: { enabled: true } }); process.exitCode = 2; }
        catch (error) { console.log(error.message); }`;
      const result = await runNodeScript('--import', ['tsx', '--input-type=module', '-e', script], { env: buildIsolatedEnv(home) });
      assert.equal(result.exitCode, 0, result.stderr);
      return result.stdout.trim();
    }
    try {
      assert.equal(
        await callError(503, JSON.stringify({ error: '  Build the web frontend before enabling LAN  ', code: 'LAN_FRONTEND_UNAVAILABLE' })),
        'LAN request failed with HTTP 503: Build the web frontend before enabling LAN'
      );
      assert.equal(
        await callError(502, JSON.stringify({ error: '   ' })),
        'LAN request failed with HTTP 502.'
      );
      assert.equal(await callError(500, 'null'), 'LAN request failed with HTTP 500.');
      assert.equal(await callError(500, '<html>oops</html>'), 'LAN request failed with HTTP 500.');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('rejects null JSON payloads with operation-specific errors', async () => {
    const home = allocTempDir('tsubasa-lan-null-json-');
    const fingerprint = computeDbFingerprint(path.join(home, 'data', 'tsubasa.db'));
    let mode = 'health-null';
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      req.resume();
      if (req.url === '/api/health') {
        res.end(mode === 'health-null' ? 'null' : JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: fingerprint, lanFrontend: 'static' }));
      } else if (req.url === '/api/lan/config') {
        res.end(JSON.stringify({ enabled: true, addresses: [] }));
      } else if (req.url === '/api/lan/open-window') {
        res.end('null');
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    try {
      const healthScript = `import { verifyLanServer, printLanStatus } from ${JSON.stringify(pathToFileURL(lanScript).href)};
        try { await verifyLanServer(${JSON.stringify(url)}, ${JSON.stringify(fingerprint)}); process.exitCode = 2; }
        catch (error) { console.log('HEALTH=' + error.message); }
        try { printLanStatus(${JSON.stringify(url)}, null); process.exitCode = 2; }
        catch (error) { console.log('STATUS=' + error.message); }`;
      const checks = await runNodeScript('--import', ['tsx', '--input-type=module', '-e', healthScript], { env: buildIsolatedEnv(home) });
      assert.equal(checks.exitCode, 0, checks.stderr);
      assert.match(checks.stdout, /^HEALTH=Server identity does not match this Tsubasa home\.$/m);
      assert.match(checks.stdout, /^STATUS=Invalid LAN status\.$/m);
      mode = 'open-window-null';
      const openFailure = await runLan(['--server', url, '--no-open'], buildIsolatedEnv(home));
      assert.equal(openFailure.exitCode, 1, openFailure.stderr);
      assert.match(openFailure.stdout, /No network address found\. Connect to Wi-Fi or Ethernet, then run this again\./);
      assert.equal(openFailure.stderr.trim(), 'Invalid desktop window response.');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('runs dev-lan main entrypoint through directory aliases and drive-letter casing', async () => {
    const home = allocTempDir('tsubasa-lan-entry-alias-');
    const aliasDir = path.join(home, 'scripts-alias');
    fs.symlinkSync(path.join(REPO_ROOT, 'scripts'), aliasDir, 'junction');
    try {
      const viaAlias = await runNodeScript('--import', ['tsx', path.join(aliasDir, 'dev-lan.mjs'), '-h'], {
        env: buildIsolatedEnv(home),
      });
      assert.equal(viaAlias.exitCode, 0, viaAlias.stderr);
      assert.match(viaAlias.stdout, /Usage:/);
      if (process.platform === 'win32' && /^[A-Za-z]:/.test(lanScript)) {
        const flipped = (lanScript[0] === lanScript[0].toUpperCase()
          ? lanScript[0].toLowerCase()
          : lanScript[0].toUpperCase()) + lanScript.slice(1);
        const viaFlippedDrive = await runNodeScript('--import', ['tsx', flipped, '-h'], {
          env: buildIsolatedEnv(home),
        });
        assert.equal(viaFlippedDrive.exitCode, 0, viaFlippedDrive.stderr);
        assert.match(viaFlippedDrive.stdout, /Usage:/);
      }
    } finally {
      if (fs.existsSync(aliasDir)) {
        fs.unlinkSync(aliasDir);
      }
    }
  });
});

describe('S5-3: scripts/start.mjs contract checks', () => {
  it('exits 1 with missing bundle diagnostics when dist artifacts are absent', async () => {
    const tempProject = allocTempDir('tsubasa-start-missing-');
    const copiedScript = path.join(tempProject, 'scripts', 'start.mjs');
    fs.mkdirSync(path.dirname(copiedScript), { recursive: true });
    fs.copyFileSync(START_SCRIPT_PATH, copiedScript);

    const bothMissing = await runNodeScript(copiedScript, [], { cwd: tempProject });
    assert.equal(bothMissing.exitCode, 1);
    assert.match(bothMissing.stderr, /dist\/server\/index\.js/);
    assert.match(bothMissing.stderr, /dist\/index\.html/);

    writeTree(tempProject, { 'dist/server/index.js': 'process.exit(0);\n' });

    const clientMissing = await runNodeScript(copiedScript, [], { cwd: tempProject });
    assert.equal(clientMissing.exitCode, 1);
    assert.match(clientMissing.stderr, /dist\/index\.html/);
    assert.doesNotMatch(clientMissing.stderr, /dist\/server\/index\.js/);
  });

  it('starts dist/server/index.js with static serving and exits cleanly in <5s on SIGINT releasing writer.lock', async () => {
    assert.deepEqual(
      findMissingBuildArtifacts(REPO_ROOT),
      [],
      'dist/server/index.js and dist/index.html must exist before running start.mjs live test'
    );

    const homeDir = allocTempDir('tsubasa-start-live-');
    const lockPath = resolveWriterLockPath(homeDir);
    const startModuleUrl = pathToFileURL(START_SCRIPT_PATH).href;

    const runnerCode = [
      `import { runStart } from ${JSON.stringify(startModuleUrl)};`,
      'runStart();',
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  if (chunk.trim() === 'EMIT_SIGINT') {",
      "    process.emit('SIGINT');",
      '  }',
      '});',
      'process.stdin.resume();',
    ].join('\n');

    const child = trackChild(
      spawn(process.execPath, ['--input-type=module', '-e', runnerCode], {
        cwd: REPO_ROOT,
        env: buildIsolatedEnv(homeDir, {
          PORT: '0',
        }),
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
    );

    const stderrChunks: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    try {
      const readyMsg = await waitForServerReadyIpc(child, 20_000, () =>
        Buffer.concat(stderrChunks).toString('utf8')
      );

      assert.ok(readyMsg.port > 0, 'Server must bind an ephemeral port');
      assert.equal(fs.existsSync(lockPath), true, 'writer.lock must exist while server is running');

      const indexRes = await httpGetText(readyMsg.url);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.body, /<!doctype html>/i);

      const exitPromise = waitForChildExit(child, 5000);
      if (process.platform === 'win32') {
        child.stdin?.write('EMIT_SIGINT\n');
      } else {
        child.kill('SIGINT');
      }

      const result = await exitPromise;

      assert.equal(
        result.exitCode,
        0,
        `Expected graceful exit code 0, got ${String(result.exitCode)} (signal=${String(result.signal)}). stderr=${result.stderr}`
      );
      assert.equal(
        fs.existsSync(lockPath),
        false,
        'writer.lock must be released after SIGINT shutdown'
      );
    } finally {
      child.stdin?.end();
      await terminateChildTree(child, { timeoutMs: 3000 });
    }
  });

  it('force-kills a server child that ignores tsubasa-server-shutdown and exits non-zero when writer.lock is held', async () => {
    const stubProject = allocTempDir('tsubasa-start-stub-');
    writeTree(stubProject, {
      'dist/index.html': '<!doctype html><html><body>stub</body></html>',
      'dist/server/index.js': [
        "process.on('message', () => {});",
        "process.on('SIGINT', () => {});",
        "process.on('SIGTERM', () => {});",
        "if (typeof process.send === 'function') process.send({ type: 'tsubasa-server-ready', port: 12345, url: 'http://127.0.0.1:12345' });",
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    });

    let reportedExitCode: number | null = null;
    let resolveExit!: () => void;
    const exitDone = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const handle = runStart({
      projectRoot: stubProject,
      shutdownTimeoutMs: 250,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      exit: (code) => {
        reportedExitCode = code;
        resolveExit();
      },
    });
    assert.ok(handle !== null);
    trackChild(handle.child);

    try {
      await waitForServerReadyIpc(handle.child, 5000);

      handle.requestGracefulShutdown('SIGINT');
      await raceWithTimeout(exitDone, 4000, 'Force-kill timeout did not fire');

      assert.notEqual(reportedExitCode, 0, 'Force-killed child must not report exit code 0');
    } finally {
      await terminateChildTree(handle.child, { timeoutMs: 2000 });
    }

    const lockedHome = allocTempDir('tsubasa-start-locked-');
    const holder = acquireWriterLock({ homeDir: lockedHome, command: 'test-holder' });
    try {
      const blocked = await runNodeScript(START_SCRIPT_PATH, [], {
        cwd: REPO_ROOT,
        env: buildIsolatedEnv(lockedHome, {
          PORT: '0',
        }),
        timeoutMs: 15_000,
      });
      assert.equal(blocked.exitCode, 1);
      assert.match(blocked.stderr, /writer lock is already held/i);
    } finally {
      holder.release();
    }
  });

  it('does not forward tsubasa-server-ready to parent when shutting down while still re-sending shutdown IPC', async () => {
    const stubProject = allocTempDir('tsubasa-start-ready-shutdown-');
    writeTree(stubProject, {
      'dist/index.html': '<!doctype html><html><body>stub</body></html>',
      'dist/server/index.js': [
        'let shutdownCount = 0;',
        "process.on('message', (msg) => {",
        "  if (!msg || typeof msg !== 'object' || msg.type !== 'tsubasa-server-shutdown') return;",
        '  shutdownCount += 1;',
        '  if (shutdownCount === 1) {',
        "    process.send?.({ type: 'tsubasa-server-ready', port: 12345, url: 'http://127.0.0.1:12345' });",
        '    return;',
        '  }',
        "  process.send?.({ type: 'stub-shutdown-count', count: shutdownCount }, () => process.exit(0));",
        '});',
        "process.send?.({ type: 'stub-booted' });",
        'setInterval(() => {}, 60_000);',
      ].join('\n'),
    });

    const startModuleUrl = pathToFileURL(START_SCRIPT_PATH).href;
    const runnerCode = [
      `import { runStart } from ${JSON.stringify(startModuleUrl)};`,
      `const handle = runStart({ projectRoot: ${JSON.stringify(stubProject)}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });`,
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  if (chunk.trim() === 'SHUTDOWN') handle?.requestGracefulShutdown('SIGINT');",
      '});',
      'process.stdin.resume();',
    ].join('\n');

    const child = trackChild(
      spawn(process.execPath, ['--input-type=module', '-e', runnerCode], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
    );

    const messages: Array<Record<string, unknown>> = [];
    let resolveBooted!: () => void;
    const booted = new Promise<void>((resolve) => {
      resolveBooted = resolve;
    });
    child.on('message', (msg) => {
      if (msg && typeof msg === 'object') {
        const rec = msg as Record<string, unknown>;
        messages.push(rec);
        if (rec.type === 'stub-booted') {
          resolveBooted();
        }
      }
    });

    try {
      await raceWithTimeout(booted, 5000, 'Stub server did not emit stub-booted');
      child.stdin?.write('SHUTDOWN\n');
      const result = await waitForChildExit(child, 5000);
      assert.equal(
        result.exitCode,
        0,
        `Expected runner exit code 0, got ${String(result.exitCode)}. stderr=${result.stderr}`
      );
      assert.equal(
        messages.some((msg) => msg.type === 'tsubasa-server-ready'),
        false,
        `tsubasa-server-ready must not be forwarded during shutdown; got ${JSON.stringify(messages)}`
      );
      const countMsg = messages.find((msg) => msg.type === 'stub-shutdown-count');
      assert.deepEqual(countMsg, { type: 'stub-shutdown-count', count: 2 });
    } finally {
      child.stdin?.end();
      await terminateChildTree(child, { timeoutMs: 2000 });
    }
  });
});

describe('S5-3: scripts/package-win.mjs contract checks', () => {
  it(
    'injects and replaces .portable inside a real temp .zip while preserving existing entries',
    { skip: process.platform !== 'win32' },
    async () => {
      const workDir = allocTempDir('tsubasa-pkg-zip-');
      const zipPath = path.join(workDir, 'Tsubasa-0.1.0-portable.zip');
      fs.writeFileSync(
        zipPath,
        createStoredZipBuffer([
          { name: 'README.txt', content: 'Tsubasa archive\n' },
          { name: 'resources/app.txt', content: 'payload-bytes' },
        ])
      );

      const recent = findRecentZipArtifacts(workDir, Date.now());
      assert.deepEqual(recent, [zipPath]);

      injectPortableMarkerIntoZip(zipPath);

      const entriesAfterFirst = await readZipEntries(zipPath);
      assert.equal(entriesAfterFirst.get(PORTABLE_MARKER_NAME), PORTABLE_MARKER_CONTENT);
      assert.equal(entriesAfterFirst.get('README.txt'), 'Tsubasa archive\n');
      assert.equal(entriesAfterFirst.get('resources/app.txt'), 'payload-bytes');

      fs.writeFileSync(
        zipPath,
        createStoredZipBuffer([
          { name: PORTABLE_MARKER_NAME, content: 'stale-marker' },
          { name: 'README.txt', content: 'kept' },
        ])
      );

      injectPortableMarkerIntoZip(zipPath);

      const entriesAfterReplace = await readZipEntries(zipPath);
      assert.equal(entriesAfterReplace.get(PORTABLE_MARKER_NAME), PORTABLE_MARKER_CONTENT);
      assert.equal(entriesAfterReplace.get('README.txt'), 'kept');
    }
  );

  it(
    'fails closed on missing and corrupt .zip archives without creating stray files',
    { skip: process.platform !== 'win32' },
    () => {
      const workDir = allocTempDir('tsubasa-pkg-zip-fail-');
      const missingZip = path.join(workDir, 'does-not-exist.zip');

      assert.throws(() => injectPortableMarkerIntoZip(missingZip), /ZIP archive not found/i);
      assert.equal(
        fs.existsSync(missingZip),
        false,
        'Missing archive path must not be created as a side effect'
      );

      const corruptZip = path.join(workDir, 'corrupt.zip');
      fs.writeFileSync(corruptZip, 'not-a-valid-zip-archive', 'utf8');
      assert.throws(() => injectPortableMarkerIntoZip(corruptZip), /Failed to inject \.portable/i);

      assert.deepEqual(findRecentZipArtifacts(path.join(workDir, 'nonexistent'), Date.now()), []);
    }
  );

  it(
    'kills the entire cmd.exe child process tree via taskkill before running restoreSqlite on Windows',
    { skip: process.platform !== 'win32' },
    async () => {
      const workDir = allocTempDir('tsubasa-pkg-tree-');
      const pidFile = path.join(workDir, 'grandchild.pid');
      const grandchildScript = path.join(workDir, 'grandchild.mjs');
      fs.writeFileSync(
        grandchildScript,
        [
          "import fs from 'node:fs';",
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
          'setInterval(() => {}, 60_000);',
        ].join('\n'),
        'utf8'
      );

      const child = trackChild(
        spawn(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/c', process.execPath, grandchildScript],
          {
            cwd: workDir,
            stdio: 'ignore',
            windowsHide: true,
          }
        )
      );

      const events: string[] = [];
      let grandchildPid = 0;
      let grandchildAliveDuringRestore: boolean | null = null;
      let childRunningDuringRestore: boolean | null = null;

      try {
        grandchildPid = Number(await waitForFileContent(pidFile, child, 10_000));
        assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
        assert.equal(isPidAlive(grandchildPid), true, 'Grandchild must be alive before signal');

        const handleSignal = createSignalTerminationHandler({
          getActiveChild: () => child,
          restoreSqlite: () => {
            events.push('restore');
            childRunningDuringRestore = child.exitCode === null && child.signalCode === null;
            grandchildAliveDuringRestore = isPidAlive(grandchildPid);
          },
          exit: (code) => {
            events.push(`exit:${code}`);
          },
          timeoutMs: 5000,
        });

        const firstPromise = handleSignal('SIGINT');
        const duplicatePromise = handleSignal('SIGTERM');
        assert.equal(duplicatePromise, firstPromise, 'Re-entrant signals must share one teardown');
        await firstPromise;

        assert.equal(
          childRunningDuringRestore,
          false,
          'Wrapper child must have exited before restoreSqlite runs'
        );
        assert.equal(
          grandchildAliveDuringRestore,
          false,
          'taskkill /PID /T /F must terminate grandchild before restoreSqlite runs'
        );
        assert.deepEqual(events, ['restore', 'exit:130']);
      } finally {
        await terminateChildTree(child, { timeoutMs: 2000 });
        forceKillPidIfAlive(grandchildPid);
      }
    }
  );

  it('waits for direct child termination before restoreSqlite and handles failure, null child, and SIGTERM cleanly', async () => {
    const nullResult = await terminateChildTree(null);
    assert.deepEqual(nullResult, { killed: false, timedOut: false });

    const directChild = trackChild(
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000);'], {
        stdio: 'ignore',
        windowsHide: true,
      })
    );
    const loggedErrors: Array<{ message: string; err: unknown }> = [];
    const exitCodes: number[] = [];
    let childAliveDuringRestore: boolean | null = null;

    try {
      const handleSigterm = createSignalTerminationHandler({
        getActiveChild: () => directChild,
        restoreSqlite: () => {
          childAliveDuringRestore = directChild.exitCode === null && directChild.signalCode === null;
          throw new Error('simulated restore failure');
        },
        exit: (code) => {
          exitCodes.push(code);
        },
        logError: (message, err) => {
          loggedErrors.push({ message, err });
        },
      });

      await handleSigterm('SIGTERM');

      assert.equal(childAliveDuringRestore, false);
      assert.equal(loggedErrors.length, 1);
      assert.match(loggedErrors[0].message, /Failed to restore better-sqlite3/i);
      assert.deepEqual(exitCodes, [143]);

      const alreadyExited = await terminateChildTree(directChild);
      assert.deepEqual(alreadyExited, { killed: false, timedOut: false });
    } finally {
      await terminateChildTree(directChild, { timeoutMs: 2000 });
    }
  });

  it('coalesces repeated SIGINT and SIGTERM calls across an in-flight async restoreSqlite', async () => {
    let resolveRestore!: () => void;
    let restoreStarted!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      resolveRestore = resolve;
    });
    const restoreInFlight = new Promise<void>((resolve) => {
      restoreStarted = resolve;
    });

    let restoreCalls = 0;
    const exitCodes: number[] = [];

    const handleTerminationSignal = createSignalTerminationHandler({
      getActiveChild: () => null,
      restoreSqlite: async () => {
        restoreCalls += 1;
        restoreStarted();
        await restoreGate;
      },
      exit: (code) => {
        exitCodes.push(code);
      },
    });

    const firstPromise = handleTerminationSignal('SIGINT');
    let duplicateSigint!: Promise<void>;
    let duplicateSigterm!: Promise<void>;
    try {
      await raceWithTimeout(restoreInFlight, 5000, 'restoreSqlite did not start');
      duplicateSigint = handleTerminationSignal('SIGINT');
      duplicateSigterm = handleTerminationSignal('SIGTERM');
    } finally {
      resolveRestore();
    }

    await Promise.all([firstPromise, duplicateSigint, duplicateSigterm]);
    assert.equal(restoreCalls, 1);
    assert.deepEqual(exitCodes, [130]);
  });
});

describe('S5-3: scripts/sync-demo.mjs contract checks', () => {
  it('verifies every path in CHROME_SOURCE_FILES and BACKDROP_FILE exists on disk', () => {
    const trackedPaths = [BACKDROP_FILE, ...CHROME_SOURCE_FILES];
    assert.ok(trackedPaths.length >= 2);
    assert.equal(
      CHROME_SOURCE_FILES.includes('src/client/features/sidebar/SidebarAccountSearch.tsx'),
      true,
      'CHROME_SOURCE_FILES must track SidebarAccountSearch.tsx for backdrop drift'
    );

    for (const relPath of trackedPaths) {
      assert.equal(
        relPath.includes('\\'),
        false,
        `Tracked chrome path must use POSIX separators: ${relPath}`
      );
      const absPath = path.join(REPO_ROOT, ...relPath.split('/'));
      assert.equal(
        fs.existsSync(absPath) && fs.statSync(absPath).isFile(),
        true,
        `Tracked chrome/backdrop path missing on disk: ${relPath}`
      );
    }
  });

  it('compares directories strictly read-only by POSIX path and SHA-256 digest', () => {
    const workDir = allocTempDir('tsubasa-sync-check-');
    const sourceDir = path.join(workDir, 'dist', 'demo');
    const targetDir = path.join(workDir, 'site', 'public', 'demo');

    const missingBoth = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(missingBoth.ok, false);
    assert.equal(missingBoth.errors.length, 2);
    assert.equal(fs.existsSync(sourceDir), false);
    assert.equal(fs.existsSync(targetDir), false);

    const sampleFiles = {
      'index.html': '<!doctype html><html><body>demo</body></html>',
      'assets/app.js': 'console.log("demo");\n',
      'assets/nested/style.css': 'body { color: #111; }\n',
    };
    writeTree(sourceDir, sampleFiles);

    const missingTarget = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(missingTarget.ok, false);
    assert.equal(fs.existsSync(targetDir), false, '--check must never create missing target dir');

    writeTree(targetDir, sampleFiles);

    const matchResult = runSyncDemoCheck({ sourceDir, targetDir });
    assert.equal(matchResult.ok, true);
    assert.equal(matchResult.fileCount, 3);
    assert.deepEqual(matchResult.missingInTarget, []);
    assert.deepEqual(matchResult.extraInTarget, []);
    assert.deepEqual(matchResult.mismatchedFiles, []);

    fs.rmSync(path.join(targetDir, 'assets', 'nested', 'style.css'));
    const missingFileRes = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(missingFileRes.ok, false);
    assert.deepEqual(missingFileRes.missingInTarget, ['assets/nested/style.css']);

    fs.writeFileSync(
      path.join(targetDir, 'assets', 'nested', 'style.css'),
      'body { color: #222; }\n',
      'utf8'
    );
    const modifiedRes = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(modifiedRes.ok, false);
    assert.equal(modifiedRes.mismatchedFiles.length, 1);
    assert.equal(modifiedRes.mismatchedFiles[0].path, 'assets/nested/style.css');

    fs.writeFileSync(
      path.join(targetDir, 'assets', 'nested', 'style.css'),
      sampleFiles['assets/nested/style.css'],
      'utf8'
    );
    fs.writeFileSync(path.join(targetDir, 'assets', 'extra.txt'), 'stray', 'utf8');
    const extraRes = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(extraRes.ok, false);
    assert.deepEqual(extraRes.extraInTarget, ['assets/extra.txt']);

    fs.rmSync(path.join(targetDir, 'assets', 'extra.txt'));
    fs.rmSync(path.join(sourceDir, 'index.html'));
    fs.rmSync(path.join(targetDir, 'index.html'));
    const missingIndexRes = compareDemoDirectories(sourceDir, targetDir);
    assert.equal(missingIndexRes.ok, false);
    assert.ok(missingIndexRes.errors.some((line) => /index\.html/.test(line)));
  });

  it('enforces read-only CLI --check exit codes, diagnostics, and argument validation', async () => {
    const tempProject = allocTempDir('tsubasa-sync-cli-');
    const copiedScript = path.join(tempProject, 'scripts', 'sync-demo.mjs');
    fs.mkdirSync(path.dirname(copiedScript), { recursive: true });
    fs.copyFileSync(SYNC_DEMO_SCRIPT_PATH, copiedScript);

    const distDemo = path.join(tempProject, 'dist', 'demo');
    const targetDemo = path.join(tempProject, 'site', 'public', 'demo');

    const badArg = await runNodeScript(copiedScript, ['--unknown-flag'], { cwd: tempProject });
    assert.equal(badArg.exitCode, 1);
    assert.match(badArg.stderr, /Unsupported argument/i);

    const missingCli = await runNodeScript(copiedScript, ['--check'], { cwd: tempProject });
    assert.equal(missingCli.exitCode, 1);
    assert.match(missingCli.stderr, /Source demo directory missing/i);
    assert.match(missingCli.stderr, /Target demo directory missing/i);
    assert.equal(fs.existsSync(distDemo), false);
    assert.equal(fs.existsSync(targetDemo), false);

    const demoFiles = {
      'index.html': '<!doctype html><html><body>synced-demo</body></html>',
      'assets/chunk.js': 'export const ok = true;\n',
    };
    writeTree(distDemo, demoFiles);
    writeTree(targetDemo, demoFiles);

    const beforeDist = snapshotTreeState(distDemo);
    const beforeTarget = snapshotTreeState(targetDemo);

    const passCli = await runNodeScript(copiedScript, ['--check'], { cwd: tempProject });
    assert.equal(passCli.exitCode, 0, `Expected --check exit 0, stderr=${passCli.stderr}`);
    assert.match(passCli.stdout, /2 file\(s\) match/i);
    assert.deepEqual(snapshotTreeState(distDemo), beforeDist);
    assert.deepEqual(snapshotTreeState(targetDemo), beforeTarget);

    fs.writeFileSync(path.join(targetDemo, 'assets', 'chunk.js'), 'export const ok = false;\n', 'utf8');
    const beforeMismatchTarget = snapshotTreeState(targetDemo);
    const failCli = await runNodeScript(copiedScript, ['--check'], { cwd: tempProject });
    assert.equal(failCli.exitCode, 1);
    assert.match(failCli.stderr, /SHA-256 mismatch/i);
    assert.match(failCli.stderr, /assets\/chunk\.js/);
    assert.deepEqual(
      snapshotTreeState(targetDemo),
      beforeMismatchTarget,
      '--check failure must not mutate target directory'
    );
  });

  it('syncs demo bundles atomically, rejects missing index.html without mutating target, and keeps warnOnBackdropDrift non-fatal', () => {
    const workDir = allocTempDir('tsubasa-sync-atomic-');
    const sourceDir = path.join(workDir, 'dist', 'demo');
    const publicDir = path.join(workDir, 'site', 'public');
    const targetDir = path.join(publicDir, 'demo');

    writeTree(sourceDir, {
      'index.html': '<!doctype html><html><body>v1</body></html>',
      'assets/a.js': 'v1',
    });
    syncBuiltDemoDir(sourceDir, targetDir);
    assert.equal(compareDemoDirectories(sourceDir, targetDir).ok, true);

    writeTree(sourceDir, {
      'index.html': '<!doctype html><html><body>v2</body></html>',
      'assets/b.js': 'v2',
    });
    fs.rmSync(path.join(sourceDir, 'assets', 'a.js'));
    syncBuiltDemoDir(sourceDir, targetDir);
    assert.equal(compareDemoDirectories(sourceDir, targetDir).ok, true);
    assert.equal(fs.existsSync(path.join(targetDir, 'assets', 'a.js')), false);

    const lingeringTmp = fs
      .readdirSync(publicDir)
      .filter((name) => name.startsWith('.demo-sync-'));
    assert.deepEqual(lingeringTmp, []);

    const badSourceDir = path.join(workDir, 'dist', 'broken-demo');
    writeTree(badSourceDir, { 'assets/only.js': 'broken' });
    const targetBeforeFailure = snapshotTreeState(targetDir);
    assert.throws(() => syncBuiltDemoDir(badSourceDir, targetDir), /Demo build output missing/i);
    assert.deepEqual(snapshotTreeState(targetDir), targetBeforeFailure);

    const nonGitDir = allocTempDir('tsubasa-sync-nogit-');
    const warnings: string[] = [];
    const driftResult = warnOnBackdropDrift({
      repoRoot: nonGitDir,
      warn: (msg) => warnings.push(msg),
    });
    assert.equal(driftResult, null);
    assert.deepEqual(warnings, []);
  });

  it('detects symlink cycles and wraps broken symlink stat errors with path context', () => {
    const cycleDir = allocTempDir('tsubasa-sync-cycle-');
    const loopLink = path.join(cycleDir, 'loop');
    try {
      fs.writeFileSync(path.join(cycleDir, 'index.html'), 'demo', 'utf8');
      fs.symlinkSync(cycleDir, loopLink, 'junction');
      assert.throws(() => collectDirectoryDigests(cycleDir), /Symlink cycle detected/i);
    } finally {
      if (fs.existsSync(loopLink) || fs.lstatSync(loopLink, { throwIfNoEntry: false })) {
        fs.unlinkSync(loopLink);
      }
    }

    const brokenDir = allocTempDir('tsubasa-sync-broken-link-');
    const missingTarget = path.join(allocTempDir('tsubasa-sync-missing-target-'), 'gone');
    const brokenLink = path.join(brokenDir, 'dangling');
    try {
      fs.writeFileSync(path.join(brokenDir, 'index.html'), 'demo', 'utf8');
      fs.symlinkSync(missingTarget, brokenLink, 'junction');
      assert.throws(
        () => collectDirectoryDigests(brokenDir),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('Failed to stat symlink') &&
          err.message.includes(brokenLink)
      );
    } finally {
      if (fs.lstatSync(brokenLink, { throwIfNoEntry: false })) {
        fs.unlinkSync(brokenLink);
      }
    }
  });

  it('replaces in place by copying before pruning stale entries and preserving destination on copy error', () => {
    const workDir = allocTempDir('tsubasa-sync-inplace-');
    const sourceDir = path.join(workDir, 'src');
    const destDir = path.join(workDir, 'dest');

    writeTree(destDir, {
      'index.html': 'old-index',
      'stale-top.txt': 'remove-me',
      'assets/keep.js': 'old-keep',
      'assets/stale-nested.js': 'remove-nested',
      'old-dir/file.txt': 'remove-dir',
    });
    writeTree(sourceDir, {
      'index.html': 'new-index',
      'assets/keep.js': 'new-keep',
      'assets/added.js': 'added',
    });

    replaceInPlace(sourceDir, destDir);
    assert.deepEqual(snapshotTreeState(destDir), [
      ['assets/', 'dir'],
      ['assets/added.js', 'added'],
      ['assets/keep.js', 'new-keep'],
      ['index.html', 'new-index'],
    ]);

    const snapshotBeforeError = snapshotTreeState(destDir);
    const missingSource = path.join(workDir, 'does-not-exist');
    assert.throws(() => replaceInPlace(missingSource, destDir));
    assert.deepEqual(snapshotTreeState(destDir), snapshotBeforeError);
  });

  it('logs buildResult.error.message and returns 1 when sync-demo build spawn errors', () => {
    const errors: string[] = [];
    const exitCode = runSyncDemoMain([], {
      spawnSync: () => ({
        status: null,
        error: new Error('ENOENT: npm.cmd not found'),
      }),
      error: (message: string) => errors.push(message),
    });
    assert.equal(exitCode, 1);
    assert.deepEqual(errors, ['ENOENT: npm.cmd not found']);
  });
});

function statPathSignature(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

describe('U3-V: scripts/verify-env.mjs contract checks', () => {
  it('validates CLI arguments, rejects repo-root paths, and strips inherited TSUBASA_* and PORT env', async () => {
    assert.deepEqual(parseVerifyEnvArgs(['up']), {
      command: 'up',
      accounts: 2,
      serveStatic: null,
      runDir: null,
    });
    assert.deepEqual(parseVerifyEnvArgs(['up', '--accounts', '0', '--no-serve-static']), {
      command: 'up',
      accounts: 0,
      serveStatic: false,
      runDir: null,
    });
    assert.deepEqual(parseVerifyEnvArgs(['doctor', '--run', 'C:\\tmp\\run.json', '--expected-pools', '1']), {
      command: 'doctor',
      runTarget: 'C:\\tmp\\run.json',
      expectedPools: 1,
      cdpPort: null,
    });
    assert.deepEqual(parseVerifyEnvArgs(['down', '--run', 'C:\\tmp\\run-dir']), {
      command: 'down',
      runTarget: 'C:\\tmp\\run-dir',
    });

    assert.throws(() => parseVerifyEnvArgs([]), /Missing subcommand/i);
    assert.throws(() => parseVerifyEnvArgs(['bogus']), /Unknown subcommand/i);
    assert.throws(() => parseVerifyEnvArgs(['up', '--unknown']), /Unsupported argument/i);
    assert.throws(() => parseVerifyEnvArgs(['up', '--accounts', '99']), /--accounts must be <= 10/i);
    assert.throws(() => parseVerifyEnvArgs(['doctor']), /doctor requires --run/i);
    assert.throws(() => parseVerifyEnvArgs(['down']), /down requires --run/i);

    assert.throws(() => assertIsolatedRunDir(REPO_ROOT), /inside repository root/i);
    assert.throws(
      () => assertIsolatedRunDir(path.join(REPO_ROOT, 'data', 'verify-test')),
      /inside repository root/i
    );
    assert.throws(
      () => assertIsolatedRunDir(path.join(REPO_ROOT, '.agents', 'verification-evidence', 'run-1')),
      /inside repository root/i
    );

    const tempRunDir = allocTempDir('tsubasa-verify-env-unit-');
    const prevTsubasa = process.env.TSUBASA_HOME;
    const prevPort = process.env.PORT;
    process.env.TSUBASA_HOME = path.join(REPO_ROOT, 'data');
    process.env.PORT = '9999';
    try {
      const isolated = buildIsolatedVerifyEnv(tempRunDir);
      assert.equal(isolated.TSUBASA_HOME, path.join(tempRunDir, 'home'));
      assert.equal(isolated.TSUBASA_ELECTRON_USER_DATA, path.join(tempRunDir, 'userdata'));
      assert.equal(isolated.TSUBASA_NO_ERROR_DIALOG, '1');
      assert.equal(isolated.TSUBASA_DEBUG, '1');
      assert.equal(isolated.TSUBASA_DRIVE_RETRY_SCALE, '0.01');
      assert.equal('PORT' in isolated, false);
    } finally {
      if (prevTsubasa === undefined) {
        delete process.env.TSUBASA_HOME;
      } else {
        process.env.TSUBASA_HOME = prevTsubasa;
      }
      if (prevPort === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = prevPort;
      }
    }

    const badSubcommand = await runNodeScript(VERIFY_ENV_SCRIPT_PATH, ['invalid-cmd']);
    assert.equal(badSubcommand.exitCode, 1);
    const badErr = JSON.parse(badSubcommand.stderr) as { ok: boolean; error: string };
    assert.equal(badErr.ok, false);
    assert.match(badErr.error, /Unknown subcommand/i);
  });

  it('rejects existing runs before writing and cleans a failed fresh startup', async () => {
    const parent = allocTempDir('tsubasa-verify-existing-');
    const sentinel = path.join(parent, 'daemon-config.json');
    fs.writeFileSync(sentinel, 'keep');
    await assert.rejects(runVerifyEnvUp({ runDir: parent, timeoutMs: 0 }), { code: 'EEXIST' });
    assert.deepEqual(fs.readdirSync(parent), ['daemon-config.json']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    const fresh = path.join(parent, 'fresh');
    await assert.rejects(runVerifyEnvUp({ runDir: fresh, timeoutMs: 0 }), /Timed out/);
    assert.equal(fs.existsSync(fresh), false);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  });

  it('requires a numeric writer lock held by the daemon', () => {
    for (const writerLock of [undefined, null, {}, { pid: '12' }, { pid: 13 }]) {
      assert.equal(hasDaemonWriterLock({ writerLock }, 12), false);
    }
    assert.equal(hasDaemonWriterLock({ writerLock: { pid: 12 } }, 12), true);
  });

  it('leaves copied runs, mismatched paths and unrelated PIDs untouched', async () => {
    const copy = allocTempDir('tsubasa-verify-copy-');
    const runDir = path.join(copy, 'owned');
    const manifest = await runVerifyEnvUp({ runDir, accounts: 0, serveStatic: false });
    const runTarget = manifest.runJsonPath;
    const original = JSON.stringify(manifest);
    try {
      fs.writeFileSync(path.join(copy, 'run.json'), original);
      await assert.rejects(runVerifyEnvDown({ runTarget: copy }), /runDir does not match/);
      for (const key of ['runJsonPath', 'homeDir', 'userDataDir', 'dbPath', 'writerLockPath', 'oauthsDir']) {
        fs.writeFileSync(runTarget, JSON.stringify({ ...manifest, [key]: copy }));
        await assert.rejects(runVerifyEnvDown({ runTarget }), new RegExp(`${key} does not match`));
      }
      const pids = { daemon: process.pid, server: process.pid, fakeDrive: process.pid };
      fs.writeFileSync(runTarget, JSON.stringify({ ...manifest, pids }));
      await assert.rejects(runVerifyEnvDown({ runTarget }), /shutdown authentication/);
      fs.writeFileSync(runTarget, JSON.stringify({
        ...manifest,
        control: { ...manifest.control, shutdownToken: 'wrong' },
      }));
      await assert.rejects(runVerifyEnvDown({ runTarget }), /shutdown authentication/);
      assert.equal(isVerifyPidAlive(manifest.pids.daemon), true);
      assert.equal(fs.existsSync(manifest.writerLockPath), true);
    } finally {
      fs.writeFileSync(runTarget, original);
      await runVerifyEnvDown({ runTarget });
    }
    assert.equal(fs.readFileSync(path.join(copy, 'run.json'), 'utf8'), original);
  });

  it('runs up -> doctor -> down -> idempotent down cleanly without touching repo data/tsubasa.db', async () => {
    const repoDbPath = path.join(REPO_ROOT, 'data', 'tsubasa.db');
    const repoWalPath = `${repoDbPath}-wal`;
    const dbSigBefore = statPathSignature(repoDbPath);
    const walSigBefore = statPathSignature(repoWalPath);

    let manifest: VerifyEnvRunManifest | null = null;
    try {
      const upResult = await runNodeScript(
        VERIFY_ENV_SCRIPT_PATH,
        ['up', '--accounts', '1', '--no-serve-static'],
        { timeoutMs: 30_000 }
      );
      assert.equal(
        upResult.exitCode,
        0,
        `verify-env up failed: stdout=${upResult.stdout} stderr=${upResult.stderr}`
      );
      manifest = JSON.parse(upResult.stdout) as VerifyEnvRunManifest;

      assert.equal(manifest.version, 1);
      assert.equal(fs.existsSync(manifest.runJsonPath), true);
      assert.equal(fs.existsSync(manifest.dbPath), true);
      assert.equal(fs.existsSync(manifest.writerLockPath), true);
      assert.equal(fs.existsSync(path.join(manifest.oauthsDir, 'verify-1.json')), true);
      assert.equal(fs.existsSync(path.join(manifest.oauthsDir, 'verify-1.tokens.json')), true);
      assert.equal(manifest.accounts.length, 1);
      assert.equal(isVerifyPidAlive(manifest.pids.daemon), true);
      assert.equal(manifest.dbFingerprint, computeVerifyDbFingerprint(manifest.dbPath));

      const doctorResult = await runNodeScript(
        VERIFY_ENV_SCRIPT_PATH,
        ['doctor', '--run', manifest.runDir],
        { timeoutMs: 15_000 }
      );
      assert.equal(
        doctorResult.exitCode,
        0,
        `verify-env doctor failed: stdout=${doctorResult.stdout} stderr=${doctorResult.stderr}`
      );
      const doctorJson = JSON.parse(doctorResult.stdout) as {
        ok: boolean;
        checks: Record<string, boolean | null>;
        errors: string[];
      };
      assert.equal(doctorJson.ok, true);
      assert.equal(doctorJson.checks.pidsAlive, true);
      assert.equal(doctorJson.checks.healthOk, true);
      assert.equal(doctorJson.checks.fingerprintMatch, true);
      assert.equal(doctorJson.checks.debugStateOk, true);
      assert.equal(doctorJson.checks.zeroInFlightReservations, true);
      assert.equal(doctorJson.checks.poolCountMatch, true);
      assert.equal(doctorJson.checks.fakeDriveOk, true);
      assert.deepEqual(doctorJson.errors, []);

      const downResult = await runNodeScript(
        VERIFY_ENV_SCRIPT_PATH,
        ['down', '--run', manifest.runJsonPath],
        { timeoutMs: 15_000 }
      );
      assert.equal(
        downResult.exitCode,
        0,
        `verify-env down failed: stdout=${downResult.stdout} stderr=${downResult.stderr}`
      );
      const downJson = JSON.parse(downResult.stdout) as {
        ok: boolean;
        alreadyCleaned: boolean;
        removedRunDir: boolean;
        writerLockExists: boolean;
      };
      assert.equal(downJson.ok, true);
      assert.equal(downJson.alreadyCleaned, false);
      assert.equal(downJson.removedRunDir, true);
      assert.equal(downJson.writerLockExists, false);
      assert.equal(isVerifyPidAlive(manifest.pids.daemon), false);
      assert.equal(fs.existsSync(manifest.runDir), false);
      assert.equal(fs.existsSync(manifest.writerLockPath), false);

      const secondDown = await runNodeScript(
        VERIFY_ENV_SCRIPT_PATH,
        ['down', '--run', manifest.runJsonPath],
        { timeoutMs: 10_000 }
      );
      assert.equal(secondDown.exitCode, 0);
      const secondDownJson = JSON.parse(secondDown.stdout) as {
        ok: boolean;
        alreadyCleaned: boolean;
      };
      assert.equal(secondDownJson.ok, true);
      assert.equal(secondDownJson.alreadyCleaned, true);

      assert.equal(statPathSignature(repoDbPath), dbSigBefore);
      assert.equal(statPathSignature(repoWalPath), walSigBefore);
    } finally {
      if (manifest && fs.existsSync(manifest.runDir)) {
        await runVerifyEnvDown({ runTarget: manifest.runJsonPath });
      }
    }
  });

  it('fails closed on missing/corrupt run.json, dead PID, and mismatched dbFingerprint', async () => {
    const missingDir = path.join(allocTempDir('tsubasa-verify-missing-'), 'absent-run');
    const missingDoctor = await runVerifyEnvDoctor({ runTarget: missingDir });
    assert.equal(missingDoctor.ok, false);
    assert.ok(missingDoctor.errors.some((line) => /Run manifest not found/i.test(line)));

    const corruptDir = allocTempDir('tsubasa-verify-corrupt-');
    const corruptRunJson = path.join(corruptDir, 'run.json');
    fs.writeFileSync(corruptRunJson, '{not-valid-json', 'utf8');
    assert.throws(() => readRunManifest(corruptRunJson), /Corrupt JSON/i);

    const corruptDoctor = await runNodeScript(VERIFY_ENV_SCRIPT_PATH, [
      'doctor',
      '--run',
      corruptRunJson,
    ]);
    assert.equal(corruptDoctor.exitCode, 1);

    const corruptDown = await runNodeScript(VERIFY_ENV_SCRIPT_PATH, [
      'down',
      '--run',
      corruptRunJson,
    ]);
    assert.equal(corruptDown.exitCode, 1);
    assert.equal(
      fs.existsSync(corruptDir),
      true,
      'down must not delete a directory whose run.json is corrupt'
    );

    let targets: unknown[] = [];
    const foreignServer = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.end(JSON.stringify(targets));
        return;
      }
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'tsubasa-backend',
            dbFingerprint: 'deadbeef00000000000000000000000000000000000000000000000000000000',
          })
        );
        return;
      }
      if (req.url === '/api/debug/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            serverCore: {
              inFlightAccountReservations: {},
              writerLock: { pid: process.pid },
              sqlite: { userVersion: 6 },
            },
          })
        );
        return;
      }
      if (req.url === '/api/pools') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pools: [{ id: 1 }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accounts: [] }));
    });

    await new Promise<void>((resolve) => foreignServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = foreignServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const stubUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const mismatchDir = allocTempDir('tsubasa-verify-mismatch-');
      const mismatchHome = path.join(mismatchDir, 'home');
      const mismatchDbPath = path.join(mismatchHome, 'data', 'tsubasa.db');
      fs.mkdirSync(path.dirname(mismatchDbPath), { recursive: true });
      const mismatchManifest: VerifyEnvRunManifest = {
        version: 1,
        createdAt: new Date().toISOString(),
        runDir: mismatchDir,
        runJsonPath: path.join(mismatchDir, 'run.json'),
        homeDir: mismatchHome,
        userDataDir: path.join(mismatchDir, 'userdata'),
        dbPath: mismatchDbPath,
        writerLockPath: path.join(mismatchHome, 'data', 'tsubasa.writer.lock'),
        oauthsDir: path.join(mismatchHome, '.oauths'),
        dbFingerprint: computeVerifyDbFingerprint(mismatchDbPath),
        expectedSchemaVersion: 6,
        expectedPoolCount: 1,
        pids: { daemon: process.pid, server: process.pid, fakeDrive: process.pid },
        ports: { server: addr.port, fakeDrive: addr.port, control: addr.port },
        urls: { server: stubUrl, fakeDrive: stubUrl, control: stubUrl },
        control: { shutdownUrl: `${stubUrl}/shutdown`, shutdownToken: 'unused' },
        env: {
          TSUBASA_HOME: mismatchHome,
          TSUBASA_ELECTRON_USER_DATA: path.join(mismatchDir, 'userdata'),
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DEBUG: '1',
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          TSUBASA_DRIVE_ENDPOINT: stubUrl,
        },
        accounts: [],
      };
      fs.writeFileSync(mismatchManifest.runJsonPath, JSON.stringify(mismatchManifest), 'utf8');

      const mismatchResult = await runVerifyEnvDoctor({ runTarget: mismatchManifest.runJsonPath });
      assert.equal(mismatchResult.ok, false);
      assert.equal(mismatchResult.checks.fingerprintMatch, false);
      assert.ok(
        mismatchResult.errors.some((line) => /belongs to a different Tsubasa instance/i.test(line))
      );

      const deadPidManifest: VerifyEnvRunManifest = {
        ...mismatchManifest,
        pids: { daemon: 999_999_991, server: 999_999_991, fakeDrive: 999_999_991 },
      };
      fs.writeFileSync(mismatchManifest.runJsonPath, JSON.stringify(deadPidManifest), 'utf8');

      const deadPidResult = await runVerifyEnvDoctor({ runTarget: mismatchManifest.runJsonPath });
      assert.equal(deadPidResult.ok, false);
      assert.equal(deadPidResult.checks.pidsAlive, false);
      assert.ok(deadPidResult.errors.some((line) => /not alive/i.test(line)));
      const runTarget = mismatchManifest.runJsonPath;
      await assert.rejects(runVerifyEnvDown({ runTarget }), /Cannot verify live daemon/);
      assert.equal(fs.existsSync(runTarget), true);
      fs.writeFileSync(runTarget, JSON.stringify(mismatchManifest));
      await assert.rejects(runVerifyEnvDown({ runTarget }), /shutdown authentication/);
      for (targets of [[], [{ type: 'page', url: 'https://example.org/' }]]) {
        const result = await runVerifyEnvDoctor({ runTarget, cdpPort: addr.port });
        assert.equal(result.checks.cdpOk, false);
        assert.ok(result.errors.some((line) => line.includes('No CDP page')));
      }
    } finally {
      await new Promise<void>((resolve) => foreignServer.close(() => resolve()));
    }
  });
});

describe('Architecture checks', () => {
  it('limits the RPC exception to named type imports of AppType', () => {
    const file = 'src/client/api.ts';
    const valid = "import type { AppType } from '../server/app.js';";
    assert.deepEqual(checkSourceText(file, valid), []);
    for (const source of [
      "import { AppType } from '../server/app.js';",
      "import type { AppType, Other } from '../server/app.js';",
      "import type * as API from '@/server/app.js';",
      "export type { AppType } from '../server/app.js';",
      valid + ' export type { AppType as Backend };',
      "type Leak = import('../server/app.js').CreateAppOptions;",
      "type Nested = import('react').RefObject<import('../server/app.js').CreateAppOptions>;",
    ]) {
      const violations = checkSourceText(file, source);
      assert.deepEqual(violations.map((v) => v.rule), ['no-client-api-server-import'], source);
    }
  });

  it('counts only writer metadata and yieldToMain calls against their exceptions', () => {
    for (const [file, allowed, other] of [
      ['src/server/lock.ts', 'const lock: WriterLockMetadata = { cwd: options.cwd ?? process.cwd() };',
        'const paths = { cwd: process.cwd() };'],
      ['src/client/utils/queryCache.ts', 'function yieldToMain() { setTimeout(resolve, 0); }',
        'function defer() { setTimeout(resolve, 0); }'],
    ]) {
      assert.deepEqual(checkSourceText(file, allowed), []);
      const extra = checkSourceText(file, allowed + '\n' + other);
      assert.deepEqual(extra.map((v) => v.line), [2]);
      const replaced = checkSourceText(file, '\n' + other);
      assert.equal(replaced.length, 2);
      assert.ok(replaced.some((v) => v.line === 2 && !v.detail));
      assert.ok(replaced.some((v) => v.detail === 'stale allowlist expects 1, found 0'));
    }
  });

  it('resolves process, sqlite and timer aliases within their lexical scopes', () => {
    const route = checkSourceText('src/server/routes/sample.ts', [
      "import { cwd as here } from 'node:process';",
      "import * as database from '../db/index.js';",
      "import { sqlite as connection } from '../db/index.js';",
      'const { prepare: query } = database.sqlite;',
      'const { cwd: directory } = globalThis.process;',
      'here(); directory();',
      'query(sql); connection.prepare(sql);',
      'function local(process, sqlite, query) { process.cwd(); sqlite.prepare(sql); query(sql); }',
    ].join('\n'));
    assert.deepEqual(route.map((v) => [v.rule, v.line]), [
      ['no-process-cwd', 6], ['no-process-cwd', 6],
      ['no-route-sqlite-prepare', 7], ['no-route-sqlite-prepare', 7],
    ]);
    const ui = checkSourceText('src/client/sample.tsx', [
      "import * as timers from 'node:timers';",
      "import { setTimeout } from './scheduler.js';",
      'const { requestIdleCallback: idle } = window;',
      "const { ['setTimeout']: later } = window;",
      'const frame = self.requestAnimationFrame;',
      'timers.setInterval(fn, 20); later(fn, 0); idle(fn); frame(() => frame(fn));',
      'setTimeout(fn, 0);',
      'function local(frame, window) { frame(fn); window.setInterval(fn, 20); }',
    ].join('\n'));
    assert.deepEqual(ui.map((v) => v.rule).sort(), [
      'no-nested-raf', 'no-request-idle-callback', 'no-tsx-raw-timer',
      'no-tsx-raw-timer', 'no-tsx-raw-timer', 'no-tsx-raw-timer', 'no-zero-delay-set-timeout',
    ]);
  });

  it('skips an absent site and rejects a checkout missing its tsconfig', async () => {
    const cwd = allocTempDir('tsubasa-site-types-');
    const script = path.join(REPO_ROOT, 'scripts/check-site.mjs');
    const absent = await runNodeScript(script, [], { cwd });
    assert.equal(absent.exitCode, 0, absent.stderr);
    writeTree(cwd, { 'site/package.json': '{}' });
    const incomplete = await runNodeScript(script, [], { cwd });
    assert.notEqual(incomplete.exitCode, 0);
    assert.match(incomplete.stdout, /TS5058.*site\/tsconfig.json/);
  });

  it('checks host imports, layer boundaries, new subfolders and type cycles', async () => {
    const cwd = allocTempDir('tsubasa-deps-');
    const script = path.join(cwd, 'scripts/check-deps.mjs');
    writeTree(cwd, {
      'tsconfig.json': '{}',
      'vite.config.ts': "import './src/server/ports.js'; import './scripts/config.mjs';",
      'scripts/config.mjs': "import '../src/server/lock.js'; import '../site/src/page.js';",
      'scripts/verify.mjs': "import('../src/server/db/index.js');",
      'site/src/page.ts': '',
      'src/cli/index.ts': '',
      'src/cli/transport.ts': [
        "import '../server/paths.js'; import '../server/db/index.js';",
        "import('../server/app.js'); import('../server/drive/core/auth.js');",
        "import('../server/drive/core/private.js');",
      ].join('\n'),
      'src/electron/serverHost.ts': [
        "import '../server/ports.js'; import '../server/db/index.js';",
        "import('../server/index.js'); import('../server/app.js');",
      ].join('\n'),
      'src/electron/serverProbe.ts': "import type { Lock } from '../server/lock.js'; import '../cli/index.js';",
      'src/client/api.ts': "import type { AppType } from '../server/app.js'; import type { Lock } from '../server/lock.js';",
      'src/client/features/new/index.ts': "import './helper.js'; import '../sibling/index.js'; import '../../shell/app.js';",
      'src/client/features/new/helper.ts': '',
      'src/client/features/sibling/index.ts': '',
      'src/client/shell/app.ts': "import '../../cli/index.js'; import '../../../site/src/page.js';",
      'src/server/app.ts': "import '../client/shell/app.js'; import '../cli/index.js';",
      'src/server/index.ts': '',
      'src/server/paths.ts': '',
      'src/server/ports.ts': '',
      'src/server/lock.ts': '',
      'src/server/db/index.ts': "import '../app.js';",
      'src/server/routes/debug.ts': "import '../drive/debugState.js';",
      'src/server/drive/index.ts': "import '../routes/debug.js';",
      'src/server/drive/debugState.ts': '',
      'src/server/drive/core/auth.ts': '',
      'src/server/drive/core/private.ts': '',
      'src/server/drive/jobs/new.ts': "import './helpers.js';",
      'src/server/drive/jobs/recovery.ts': "import './helpers.js';",
      'src/server/drive/jobs/helpers.ts': '',
      'src/server/a.ts': "import type { B } from './b.js';",
      'src/server/b.ts': "import type { A } from './a.js';",
      'src/shared/a.ts': "import type { B } from './b.js';",
      'src/shared/b.ts': "import type { A } from './a.js';",
    });
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/check-deps.mjs'), script);
    fs.copyFileSync(path.join(REPO_ROOT, '.dependency-cruiser.cjs'), path.join(cwd, '.dependency-cruiser.cjs'));
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
    const diagnostics = await runNodeScript(script, [], { cwd });
    assert.notEqual(diagnostics.exitCode, 0);
    assert.match(diagnostics.stdout + diagnostics.stderr, /Keep each feature independent/);
    const json = await runNodeScript(script, ['--output-type', 'json'], { cwd });
    const graph: ICruiseResult = JSON.parse(json.stdout);
    assert.ok(graph.modules.some((module) => module.source === 'scripts/verify.mjs'));
    assert.deepEqual(graph.summary.violations.map((violation) => violation.rule.name).sort(), [
      'no-cli-transport-dynamic-server-internals',
      'no-client-api-to-server-internals',
      'no-client-feature-cross-imports',
      'no-client-feature-cross-imports',
      'no-drive-jobs-leaf-siblings',
      'no-drive-to-routes',
      'no-electron-dynamic-server-internals',
      'no-electron-server-outside-host',
      'no-external-drive-deep-imports',
      'no-imports-from-cli',
      'no-imports-from-cli',
      'no-imports-from-cli',
      'no-root-src-to-site',
      'no-server-circular',
      'no-server-domain-to-entry',
      'no-server-to-client',
      'no-shared-circular',
      'no-static-server-internals-in-hosts',
      'no-static-server-internals-in-hosts',
      'no-vite-server-or-site-internals',
      'no-vite-server-or-site-internals',
    ]);
  });
});

describe('U3-V: scripts/check-guardrails.mjs Stage 2 no-unallowlisted-comment', () => {
  it('counts contiguous comment blocks accurately and excludes shebangs, .d.ts, and test/**', () => {
    const adjacent = checkSourceText(
      'src/server/sample.ts',
      ['// line one', '// line two', 'export const a = 1;'].join('\n')
    );
    assert.equal(adjacent.length, 1);
    assert.equal(adjacent[0].rule, 'no-unallowlisted-comment');
    assert.equal(adjacent[0].line, 1);

    const blankSplit = checkSourceText(
      'src/server/sample.ts',
      ['// line one', '', '// line two', 'export const a = 1;'].join('\n')
    );
    assert.deepEqual(
      blankSplit.map((v) => v.line),
      [1, 3]
    );

    const trailingInline = checkSourceText(
      'src/server/sample.ts',
      [
        '// leading standalone',
        'export const a = 1; // trailing inline',
        '// following standalone',
        'export const b = 2;',
      ].join('\n')
    );
    assert.deepEqual(
      trailingInline.map((v) => v.line),
      [1, 2, 3]
    );

    const blockAndJsdoc = checkSourceText(
      'src/server/sample.ts',
      [
        '/* block comment */',
        '/** jsdoc comment */',
        'export const a = 1;',
        '// eof comment',
      ].join('\n')
    );
    assert.deepEqual(
      blockAndJsdoc.map((v) => v.line),
      [1, 2, 4]
    );

    const jsxComment = checkSourceText(
      'src/client/sample.tsx',
      'export function Demo() { return <div>{/* jsx comment */}</div>; }\n'
    );
    assert.equal(jsxComment.length, 1);
    assert.equal(jsxComment[0].rule, 'no-unallowlisted-comment');

    const jsxText = checkSourceText(
      'src/client/sample.tsx',
      '<div>// FIXME\n<span />/* rendered */\n{/* real comment */}</div>'
    );
    assert.deepEqual(jsxText.map((v) => [v.rule, v.line]), [['no-unallowlisted-comment', 3]]);

    assert.deepEqual(
      checkSourceText('scripts/sample.mjs', '#!/usr/bin/env node\nexport const ok = true;\n'),
      []
    );
    assert.deepEqual(
      checkSourceText('src/shared/types.d.ts', '// declaration comment\nexport type X = string;\n'),
      []
    );
    assert.deepEqual(
      checkSourceText('test/unit/sample.test.ts', '// test comment\nexport const t = 1;\n'),
      []
    );
  });

  it('enforces exact RULE_ALLOWLISTS counts and flags stale or exceeded allowlists', () => {
    const allowlistedPath = 'scripts/dev.mjs';

    const stale = checkSourceText(allowlistedPath, 'export const ok = true;\n');
    assert.equal(stale.length, 1);
    assert.equal(stale[0].rule, 'no-unallowlisted-comment');
    assert.match(stale[0].detail ?? '', /stale allowlist expects 1, found 0/i);

    const exact = checkSourceText(
      allowlistedPath,
      ['// Windows cmd.exe boundary note', 'export const ok = true;'].join('\n')
    );
    assert.deepEqual(exact, []);

    const exceeded = checkSourceText(
      allowlistedPath,
      [
        '// first comment block',
        'export const a = 1;',
        '// second comment block',
        'export const b = 2;',
      ].join('\n')
    );
    assert.equal(exceeded.length, 2);
    for (const violation of exceeded) {
      assert.equal(violation.rule, 'no-unallowlisted-comment');
      assert.match(violation.detail ?? '', /allowlist expects 1, found 2/i);
    }
  });
});

describe('frontend audit annotator and lint script coverage', () => {
  it('serves images strictly inside AUDIT_ROOT and blocks sibling prefix traversal', async () => {
    const workDir = allocTempDir('tsubasa-audit-server-');
    const auditDir = path.join(workDir, 'audit');
    const siblingDir = path.join(workDir, 'audit-secret');
    const okBytes = Buffer.from('89504e470d0a1a0a0000000d49484452ok', 'utf8');
    const secretBytes = Buffer.from('secret-sibling-bytes', 'utf8');
    fs.mkdirSync(path.join(auditDir, 'valid'), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(auditDir, 'valid', 'ok.png'), okBytes);
    fs.writeFileSync(path.join(siblingDir, 'secret.png'), secretBytes);

    const portServer = http.createServer();
    await new Promise<void>((resolve) => portServer.listen(0, '127.0.0.1', resolve));
    const address = portServer.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      portServer.close((err) => (err ? reject(err) : resolve()))
    );

    const auditServerPath = path.join(REPO_ROOT, '.agents', 'frontend-audit', 'server.mjs');
    const child = trackChild(
      spawn(process.execPath, [auditServerPath, '--dir', auditDir, '--port', String(port)], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    );

    let stdout = '';
    let stderr = '';
    const readyLine = `Frontend audit annotator listening on http://localhost:${port}`;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.off('exit', onExit);
          child.off('error', onError);
          fn();
        };
        const onData = (chunk: Buffer | string) => {
          stdout += chunk.toString();
          if (stdout.includes(readyLine)) {
            finish(resolve);
          }
        };
        const onErrData = (chunk: Buffer | string) => {
          stderr += chunk.toString();
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          finish(() =>
            reject(new Error(`Audit server exited early (code=${String(code)}, signal=${String(signal)}): ${stderr}`))
          );
        };
        const onError = (err: Error) => {
          finish(() => reject(err));
        };
        const timer = setTimeout(() => {
          finish(() => reject(new Error(`Timed out waiting for audit server. stdout=${stdout} stderr=${stderr}`)));
        }, 10_000);

        child.stdout?.on('data', onData);
        child.stderr?.on('data', onErrData);
        child.once('exit', onExit);
        child.once('error', onError);
      });

      const rawGet = (rawPath: string) =>
        new Promise<{ status: number; contentType: string | undefined; body: Buffer }>((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, method: 'GET', path: rawPath },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  contentType: res.headers['content-type'],
                  body: Buffer.concat(chunks),
                });
              });
            }
          );
          req.on('error', reject);
          req.end();
        });

      const okRes = await rawGet('/images/valid/ok.png');
      assert.equal(okRes.status, 200);
      assert.equal(okRes.contentType, 'image/png');
      assert.deepEqual(okRes.body, okBytes);

      const siblingRes = await rawGet(`/images/${encodeURIComponent('../audit-secret/secret.png')}`);
      assert.equal(siblingRes.status, 404);
      assert.equal(siblingRes.body.toString('utf8'), 'Not found');

      const rootRes = await rawGet('/images/');
      assert.equal(rootRes.status, 404);
      assert.equal(rootRes.body.toString('utf8'), 'Not found');

      const dirRes = await rawGet('/images/valid/');
      assert.equal(dirRes.status, 404);
      assert.equal(dirRes.body.toString('utf8'), 'Not found');

      const missingRes = await rawGet('/images/missing.png');
      assert.equal(missingRes.status, 404);
      assert.equal(missingRes.body.toString('utf8'), 'Not found');
    } finally {
      await terminateChildTree(child, { timeoutMs: 2000 });
    }
  });

  it('runs package.json lint args against all added config/audit targets and tolerates an absent site directory', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: { lint?: string };
    };
    const lintScript = pkg.scripts?.lint ?? '';
    assert.ok(lintScript.startsWith('oxlint '), `Unexpected lint script: ${lintScript}`);
    const lintArgs = lintScript.split(/\s+/).slice(1);
    const oxlintBin = path.join(REPO_ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');
    assert.equal(fs.existsSync(oxlintBin), true, `Missing oxlint binary at ${oxlintBin}`);

    const oxlintConfig = fs.readFileSync(path.join(REPO_ROOT, '.oxlintrc.json'), 'utf8');
    const addedTargets = [
      'vite.config.ts',
      'site/vite.config.ts',
      'drizzle.config.ts',
      '.dependency-cruiser.cjs',
      '.agents/frontend-audit/server.mjs',
    ] as const;

    const writeValidFixture = (root: string, includeSite: boolean) => {
      const files: Record<string, string> = {
        '.oxlintrc.json': oxlintConfig,
        'src/sample.ts': 'export const sample = 1;\n',
        'scripts/sample.mjs': 'export const scriptSample = 1;\n',
        'test/sample.ts': 'export const testSample = 1;\n',
        'playwright.config.ts': 'export default {};\n',
        'vite.config.ts': 'export default {};\n',
        'drizzle.config.ts': 'export default {};\n',
        '.dependency-cruiser.cjs': 'module.exports = {};\n',
        '.agents/frontend-audit/server.mjs': 'export const auditServer = 1;\n',
      };
      if (includeSite) {
        files['site/src/sample.ts'] = 'export const siteSample = 1;\n';
        files['site/vite.config.ts'] = 'export default {};\n';
      }
      writeTree(root, files);
    };

    const absentSiteRoot = allocTempDir('tsubasa-oxlint-nosite-');
    writeValidFixture(absentSiteRoot, false);
    const absentSiteRes = await runNodeScript(oxlintBin, lintArgs, { cwd: absentSiteRoot });
    assert.equal(
      absentSiteRes.exitCode,
      0,
      `oxlint should pass when site/ is absent.\nstdout:\n${absentSiteRes.stdout}\nstderr:\n${absentSiteRes.stderr}`
    );

    const absentSiteBrokenRoot = allocTempDir('tsubasa-oxlint-nosite-broken-');
    writeValidFixture(absentSiteBrokenRoot, false);
    fs.writeFileSync(path.join(absentSiteBrokenRoot, 'vite.config.ts'), 'export const broken = ;\n', 'utf8');
    const absentSiteBrokenRes = await runNodeScript(oxlintBin, lintArgs, { cwd: absentSiteBrokenRoot });
    assert.notEqual(absentSiteBrokenRes.exitCode, 0);
    assert.ok(
      `${absentSiteBrokenRes.stdout}\n${absentSiteBrokenRes.stderr}`.replaceAll('\\', '/').includes('vite.config.ts'),
      'oxlint must still scan root targets when site/ is absent'
    );

    for (const target of addedTargets) {
      const targetRoot = allocTempDir('tsubasa-oxlint-target-');
      writeValidFixture(targetRoot, true);
      fs.writeFileSync(path.join(targetRoot, ...target.split('/')), 'export const broken = ;\n', 'utf8');
      const res = await runNodeScript(oxlintBin, lintArgs, { cwd: targetRoot });
      assert.notEqual(res.exitCode, 0, `Expected oxlint to fail on parse error in ${target}`);
      const combined = `${res.stdout}\n${res.stderr}`.replaceAll('\\', '/');
      assert.ok(
        combined.includes(target),
        `Expected oxlint diagnostics to mention ${target}.\nOutput:\n${combined}`
      );
    }
  });
});
