import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { CliErrorEnvelope } from '../../src/cli/lib/errors.js';
import { canonicalizePathForFingerprint, getPackageRootDir } from '../../src/server/paths.js';

export const REPO_ROOT_DIR = getPackageRootDir();
export const COMPILED_CLI_PATH = path.join(REPO_ROOT_DIR, 'dist', 'cli', 'index.js');
export const SOURCE_CLI_PATH = path.join(REPO_ROOT_DIR, 'src', 'cli', 'index.ts');
const TSX_IMPORT_URL = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

export type CliRunnerMode = 'compiled' | 'tsx';

export interface CliRunOptions {
  homeDir: string;
  mode?: CliRunnerMode;
  cwd?: string;
  env?: Record<string, string | undefined>;
  apiUrl?: string;
  driveEndpoint?: string;
  driveRetryScale?: string | number;
  stdin?: 'ignore' | string | Buffer | Uint8Array | Readable;
  timeoutMs?: number;
}

export type CliSpawnOptions = Omit<CliRunOptions, 'stdin' | 'timeoutMs'> & {
  stdin?: 'pipe' | 'ignore';
};

export interface CliRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutBuffer: Buffer;
  stderrBuffer: Buffer;
  durationMs: number;
}

export interface SpawnedCliProcess {
  readonly child: ChildProcess;
  readonly stdin: Writable | null;
  getStdout(): string;
  getStderr(): string;
  getStdoutBuffer(): Buffer;
  getStderrBuffer(): Buffer;
  waitForOutput(
    stream: 'stdout' | 'stderr',
    match: string | RegExp,
    timeoutMs?: number
  ): Promise<string>;
  kill(signal?: NodeJS.Signals): boolean;
  waitForExit(timeoutMs?: number): Promise<CliRunResult>;
  terminate(): Promise<void>;
}

export interface JsonCliContractResult<T = Record<string, unknown>> {
  stdoutJson: T | null;
  stderrRecords: unknown[];
  errorEnvelope: CliErrorEnvelope | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const IGNORED_STDIN_ERROR_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'EOF']);

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const canonicalTarget = canonicalizePathForFingerprint(targetPath);
  const canonicalDir = canonicalizePathForFingerprint(dirPath).replace(/[\\/]+$/, '');
  return canonicalTarget === canonicalDir || canonicalTarget.startsWith(`${canonicalDir}${path.sep}`);
}

function assertIsolatedHomeDir(homeDir: string): string {
  const resolved = path.resolve(homeDir);
  if (isPathInsideDir(resolved, REPO_ROOT_DIR)) {
    throw new Error(
      `Refusing to run CLI test against homeDir inside repository root (${resolved}). Use an isolated temp directory outside ${REPO_ROOT_DIR}.`
    );
  }
  return resolved;
}

function isReadableStream(value: unknown): value is Readable {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { pipe?: unknown }).pipe === 'function'
  );
}

export function buildIsolatedCliEnv(
  options: Pick<CliRunOptions, 'homeDir' | 'env' | 'apiUrl' | 'driveEndpoint' | 'driveRetryScale'>
): NodeJS.ProcessEnv {
  const homeDir = assertIsolatedHomeDir(options.homeDir);
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (/^TSUBASA_/i.test(key) || /^PORT$/i.test(key)) {
      continue;
    }
    env[key] = value;
  }

  env.TSUBASA_HOME = homeDir;

  if (options.apiUrl !== undefined) {
    env.TSUBASA_API_URL = options.apiUrl;
  }
  if (options.driveEndpoint !== undefined) {
    env.TSUBASA_DRIVE_ENDPOINT = options.driveEndpoint;
  }
  if (options.driveRetryScale !== undefined) {
    env.TSUBASA_DRIVE_RETRY_SCALE = String(options.driveRetryScale);
  }

  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  return env;
}

function resolveSpawnInvocation(
  args: readonly string[],
  mode: CliRunnerMode
): { command: string; argv: string[] } {
  if (mode === 'tsx') {
    if (!fs.existsSync(SOURCE_CLI_PATH)) {
      throw new Error(`CLI source entrypoint not found at ${SOURCE_CLI_PATH}.`);
    }
    return {
      command: process.execPath,
      argv: ['--import', TSX_IMPORT_URL, SOURCE_CLI_PATH, ...args],
    };
  }

  if (!fs.existsSync(COMPILED_CLI_PATH)) {
    throw new Error(
      `Compiled CLI entrypoint not found at ${COMPILED_CLI_PATH}. Run 'npm run build:cli' before running CLI tests.`
    );
  }
  return {
    command: process.execPath,
    argv: [COMPILED_CLI_PATH, ...args],
  };
}

