import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWriterLockPath } from './paths.js';
import { isValidPort } from './ports.js';
import {
  DEFAULT_PROCESS_PROBE,
  isLockHolderAlive,
  isProcessAlive,
  type WriterLockProcessProbe,
} from './processProbe.js';

export { isProcessAlive, type WriterLockProcessProbe };

export interface WriterLockMetadata {
  pid: number;
  startedAt: string;
  command: string;
  cwd: string;
  execName?: string;
  port?: number;
  hostname?: string;
}

export interface WriterLockClock {
  now(): number;
  sleep(ms: number): void;
}

export interface AcquireWriterLockOptions {
  lockPath?: string;
  homeDir?: string;
  command?: string;
  cwd?: string;
  probe?: Partial<WriterLockProcessProbe>;
  clock?: Partial<WriterLockClock>;
  acquireTimeoutMs?: number;
  retryDelayMs?: number;
}

export interface WriterLockHandle {
  lockPath: string;
  metadata: WriterLockMetadata;
  updateMetadata(patch: Partial<Pick<WriterLockMetadata, 'port' | 'hostname'>>): void;
  release(): void;
}

export class WriterLockError extends Error {
  readonly code = 'WRITER_LOCK_HELD' as const;
  readonly lockPath: string;
  readonly holder: WriterLockMetadata | null;

  constructor(lockPath: string, holder: WriterLockMetadata | null, message?: string) {
    const fallbackMessage = holder
      ? `Writer lock is held by pid ${holder.pid} (started ${holder.startedAt})`
      : 'Writer lock is already held by another process';
    super(message ?? fallbackMessage);
    this.name = 'WriterLockError';
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

const PARTIAL_WRITE_GRACE_MS = 1_000;
const RECOVER_LOCK_STALE_MS = 5_000;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 6_500;
const DEFAULT_RETRY_DELAY_MS = 25;
const MAX_ACQUIRE_LOOP_ITERATIONS = 1_000;
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 5;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

let tempWriteSequence = 0;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Fallback busy wait if Atomics.wait is unavailable.
    }
  }
}

const DEFAULT_CLOCK: WriterLockClock = {
  now: () => Date.now(),
  sleep: sleepSync,
};

function parseLockMetadata(raw: string): WriterLockMetadata | null {
  try {
    const parsed = JSON.parse(raw) as Partial<WriterLockMetadata>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.startedAt !== 'string' ||
      typeof parsed.command !== 'string' ||
      typeof parsed.cwd !== 'string'
    ) {
      return null;
    }
    const trimmedHostname = typeof parsed.hostname === 'string' ? parsed.hostname.trim() : '';
    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
      command: parsed.command,
      cwd: parsed.cwd,
      ...(typeof parsed.execName === 'string' && parsed.execName.length > 0
        ? { execName: parsed.execName }
        : {}),
      ...(isValidPort(parsed.port) ? { port: parsed.port } : {}),
      ...(trimmedHostname.length > 0 ? { hostname: trimmedHostname } : {}),
    };
  } catch {
    return null;
  }
}

export function readWriterLock(lockPath = resolveWriterLockPath()): WriterLockMetadata | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return parseLockMetadata(raw);
  } catch {
    return null;
  }
}

function tryCreateExclusiveLockFile(filePath: string, payload: string): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return false;
    }
    throw err;
  }

  try {
    fs.writeFileSync(fd, payload, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      // Ignore filesystems that do not support fsync on regular files.
    }
    return true;
  } catch (err) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Best-effort cleanup if writing the lock payload failed.
    }
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

type InspectLockResult =
  | { state: 'missing' }
  | { state: 'live'; holder: WriterLockMetadata }
  | { state: 'fresh_partial' }
  | { state: 'stale'; holder: WriterLockMetadata | null };

