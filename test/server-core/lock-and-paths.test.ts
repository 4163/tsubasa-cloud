import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  acquireWriterLock,
  readWriterLock,
  WriterLockError,
  type WriterLockClock,
  type WriterLockMetadata,
} from '../../src/server/lock.js';
import {
  canonicalizePathForFingerprint,
  computeDbFingerprint,
  getPackageRootDir,
  resolveDbPath,
  resolveTsubasaHome,
  resolveTsubasaPaths,
  resolveWriterLockPath,
  setTsubasaHomeOverride,
} from '../../src/server/paths.js';
import { createTempHomeDir, removeTempDir, withTempEnv } from '../helpers/serverTestEnv.js';

function createFakeClock(initialMs: number): {
  clock: WriterLockClock;
  getNow: () => number;
  getSleepTotalMs: () => number;
} {
  let nowMs = initialMs;
  let totalSleptMs = 0;
  return {
    clock: {
      now: () => nowMs,
      sleep: (ms: number) => {
        nowMs += ms;
        totalSleptMs += ms;
      },
    },
    getNow: () => nowMs,
    getSleepTotalMs: () => totalSleptMs,
  };
}

function writeRawLock(filePath: string, content: string, mtimeMs?: number): number {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(filePath, sec, sec);
  }
  return fs.statSync(filePath).mtimeMs;
}