export function spawnCli(args: readonly string[], options: CliSpawnOptions): SpawnedCliProcess {
  const homeDir = assertIsolatedHomeDir(options.homeDir);
  const mode = options.mode ?? 'compiled';
  const { command, argv } = resolveSpawnInvocation(args, mode);
  const env = buildIsolatedCliEnv(options);
  const stdinMode = options.stdin ?? 'ignore';
  const cwd = options.cwd ?? homeDir;

  const child = spawn(command, argv, {
    cwd,
    env,
    shell: false,
    stdio: [stdinMode, 'pipe', 'pipe'],
  });

  return trackCliProcess(child);
}

export async function withCliTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function trackCliProcess(child: ChildProcess): SpawnedCliProcess {
  const startedAt = Date.now();
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const outputListeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const listener of Array.from(outputListeners)) {
      listener();
    }
  };

  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    notifyListeners();
  });

  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    notifyListeners();
  });

  child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code && IGNORED_STDIN_ERROR_CODES.has(err.code)) {
      return;
    }
  });

  const getStdoutBuffer = (): Buffer => Buffer.concat(stdoutChunks);
  const getStderrBuffer = (): Buffer => Buffer.concat(stderrChunks);
  const getStdout = (): string => getStdoutBuffer().toString('utf8');
  const getStderr = (): string => getStderrBuffer().toString('utf8');

  let settledResult: CliRunResult | null = null;
  let spawnError: Error | null = null;

  const exitPromise = new Promise<CliRunResult>((resolve, reject) => {
    child.once('error', (err) => {
      spawnError = err;
      notifyListeners();
      reject(err);
    });

    child.once('close', (code, signal) => {
      settledResult = {
        exitCode: code,
        signal,
        stdout: getStdout(),
        stderr: getStderr(),
        stdoutBuffer: getStdoutBuffer(),
        stderrBuffer: getStderrBuffer(),
        durationMs: Date.now() - startedAt,
      };
      notifyListeners();
      resolve(settledResult);
    });
  });
  exitPromise.catch(() => {});

  const waitForOutput = (
    stream: 'stdout' | 'stderr',
    match: string | RegExp,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<string> => {
    const readStream = () => (stream === 'stdout' ? getStdout() : getStderr());
    const matches = (text: string): boolean =>
      typeof match === 'string' ? text.includes(match) : match.test(text);

    const initial = readStream();
    if (matches(initial)) {
      return Promise.resolve(initial);
    }
    if (spawnError) {
      return Promise.reject(spawnError);
    }
    if (settledResult) {
      return Promise.reject(
        new Error(
          `CLI process exited (code=${settledResult.exitCode}, signal=${settledResult.signal}) before ${stream} matched ${String(match)}.\nstdout:\n${settledResult.stdout}\nstderr:\n${settledResult.stderr}`
        )
      );
    }

    return new Promise<string>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        outputListeners.delete(check);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const check = () => {
        const text = readStream();
        if (matches(text)) {
          cleanup();
          resolve(text);
          return;
        }
        if (spawnError) {
          cleanup();
          reject(spawnError);
          return;
        }
        if (settledResult) {
          cleanup();
          reject(
            new Error(
              `CLI process exited (code=${settledResult.exitCode}, signal=${settledResult.signal}) before ${stream} matched ${String(match)}.\nstdout:\n${settledResult.stdout}\nstderr:\n${settledResult.stderr}`
            )
          );
        }
      };

      outputListeners.add(check);
      timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${stream} to match ${String(match)}.\nstdout:\n${getStdout()}\nstderr:\n${getStderr()}`
          )
        );
      }, timeoutMs);
    });
  };

  const terminate = async (): Promise<void> => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await withCliTimeout(exitPromise, 3_000, `CLI process ${child.pid} did not close after termination`);
  };

  const waitForExit = async (timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CliRunResult> => {
    try {
      return await withCliTimeout(exitPromise, timeoutMs, `CLI process timed out after ${timeoutMs}ms`);
    } catch (err) {
      await terminate();
      throw new Error(
        `${String(err)} (args=${JSON.stringify(child.spawnargs)}).\nstdout:\n${getStdout()}\nstderr:\n${getStderr()}`,
        { cause: err }
      );
    }
  };

  return {
    child,
    stdin: child.stdin,
    getStdout,
    getStderr,
    getStdoutBuffer,
    getStderrBuffer,
    waitForOutput,
    kill: (signal?: NodeJS.Signals) => child.kill(signal),
    waitForExit,
    terminate,
  };
}

export async function runCli(
  args: readonly string[],
  options: CliRunOptions
): Promise<CliRunResult> {
  const hasStdinInput = options.stdin !== undefined && options.stdin !== 'ignore';
  const proc = spawnCli(args, {
    homeDir: options.homeDir,
    mode: options.mode,
    cwd: options.cwd,
    env: options.env,
    apiUrl: options.apiUrl,
    driveEndpoint: options.driveEndpoint,
    driveRetryScale: options.driveRetryScale,
    stdin: hasStdinInput ? 'pipe' : 'ignore',
  });

  if (hasStdinInput && proc.stdin) {
    const input = options.stdin;
    if (isReadableStream(input)) {
      input.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code && IGNORED_STDIN_ERROR_CODES.has(err.code)) {
          return;
        }
      });
      input.pipe(proc.stdin);
    } else if (typeof input === 'string' || Buffer.isBuffer(input) || input instanceof Uint8Array) {
      const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
      proc.stdin.end(buf);
    }
  }

  return proc.waitForExit(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
}

export function parseNdjsonLines<T = Record<string, unknown>>(text: string): T[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  return trimmed.split(/\r?\n/).map((line, index) => {
    try {
      return JSON.parse(line) as T;
    } catch (err) {
      throw new Error(
        `Invalid JSON on NDJSON line ${index + 1}: ${JSON.stringify(line)} (${err instanceof Error ? err.message : String(err)})`
      );
    }
  });
}

export function assertJsonCliContract<T = Record<string, unknown>>(
  result: Pick<CliRunResult, 'stdout' | 'stderr' | 'exitCode'>,
  options?: { expectExitCode?: number }
): JsonCliContractResult<T> {
  if (options?.expectExitCode !== undefined) {
    assert.equal(
      result.exitCode,
      options.expectExitCode,
      `Expected CLI exit code ${options.expectExitCode}, got ${result.exitCode}.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }

  const stderrRecords = parseNdjsonLines<unknown>(result.stderr);

  if (result.exitCode === 0) {
    assert.ok(
      result.stdout.trim().length > 0,
      `Expected non-empty JSON stdout on exit 0.\nstderr:\n${result.stderr}`
    );
    let doc: unknown;
    try {
      doc = JSON.parse(result.stdout);
    } catch (err) {
      throw new Error(
        `Expected stdout to be a single JSON document on exit 0, got parse error (${err instanceof Error ? err.message : String(err)}).\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
      );
    }
    if (doc === null || typeof doc !== 'object' || (doc as { ok?: unknown }).ok === false) {
      throw new Error(
        `Unexpected JSON stdout payload on exit 0: ${JSON.stringify(doc)}`
      );
    }
    return {
      stdoutJson: doc as T,
      stderrRecords,
      errorEnvelope: null,
    };
  }

  assert.ok(
    stderrRecords.length > 0,
    `Expected JSON error envelope on stderr for non-zero exit ${result.exitCode}.\nstdout:\n${result.stdout}`
  );
  const last = stderrRecords[stderrRecords.length - 1] as Partial<CliErrorEnvelope> | null;
  if (
    !last ||
    typeof last !== 'object' ||
    last.ok !== false ||
    !last.error ||
    typeof last.error !== 'object' ||
    typeof last.error.code !== 'string' ||
    !last.error.code.trim() ||
    last.error.exitCode !== result.exitCode
  ) {
    throw new Error(
      `Mismatched JSON error envelope on stderr for exit ${result.exitCode}: ${JSON.stringify(last)}\nstderr:\n${result.stderr}`
    );
  }

  return {
    stdoutJson: null,
    stderrRecords,
    errorEnvelope: last as CliErrorEnvelope,
  };
}
