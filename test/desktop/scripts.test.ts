import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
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
  parseSyncDemoArgs,
  runSyncDemoCheck,
  syncBuiltDemoDir,
  warnOnBackdropDrift,
} from '../../scripts/sync-demo.mjs';
import { acquireWriterLock } from '../../src/server/lock.js';
import { getPackageRootDir, resolveWriterLockPath } from '../../src/server/paths.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';

const REPO_ROOT = getPackageRootDir();
const START_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'start.mjs');
const SYNC_DEMO_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'sync-demo.mjs');

interface SubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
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
  const startedAt = Date.now();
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
      durationMs: 0,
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
        durationMs: Date.now() - startedAt,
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

describe('S5-3: scripts/start.mjs contract checks', () => {
  it('exits 1 with missing bundle diagnostics when dist artifacts are absent', async () => {
    const tempProject = allocTempDir('tsubasa-start-missing-');
    const copiedScript = path.join(tempProject, 'scripts', 'start.mjs');
    fs.mkdirSync(path.dirname(copiedScript), { recursive: true });
    fs.copyFileSync(START_SCRIPT_PATH, copiedScript);

    assert.deepEqual(findMissingBuildArtifacts(tempProject), [
      'dist/server/index.js',
      'dist/index.html',
    ]);

    const bothMissing = await runNodeScript(copiedScript, [], { cwd: tempProject });
    assert.equal(bothMissing.exitCode, 1);
    assert.match(bothMissing.stderr, /dist\/server\/index\.js/);
    assert.match(bothMissing.stderr, /dist\/index\.html/);

    writeTree(tempProject, { 'dist/server/index.js': 'process.exit(0);\n' });
    assert.deepEqual(findMissingBuildArtifacts(tempProject), ['dist/index.html']);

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
          TSUBASA_HOSTNAME: '127.0.0.1',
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
      const shutdownStartedAt = Date.now();
      if (process.platform === 'win32') {
        child.stdin?.write('EMIT_SIGINT\n');
      } else {
        child.kill('SIGINT');
      }

      const result = await exitPromise;
      const shutdownElapsedMs = Date.now() - shutdownStartedAt;

      assert.equal(
        result.exitCode,
        0,
        `Expected graceful exit code 0, got ${String(result.exitCode)} (signal=${String(result.signal)}). stderr=${result.stderr}`
      );
      assert.ok(
        shutdownElapsedMs < 5000,
        `Expected SIGINT shutdown in <5000ms, took ${shutdownElapsedMs}ms`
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

      const killStart = Date.now();
      handle.requestGracefulShutdown('SIGINT');
      await raceWithTimeout(exitDone, 4000, 'Force-kill timeout did not fire');
      const killElapsedMs = Date.now() - killStart;

      assert.notEqual(reportedExitCode, 0, 'Force-killed child must not report exit code 0');
      assert.ok(killElapsedMs < 3500, `Force-kill took too long (${killElapsedMs}ms)`);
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
          TSUBASA_HOSTNAME: '127.0.0.1',
        }),
        timeoutMs: 15_000,
      });
      assert.equal(blocked.exitCode, 1);
      assert.match(blocked.stderr, /writer lock is already held/i);
    } finally {
      holder.release();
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
      const exitCodes: number[] = [];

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
            exitCodes.push(code);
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
        assert.deepEqual(exitCodes, [130]);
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
});

describe('S5-3: scripts/sync-demo.mjs contract checks', () => {
  it('verifies every path in CHROME_SOURCE_FILES and BACKDROP_FILE exists on disk', () => {
    const trackedPaths = [BACKDROP_FILE, ...CHROME_SOURCE_FILES];
    assert.ok(trackedPaths.length >= 2);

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
    const beforeSource = snapshotTreeState(sourceDir);
    const beforeTarget = snapshotTreeState(targetDir);

    const digests = collectDirectoryDigests(sourceDir);
    assert.deepEqual(Array.from(digests.keys()), [
      'assets/app.js',
      'assets/nested/style.css',
      'index.html',
    ]);

    const matchResult = runSyncDemoCheck({ sourceDir, targetDir });
    assert.equal(matchResult.ok, true);
    assert.equal(matchResult.fileCount, 3);
    assert.deepEqual(matchResult.missingInTarget, []);
    assert.deepEqual(matchResult.extraInTarget, []);
    assert.deepEqual(matchResult.mismatchedFiles, []);
    assert.deepEqual(snapshotTreeState(sourceDir), beforeSource);
    assert.deepEqual(snapshotTreeState(targetDir), beforeTarget);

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

    assert.deepEqual(parseSyncDemoArgs([]), { check: false });
    assert.deepEqual(parseSyncDemoArgs(['--check']), { check: true });
    assert.throws(() => parseSyncDemoArgs(['--bogus']), /Unsupported argument/i);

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
});