function inspectExistingLock(
  lockPath: string,
  probe: WriterLockProcessProbe,
  clock: WriterLockClock,
  hasCustomProbe: boolean
): InspectLockResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { state: 'missing' };
    }
    throw err;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { state: 'missing' };
    }
    throw err;
  }

  const holder = parseLockMetadata(raw);
  if (!holder) {
    const ageMs = Math.max(0, clock.now() - stat.mtimeMs);
    if (ageMs < PARTIAL_WRITE_GRACE_MS) {
      return { state: 'fresh_partial' };
    }
    return { state: 'stale', holder: null };
  }

  if (isLockHolderAlive(holder, probe, hasCustomProbe)) {
    return { state: 'live', holder };
  }

  return { state: 'stale', holder };
}

function tryCleanupStaleRecoveryLock(
  recoverPath: string,
  probe: WriterLockProcessProbe,
  clock: WriterLockClock,
  hasCustomProbe: boolean
): boolean {
  try {
    const stat = fs.statSync(recoverPath);
    const raw = fs.readFileSync(recoverPath, 'utf8');
    const holder = parseLockMetadata(raw);
    const ageMs = Math.max(0, clock.now() - stat.mtimeMs);

    if ((holder && !isLockHolderAlive(holder, probe, hasCustomProbe)) || ageMs >= RECOVER_LOCK_STALE_MS) {
      fs.unlinkSync(recoverPath);
      return true;
    }
  } catch {
    // Already removed or unreadable; next acquire attempt will observe current state.
  }
  return false;
}

function writeLockPayloadSafely(lockPath: string, payload: string, clock: WriterLockClock): boolean {
  const uniqueSuffix = `${process.pid}.${clock.now()}.${++tempWriteSequence}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${lockPath}.${uniqueSuffix}.tmp`;
  let tmpCreated = false;
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    tmpCreated = true;
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      try {
        fs.fsyncSync(fd);
      } catch {
        // Ignore filesystems that do not support fsync on regular files.
      }
    } finally {
      fs.closeSync(fd);
    }

    for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        fs.renameSync(tmpPath, lockPath);
        tmpCreated = false;
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_MAX_ATTEMPTS - 1) {
          throw err;
        }
        clock.sleep(RENAME_RETRY_DELAY_MS);
      }
    }
    return false;
  } catch (renameErr) {
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
    console.warn(`Failed to atomically update writer lock ${lockPath}:`, renameErr);
    return false;
  }
}

function createLockHandle(
  lockPath: string,
  metadata: WriterLockMetadata,
  clock: WriterLockClock
): WriterLockHandle {
  let released = false;

  return {
    lockPath,
    metadata,
    updateMetadata(patch: Partial<Pick<WriterLockMetadata, 'port' | 'hostname'>>): void {
      if (released) {
        return;
      }

      const current = readWriterLock(lockPath);
      if (
        !current ||
        current.pid !== metadata.pid ||
        current.startedAt !== metadata.startedAt
      ) {
        return;
      }

      const nextMetadata: WriterLockMetadata = { ...metadata };
      if (isValidPort(patch.port)) {
        nextMetadata.port = patch.port;
      }
      if (typeof patch.hostname === 'string' && patch.hostname.trim().length > 0) {
        nextMetadata.hostname = patch.hostname.trim();
      }

      const payload = `${JSON.stringify(nextMetadata, null, 2)}\n`;
      if (writeLockPayloadSafely(lockPath, payload, clock)) {
        metadata.port = nextMetadata.port;
        metadata.hostname = nextMetadata.hostname;
      }
    },
    release(): void {
      if (released) {
        return;
      }
      released = true;

      try {
        const current = readWriterLock(lockPath);
        if (
          !current ||
          current.pid !== metadata.pid ||
          current.startedAt !== metadata.startedAt
        ) {
          return;
        }
        fs.unlinkSync(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn(`Failed to release writer lock ${lockPath}:`, err);
        }
      }
    },
  };
}