describe('Writer lock concurrency, probe/clock seams, and paths.ts (S1-3)', () => {
  const tempDirs: string[] = [];
  const activeChildren = new Set<ChildProcess>();

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  after(async () => {
    for (const child of activeChildren) {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
    activeChildren.clear();
    setTsubasaHomeOverride(undefined);
    for (const dir of tempDirs) {
      await removeTempDir(dir);
    }
  });

  describe('real multi-process writer lock contention', () => {
    it('allows exactly one Node child process to hold the lock and hands off cleanly after release', async () => {
      const homeDir = allocTempDir('tsubasa-lock-race-');
      const repoRoot = getPackageRootDir();
      const lockModuleUrl = pathToFileURL(path.join(repoRoot, 'src', 'server', 'lock.ts')).href;
      const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

      const workerScript = `
        import { acquireWriterLock, WriterLockError } from ${JSON.stringify(lockModuleUrl)};
        const homeDir = process.env.TSUBASA_HOME;
        try {
          const handle = acquireWriterLock({ homeDir, command: 'race-worker' });
          process.stdout.write(JSON.stringify({ status: 'acquired', pid: process.pid, startedAt: handle.metadata.startedAt }) + '\\n');
          process.stdin.resume();
          process.stdin.once('data', () => {
            handle.release();
            process.stdout.write(JSON.stringify({ status: 'released', pid: process.pid }) + '\\n');
            process.exit(0);
          });
        } catch (err) {
          if (err instanceof WriterLockError) {
            process.stdout.write(JSON.stringify({ status: 'blocked', code: err.code, holder: err.holder }) + '\\n');
            process.exit(0);
          }
          process.stderr.write(String(err) + '\\n');
          process.exit(2);
        }
      `;

      const spawnWorker = (): {
        child: ChildProcess;
        firstLine: Promise<Record<string, unknown>>;
        exitPromise: Promise<number | null>;
      } => {
        const child = spawn(process.execPath, [tsxCliPath, '-e', workerScript], {
          cwd: repoRoot,
          env: { ...process.env, TSUBASA_HOME: homeDir },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        activeChildren.add(child);

        const rl = readline.createInterface({ input: child.stdout! });
        const firstLine = new Promise<Record<string, unknown>>((resolve, reject) => {
          let stderr = '';
          child.stderr!.on('data', (chunk) => {
            stderr += String(chunk);
          });
          rl.once('line', (line) => {
            try {
              resolve(JSON.parse(line) as Record<string, unknown>);
            } catch (err) {
              reject(new Error(`Invalid worker JSON (${line}): ${String(err)} stderr=${stderr}`));
            }
          });
          child.once('exit', (code) => {
            if (code !== 0) {
              reject(new Error(`Worker exited with code ${code}: ${stderr}`));
            }
          });
        });

        const exitPromise = new Promise<number | null>((resolve) => {
          child.once('exit', (code) => {
            activeChildren.delete(child);
            rl.close();
            resolve(code);
          });
        });

        return { child, firstLine, exitPromise };
      };

      const w1 = spawnWorker();
      const w2 = spawnWorker();

      try {
        const [r1, r2] = await Promise.all([w1.firstLine, w2.firstLine]);
        const results = [
          { worker: w1, result: r1 },
          { worker: w2, result: r2 },
        ];

        const winner = results.find((entry) => entry.result.status === 'acquired');
        const loser = results.find((entry) => entry.result.status === 'blocked');

        assert.ok(winner, `Expected one winner, got: ${JSON.stringify([r1, r2])}`);
        assert.ok(loser, `Expected one blocked contender, got: ${JSON.stringify([r1, r2])}`);
        assert.equal(loser.result.code, 'WRITER_LOCK_HELD');

        const holder = loser.result.holder as WriterLockMetadata | null;
        assert.ok(holder !== null);
        assert.equal(holder.pid, winner.result.pid);
        assert.equal(holder.startedAt, winner.result.startedAt);

        await loser.worker.exitPromise;

        // Release winner and verify subsequent acquisition succeeds
        winner.worker.child.stdin!.write('release\n');
        assert.equal(await winner.worker.exitPromise, 0);

        const nextHandle = acquireWriterLock({ homeDir, command: 'post-race-parent' });
        try {
          assert.equal(nextHandle.metadata.pid, process.pid);
        } finally {
          nextHandle.release();
        }
        assert.equal(fs.existsSync(resolveWriterLockPath(homeDir)), false);
      } finally {
        for (const w of [w1, w2]) {
          if (w.child.exitCode === null) {
            w.child.kill('SIGKILL');
          }
        }
      }
    });
  });

  describe('deterministic probe and clock seams', () => {
    it('reaps stale dead-PID locks and leaves no .recover file', () => {
      const homeDir = allocTempDir('tsubasa-lock-stale-');
      const lockPath = resolveWriterLockPath(homeDir);
      const t0 = 1_700_000_000_000;

      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 999_001,
          startedAt: new Date(t0).toISOString(),
          command: 'node server.js',
          cwd: homeDir,
          execName: 'node.exe',
        })
      );

      const { clock } = createFakeClock(t0 + 1_000);
      const handle = acquireWriterLock({
        lockPath,
        clock,
        probe: {
          isProcessAlive: () => false,
        },
      });
      try {
        assert.equal(handle.metadata.pid, process.pid);
        assert.equal(fs.existsSync(`${lockPath}.recover`), false);
      } finally {
        handle.release();
      }
    });

    it('detects PID reuse via mismatched execName and via process start time newer than startedAt', () => {
      const homeDir = allocTempDir('tsubasa-lock-pid-reuse-');
      const lockPath = resolveWriterLockPath(homeDir);
      const t0 = 1_700_000_000_000;

      // Case 1: PID alive, different executable name -> stale and reaped
      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 42_424,
          startedAt: new Date(t0).toISOString(),
          command: 'node server.js',
          cwd: homeDir,
          execName: 'node',
        })
      );

      const { clock } = createFakeClock(t0 + 60_000);
      const h1 = acquireWriterLock({
        lockPath,
        clock,
        probe: {
          isProcessAlive: () => true,
          getProcessExecName: () => 'unrelated-daemon',
          getProcessStartTimeMs: () => t0 - 1_000,
        },
      });
      h1.release();

      // Case 2: PID alive, same executable name, process started > 5s after lock startedAt -> stale and reaped
      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 42_425,
          startedAt: new Date(t0).toISOString(),
          command: 'node server.js',
          cwd: homeDir,
          execName: 'node',
        })
      );

      const h2 = acquireWriterLock({
        lockPath,
        clock,
        probe: {
          isProcessAlive: () => true,
          getProcessExecName: () => 'node',
          getProcessStartTimeMs: () => t0 + 10_000,
        },
      });
      h2.release();

      // Case 3: PID alive, same executable name, process started before lock -> live (fail closed)
      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 42_426,
          startedAt: new Date(t0).toISOString(),
          command: 'node server.js',
          cwd: homeDir,
          execName: 'node',
        })
      );

      assert.throws(
        () =>
          acquireWriterLock({
            lockPath,
            clock,
            probe: {
              isProcessAlive: () => true,
              getProcessExecName: () => 'node',
              getProcessStartTimeMs: () => t0 - 2_000,
            },
          }),
        (err: unknown) =>
          err instanceof WriterLockError && err.holder?.pid === 42_426
      );
    });

    it('waits past 1s fresh_partial grace window with default budget, and fails closed when budget is shorter', () => {
      const homeDir = allocTempDir('tsubasa-lock-partial-');
      const lockPath = resolveWriterLockPath(homeDir);
      const baseTimeMs = 1_700_000_100_000;
      const fileMtimeMs = writeRawLock(lockPath, '{"pid":', baseTimeMs);

      // Short budget (500ms < 1000ms grace) throws without deleting the partial lockfile
      const shortClock = createFakeClock(fileMtimeMs);
      assert.throws(
        () =>
          acquireWriterLock({
            lockPath,
            clock: shortClock.clock,
            acquireTimeoutMs: 500,
            retryDelayMs: 25,
            probe: { isProcessAlive: () => false },
          }),
        (err: unknown) => err instanceof WriterLockError && err.holder === null
      );
      assert.equal(fs.existsSync(lockPath), true);
      assert.ok(shortClock.getSleepTotalMs() >= 500);

      // Default budget (> 1000ms grace) outlasts partial grace and reaps the crashed partial lock
      const defaultClock = createFakeClock(fileMtimeMs);
      const handle = acquireWriterLock({
        lockPath,
        clock: defaultClock.clock,
        probe: { isProcessAlive: () => false },
      });
      try {
        assert.equal(handle.metadata.pid, process.pid);
        assert.ok(defaultClock.getSleepTotalMs() >= 1_000);
        assert.equal(fs.existsSync(`${lockPath}.recover`), false);
      } finally {
        handle.release();
      }
    });

    it('waits past 5s stale .recover contention and cleans up .recover files cleanly', () => {
      const homeDir = allocTempDir('tsubasa-lock-recover-');
      const lockPath = resolveWriterLockPath(homeDir);
      const recoverPath = `${lockPath}.recover`;
      const baseTimeMs = 1_700_000_200_000;

      // Stale primary lock + corrupt .recover file whose mtime is right now
      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 77_001,
          startedAt: new Date(baseTimeMs - 60_000).toISOString(),
          command: 'node dead.js',
          cwd: homeDir,
          execName: 'node',
        }),
        baseTimeMs - 60_000
      );
      const recoverMtimeMs = writeRawLock(recoverPath, 'corrupt-recover-payload', baseTimeMs);

      const { clock, getSleepTotalMs } = createFakeClock(recoverMtimeMs);
      const handle = acquireWriterLock({
        lockPath,
        clock,
        probe: { isProcessAlive: () => false },
      });
      try {
        assert.equal(handle.metadata.pid, process.pid);
        assert.ok(getSleepTotalMs() >= 5_000);
        assert.equal(fs.existsSync(recoverPath), false);
      } finally {
        handle.release();
      }

      // Dead-PID .recover file is cleaned immediately without waiting 5s
      writeRawLock(
        lockPath,
        JSON.stringify({
          pid: 77_002,
          startedAt: new Date(baseTimeMs - 60_000).toISOString(),
          command: 'node dead.js',
          cwd: homeDir,
          execName: 'node',
        }),
        baseTimeMs - 60_000
      );
      const deadRecoverMtime = writeRawLock(
        recoverPath,
        JSON.stringify({
          pid: 77_003,
          startedAt: new Date(baseTimeMs).toISOString(),
          command: 'node dead-recover.js',
          cwd: homeDir,
          execName: 'node',
        }),
        baseTimeMs
      );
      const fastClock = createFakeClock(deadRecoverMtime);
      const hFast = acquireWriterLock({
        lockPath,
        clock: fastClock.clock,
        probe: { isProcessAlive: () => false },
      });
      try {
        assert.equal(hFast.metadata.pid, process.pid);
        assert.equal(fastClock.getSleepTotalMs(), 0);
        assert.equal(fs.existsSync(recoverPath), false);
      } finally {
        hFast.release();
      }
    });

    it('refuses to unlink in release() when lockfile reads as null or belongs to a foreign PID', () => {
      const homeDir = allocTempDir('tsubasa-lock-release-');
      const lockPath = resolveWriterLockPath(homeDir);

      // Case 1: lockfile becomes unreadable/partial (readWriterLock returns null)
      const h1 = acquireWriterLock({ lockPath });
      writeRawLock(lockPath, '{');
      h1.release();
      assert.equal(fs.existsSync(lockPath), true, 'release() must not unlink when readWriterLock returns null');
      fs.unlinkSync(lockPath);

      // Case 2: lockfile now owned by foreign PID
      const h2 = acquireWriterLock({ lockPath });
      const foreignPayload = JSON.stringify({
        pid: process.pid + 12345,
        startedAt: new Date(Date.now() + 1000).toISOString(),
        command: 'foreign-writer',
        cwd: homeDir,
        execName: 'node',
      });
      writeRawLock(lockPath, foreignPayload);
      h2.release();
      assert.equal(fs.existsSync(lockPath), true, 'release() must not unlink foreign PID lock');
      assert.equal(readWriterLock(lockPath)?.pid, process.pid + 12345);
      fs.unlinkSync(lockPath);
    });

    it('atomically handles repeated updateMetadata() calls within the exact same millisecond', () => {
      const homeDir = allocTempDir('tsubasa-lock-update-');
      const lockPath = resolveWriterLockPath(homeDir);
      const frozenMs = 1_700_000_300_000;
      const { clock } = createFakeClock(frozenMs);

      const handle = acquireWriterLock({ lockPath, clock });
      try {
        handle.updateMetadata({ port: 4101, hostname: '127.0.0.1' });
        handle.updateMetadata({ port: 4102, hostname: '127.0.0.1' });
        handle.updateMetadata({ port: 4103, hostname: 'localhost' });

        const onDisk = readWriterLock(lockPath);
        assert.ok(onDisk !== null);
        assert.equal(onDisk.port, 4103);
        assert.equal(onDisk.hostname, 'localhost');
        assert.equal(handle.metadata.port, 4103);
        assert.equal(handle.metadata.hostname, 'localhost');

        const leftoverTemps = fs
          .readdirSync(path.dirname(lockPath))
          .filter((name) => name.endsWith('.tmp'));
        assert.deepEqual(leftoverTemps, []);
      } finally {
        handle.release();
      }
    });
  });

  describe('paths.ts precedence, symlinks, and fingerprint canonicalization', () => {
    it('enforces precedence across homeOverride, setTsubasaHomeOverride, TSUBASA_DB_PATH, TSUBASA_HOME, and package root', () => {
      const argHome = allocTempDir('tsubasa-path-arg-');
      const overrideHome = allocTempDir('tsubasa-path-override-');
      const envHome = allocTempDir('tsubasa-path-env-');
      const customDbDir = allocTempDir('tsubasa-path-db-');
      const customDbFile = path.join(customDbDir, 'custom.sqlite');

      try {
        withTempEnv({ TSUBASA_HOME: envHome, TSUBASA_DB_PATH: customDbFile }, () => {
          setTsubasaHomeOverride(overrideHome);

          // 1. Explicit homeOverride arg beats setTsubasaHomeOverride, TSUBASA_HOME, and TSUBASA_DB_PATH
          assert.equal(resolveTsubasaHome(argHome), path.resolve(argHome));
          assert.equal(resolveDbPath(argHome), path.join(path.resolve(argHome), 'data', 'tsubasa.db'));

          // 2. setTsubasaHomeOverride beats TSUBASA_HOME and TSUBASA_DB_PATH
          assert.equal(resolveTsubasaHome(), path.resolve(overrideHome));
          assert.equal(resolveDbPath(), path.join(path.resolve(overrideHome), 'data', 'tsubasa.db'));

          // 3. Clearing explicit override lets TSUBASA_DB_PATH win for DB while TSUBASA_HOME wins for home
          setTsubasaHomeOverride(undefined);
          assert.equal(resolveTsubasaHome(), path.resolve(envHome));
          assert.equal(resolveDbPath(), path.resolve(customDbFile));

          const pathsBundle = resolveTsubasaPaths();
          assert.equal(pathsBundle.homeDir, path.resolve(envHome));
          assert.equal(pathsBundle.dbPath, path.resolve(customDbFile));
          assert.equal(pathsBundle.oauthsDir, path.join(path.resolve(envHome), '.oauths'));
          assert.equal(
            pathsBundle.writerLockPath,
            path.join(path.resolve(envHome), 'data', 'tsubasa.writer.lock')
          );
        });

        // 4. TSUBASA_DB_PATH=':memory:' stays literal
        withTempEnv({ TSUBASA_HOME: envHome, TSUBASA_DB_PATH: ':memory:' }, () => {
          setTsubasaHomeOverride(undefined);
          assert.equal(resolveDbPath(), ':memory:');
          assert.equal(canonicalizePathForFingerprint(':memory:'), ':memory:');
        });

        // 5. No override and no env falls back to package root
        withTempEnv({ TSUBASA_HOME: undefined, TSUBASA_DB_PATH: undefined }, () => {
          setTsubasaHomeOverride(undefined);
          assert.equal(resolveTsubasaHome(), getPackageRootDir());
          assert.equal(resolveDbPath(), path.join(getPackageRootDir(), 'data', 'tsubasa.db'));
        });
      } finally {
        setTsubasaHomeOverride(undefined);
      }
    });

    it('resolves ancestor symlinks/junctions and applies platform case rules in computeDbFingerprint', () => {
      const rootDir = allocTempDir('tsubasa-path-symlink-');
      const realTargetDir = path.join(rootDir, 'RealTarget');
      const linkDir = path.join(rootDir, 'LinkAlias');
      fs.mkdirSync(realTargetDir, { recursive: true });

      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(realTargetDir, linkDir, linkType);

      // Non-existent nested child exercises resolveRealPathOrAncestor walking up to existing ancestor
      const viaReal = path.join(realTargetDir, 'nonexistent', 'nested', 'tsubasa.db');
      const viaLink = path.join(linkDir, 'nonexistent', 'nested', 'tsubasa.db');

      assert.equal(
        computeDbFingerprint(viaReal),
        computeDbFingerprint(viaLink),
        'Symlink/junction ancestor should produce identical DB fingerprint'
      );

      if (process.platform === 'win32') {
        const upperPath = path.join(realTargetDir.toUpperCase(), 'NONEXISTENT', 'NESTED', 'TSUBASA.DB');
        const lowerPath = path.join(realTargetDir.toLowerCase(), 'nonexistent', 'nested', 'tsubasa.db');
        assert.equal(
          computeDbFingerprint(upperPath),
          computeDbFingerprint(lowerPath),
          'Windows DB fingerprints must be case-insensitive'
        );
      }
    });
  });
});