export function acquireWriterLock(options: AcquireWriterLockOptions = {}): WriterLockHandle {
  const lockPath = options.lockPath ?? resolveWriterLockPath(options.homeDir);
  const recoverPath = `${lockPath}.recover`;
  const hasCustomProbe = Boolean(
    options.probe?.isProcessAlive ||
      options.probe?.getProcessExecName ||
      options.probe?.getProcessStartTimeMs
  );
  const probe: WriterLockProcessProbe = {
    isProcessAlive: options.probe?.isProcessAlive ?? DEFAULT_PROCESS_PROBE.isProcessAlive,
    getProcessExecName:
      options.probe?.getProcessExecName ?? DEFAULT_PROCESS_PROBE.getProcessExecName,
    getProcessStartTimeMs:
      options.probe?.getProcessStartTimeMs ?? DEFAULT_PROCESS_PROBE.getProcessStartTimeMs,
  };
  const clock: WriterLockClock = {
    now: options.clock?.now ?? DEFAULT_CLOCK.now,
    sleep: options.clock?.sleep ?? DEFAULT_CLOCK.sleep,
  };
  const acquireTimeoutMs = Math.max(0, options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS);
  const retryDelayMs = Math.max(1, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const maxIterations = Math.max(
    MAX_ACQUIRE_LOOP_ITERATIONS,
    Math.ceil(acquireTimeoutMs / retryDelayMs) + 50
  );
  const deadlineMs = clock.now() + acquireTimeoutMs;

  const metadata: WriterLockMetadata = {
    pid: process.pid,
    startedAt: new Date(clock.now()).toISOString(),
    command: options.command ?? process.argv.join(' '),
    cwd: options.cwd ?? process.cwd(),
    execName: path.basename(process.execPath),
  };
  const payload = `${JSON.stringify(metadata, null, 2)}\n`;

  for (let attempt = 0; attempt < maxIterations; attempt += 1) {
    if (tryCreateExclusiveLockFile(lockPath, payload)) {
      return createLockHandle(lockPath, metadata, clock);
    }

    const inspection = inspectExistingLock(lockPath, probe, clock, hasCustomProbe);
    if (inspection.state === 'missing') {
      continue;
    }

    if (inspection.state === 'live') {
      throw new WriterLockError(lockPath, inspection.holder);
    }

    if (inspection.state === 'fresh_partial') {
      if (clock.now() >= deadlineMs) {
        break;
      }
      clock.sleep(retryDelayMs);
      continue;
    }

    // Serialize stale-lock reaping with a secondary atomic O_EXCL recovery lock so two
    // contenders cannot both unlink the file and clobber each other's fresh acquisition.
    if (!tryCreateExclusiveLockFile(recoverPath, payload)) {
      const cleaned = tryCleanupStaleRecoveryLock(recoverPath, probe, clock, hasCustomProbe);
      if (cleaned) {
        continue;
      }
      if (clock.now() >= deadlineMs) {
        break;
      }
      clock.sleep(retryDelayMs);
      continue;
    }

    try {
      const recheck = inspectExistingLock(lockPath, probe, clock, hasCustomProbe);
      if (recheck.state === 'live') {
        throw new WriterLockError(lockPath, recheck.holder);
      }
      if (recheck.state === 'fresh_partial') {
        if (clock.now() >= deadlineMs) {
          break;
        }
        clock.sleep(retryDelayMs);
        continue;
      }

      if (recheck.state === 'stale') {
        try {
          fs.unlinkSync(lockPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw err;
          }
        }
      }

      if (tryCreateExclusiveLockFile(lockPath, payload)) {
        return createLockHandle(lockPath, metadata, clock);
      }
      if (clock.now() >= deadlineMs) {
        break;
      }
      clock.sleep(retryDelayMs);
    } finally {
      try {
        fs.unlinkSync(recoverPath);
      } catch {
        // Best-effort cleanup of recovery lock.
      }
    }
  }

  const finalHolder = readWriterLock(lockPath);
  throw new WriterLockError(lockPath, finalHolder);
}
