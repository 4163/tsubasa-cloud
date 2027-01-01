import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXPORT_SCHEMA_VERSION } from '../../shared/exportContract.js';
import { CliError, EXIT_CODES } from './errors.js';

export const EXTENSION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export type ExtensionRuntime = 'node' | 'python' | 'exec';

export interface ExtensionManifest {
  name: string;
  description: string;
  entry: string;
  runtime: ExtensionRuntime;
  minSchemaVersion?: number;
}

export interface ResolvedExtension {
  manifest: ExtensionManifest;
  dir: string;
  entryPath: string;
  manifestPath: string;
}

export interface InvalidExtensionEntry {
  dirName: string;
  dir: string;
  error: string;
}

export interface ExtensionDiscoveryResult {
  extensions: ResolvedExtension[];
  invalid: InvalidExtensionEntry[];
}

export interface PythonProbeResult {
  command: string;
  args: string[];
  version: string;
}

export interface PythonProbeAttempt {
  command: string;
  args: string[];
  status: number | null;
  errorCode: string | null;
  version: string | null;
}

export interface ExtensionChildEnvOptions {
  cliBin: string;
  schemaVersion?: number;
  transport: 'http' | 'local';
  homeDir: string;
  pool?: string;
  apiUrl?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface RunExtensionOptions {
  extension: ResolvedExtension;
  args: readonly string[];
  envOptions: ExtensionChildEnvOptions;
  cwd?: string;
}

const VALID_RUNTIMES = new Set<ExtensionRuntime>(['node', 'python', 'exec']);
const RESERVED_EXTENSION_NAMES = new Set<string>(['list']);
const PYTHON3_VERSION_PATTERN = /^Python 3\.\d+/;

function isContainedWithin(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  if (rel === '' || rel === '..') {
    return false;
  }
  if (
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

export function validateExtensionName(
  name: string,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof name !== 'string' || name.length === 0) {
    return { ok: false, error: 'Extension name must be a non-empty string.' };
  }
  if (!EXTENSION_NAME_PATTERN.test(name)) {
    return {
      ok: false,
      error: `Invalid extension name "${name}". Must match /^[a-z0-9][a-z0-9-]*$/.`,
    };
  }
  if (RESERVED_EXTENSION_NAMES.has(name)) {
    return {
      ok: false,
      error: `Extension name "${name}" is reserved.`,
    };
  }
  return { ok: true, name };
}

function tryReadRealPath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function tryLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function validateEntryFileOnDisk(
  entryPath: string,
  extensionDir: string,
): { ok: true } | { ok: false; error: string } {
  const lstat = tryLstat(entryPath);
  if (!lstat) {
    return {
      ok: false,
      error: `Entry file does not exist: ${entryPath}`,
    };
  }

  let stat: fs.Stats;
  try {
    stat = lstat.isSymbolicLink() ? fs.statSync(entryPath) : lstat;
  } catch {
    return {
      ok: false,
      error: `Entry symlink target does not exist: ${entryPath}`,
    };
  }

  const realRoot = tryReadRealPath(path.resolve(extensionDir));
  const realEntry = tryReadRealPath(entryPath);
  if (realRoot === null || realEntry === null) {
    return {
      ok: false,
      error: `Failed to resolve real path for entry: ${entryPath}`,
    };
  }
  if (!isContainedWithin(realRoot, realEntry)) {
    return {
      ok: false,
      error: `Entry resolves outside extension directory via symlink: ${entryPath}`,
    };
  }

  if (!stat.isFile()) {
    return {
      ok: false,
      error: `Entry must be a regular file: ${entryPath}`,
    };
  }

  return { ok: true };
}

export function resolveContainedEntryPath(
  extensionDir: string,
  entry: string,
): { ok: true; entryPath: string } | { ok: false; error: string } {
  if (typeof entry !== 'string' || entry.trim().length === 0) {
    return { ok: false, error: 'Manifest "entry" must be a non-empty relative path.' };
  }
  if (
    path.isAbsolute(entry) ||
    /^[a-zA-Z]:/.test(entry) ||
    entry.startsWith('/') ||
    entry.startsWith('\\')
  ) {
    return { ok: false, error: `Manifest "entry" must be a relative path: "${entry}".` };
  }

  const rootResolved = path.resolve(extensionDir);
  const candidate = path.resolve(rootResolved, entry);

  if (!isContainedWithin(rootResolved, candidate)) {
    return {
      ok: false,
      error: `Manifest "entry" escapes extension directory: "${entry}".`,
    };
  }

  const realRoot = tryReadRealPath(rootResolved);
  const candidateLstat = tryLstat(candidate);

  if (candidateLstat) {
    const realCandidate = tryReadRealPath(candidate);
    if (realCandidate === null) {
      if (candidateLstat.isSymbolicLink()) {
        try {
          const linkTarget = fs.readlinkSync(candidate);
          const resolvedTarget = path.resolve(path.dirname(candidate), linkTarget);
          const containedLexically = isContainedWithin(rootResolved, resolvedTarget);
          const containedReal = realRoot !== null && isContainedWithin(realRoot, resolvedTarget);
          if (!containedLexically && !containedReal) {
            return {
              ok: false,
              error: `Manifest "entry" is a dangling symlink resolving outside extension directory: "${entry}".`,
            };
          }
        } catch {
        }
        return {
          ok: false,
          error: `Manifest "entry" is a dangling symlink: "${entry}".`,
        };
      }
      return {
        ok: false,
        error: `Failed to resolve real path for manifest "entry": "${entry}".`,
      };
    }

    if (realRoot === null || !isContainedWithin(realRoot, realCandidate)) {
      return {
        ok: false,
        error: `Manifest "entry" resolves outside extension directory via symlink: "${entry}".`,
      };
    }
  } else if (realRoot !== null) {
    let probeDir = path.dirname(candidate);
    while (probeDir !== rootResolved && isContainedWithin(rootResolved, probeDir)) {
      const ancestorLstat = tryLstat(probeDir);
      if (ancestorLstat) {
        const realAncestor = tryReadRealPath(probeDir);
        if (realAncestor === null) {
          return {
            ok: false,
            error: `Manifest "entry" traverses a dangling symlink: "${entry}".`,
          };
        }
        if (!isContainedWithin(realRoot, realAncestor)) {
          return {
            ok: false,
            error: `Manifest "entry" resolves outside extension directory via symlink: "${entry}".`,
          };
        }
        break;
      }
      const parent = path.dirname(probeDir);
      if (parent === probeDir) {
        break;
      }
      probeDir = parent;
    }
  }

  return { ok: true, entryPath: candidate };
}

export function validateManifest(
  raw: unknown,
  expectedDirName: string,
  extensionDir: string,
  currentSchemaVersion: number = EXPORT_SCHEMA_VERSION,
): { ok: true; extension: ResolvedExtension } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'Manifest must be a JSON object.' };
  }

  const record = raw as Record<string, unknown>;

  if (typeof record.name !== 'string') {
    return { ok: false, error: 'Manifest "name" must be a string.' };
  }
  const nameCheck = validateExtensionName(record.name);
  if (!nameCheck.ok) {
    return nameCheck;
  }
  if (record.name !== expectedDirName) {
    return {
      ok: false,
      error: `Manifest name "${record.name}" does not match directory name "${expectedDirName}".`,
    };
  }

  if (typeof record.description !== 'string' || record.description.trim().length === 0) {
    return { ok: false, error: 'Manifest "description" must be a non-empty string.' };
  }

  if (typeof record.runtime !== 'string' || !VALID_RUNTIMES.has(record.runtime as ExtensionRuntime)) {
    return {
      ok: false,
      error: 'Manifest "runtime" must be one of "node", "python", or "exec".',
    };
  }

  if (typeof record.entry !== 'string') {
    return { ok: false, error: 'Manifest "entry" must be a string.' };
  }
  const entryCheck = resolveContainedEntryPath(extensionDir, record.entry);
  if (!entryCheck.ok) {
    return entryCheck;
  }

  let minSchemaVersion: number | undefined;
  if (record.minSchemaVersion !== undefined) {
    if (
      typeof record.minSchemaVersion !== 'number' ||
      !Number.isInteger(record.minSchemaVersion) ||
      record.minSchemaVersion < 1
    ) {
      return {
        ok: false,
        error: 'Manifest "minSchemaVersion" must be a positive integer.',
      };
    }
    if (record.minSchemaVersion > currentSchemaVersion) {
      return {
        ok: false,
        error: `Extension requires schema version ${record.minSchemaVersion}, but current CLI schema version is ${currentSchemaVersion}.`,
      };
    }
    minSchemaVersion = record.minSchemaVersion;
  }

  const resolvedDir = path.resolve(extensionDir);
  const manifest: ExtensionManifest = {
    name: record.name,
    description: record.description.trim(),
    entry: record.entry,
    runtime: record.runtime as ExtensionRuntime,
    ...(minSchemaVersion !== undefined ? { minSchemaVersion } : {}),
  };

  return {
    ok: true,
    extension: {
      manifest,
      dir: resolvedDir,
      entryPath: entryCheck.entryPath,
      manifestPath: path.join(resolvedDir, 'manifest.json'),
    },
  };
}

export function discoverExtensions(
  homeDir: string,
  currentSchemaVersion: number = EXPORT_SCHEMA_VERSION,
): ExtensionDiscoveryResult {
  const extensionsRoot = path.join(homeDir, 'extensions');
  if (!fs.existsSync(extensionsRoot)) {
    return { extensions: [], invalid: [] };
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(extensionsRoot);
  } catch {
    return { extensions: [], invalid: [] };
  }
  if (!rootStat.isDirectory()) {
    return { extensions: [], invalid: [] };
  }

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(extensionsRoot, { withFileTypes: true });
  } catch {
    return { extensions: [], invalid: [] };
  }

  const extensions: ResolvedExtension[] = [];
  const invalid: InvalidExtensionEntry[] = [];

  for (const entry of dirEntries) {
    const extDir = path.join(extensionsRoot, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(extDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      continue;
    }

    const manifestPath = path.join(extDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      invalid.push({
        dirName: entry.name,
        dir: path.resolve(extDir),
        error: 'Missing manifest.json.',
      });
      continue;
    }

    let rawJson: unknown;
    try {
      const content = fs.readFileSync(manifestPath, 'utf8');
      rawJson = JSON.parse(content);
    } catch (err) {
      invalid.push({
        dirName: entry.name,
        dir: path.resolve(extDir),
        error: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const validation = validateManifest(rawJson, entry.name, extDir, currentSchemaVersion);
    if (!validation.ok) {
      invalid.push({
        dirName: entry.name,
        dir: path.resolve(extDir),
        error: validation.error,
      });
      continue;
    }

    const entryFileCheck = validateEntryFileOnDisk(validation.extension.entryPath, extDir);
    if (!entryFileCheck.ok) {
      invalid.push({
        dirName: entry.name,
        dir: path.resolve(extDir),
        error: entryFileCheck.error,
      });
      continue;
    }

    extensions.push(validation.extension);
  }

  extensions.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  invalid.sort((a, b) => a.dirName.localeCompare(b.dirName));

  return { extensions, invalid };
}

export function loadExtension(
  homeDir: string,
  name: string,
  currentSchemaVersion: number = EXPORT_SCHEMA_VERSION,
): ResolvedExtension {
  const nameCheck = validateExtensionName(name);
  if (!nameCheck.ok) {
    throw new CliError('VALIDATION_ERROR', nameCheck.error, {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const extDir = path.join(homeDir, 'extensions', name);
  const manifestPath = path.join(extDir, 'manifest.json');

  if (!fs.existsSync(manifestPath)) {
    throw new CliError('NOT_FOUND', `Extension "${name}" is not installed.`, {
      exitCode: EXIT_CODES.NOT_FOUND,
      hint: `Expected manifest at ${manifestPath}`,
    });
  }

  let rawJson: unknown;
  try {
    const content = fs.readFileSync(manifestPath, 'utf8');
    rawJson = JSON.parse(content);
  } catch (err) {
    throw new CliError(
      'VALIDATION_ERROR',
      `Failed to parse manifest for extension "${name}": ${err instanceof Error ? err.message : String(err)}`,
      {
        exitCode: EXIT_CODES.USAGE,
        cause: err,
      },
    );
  }

  const validation = validateManifest(rawJson, name, extDir, currentSchemaVersion);
  if (!validation.ok) {
    throw new CliError(
      'VALIDATION_ERROR',
      `Invalid manifest for extension "${name}": ${validation.error}`,
      {
        exitCode: EXIT_CODES.USAGE,
      },
    );
  }

  const entryFileCheck = validateEntryFileOnDisk(validation.extension.entryPath, extDir);
  if (!entryFileCheck.ok) {
    throw new CliError(
      'VALIDATION_ERROR',
      `Invalid entry for extension "${name}": ${entryFileCheck.error}`,
      {
        exitCode: EXIT_CODES.USAGE,
      },
    );
  }

  return validation.extension;
}

function isPython3VersionOutput(output: string): boolean {
  return output
    .split(/\r?\n/)
    .some((line) => PYTHON3_VERSION_PATTERN.test(line.trim()));
}

function probePythonInterpreterDetailed(
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): { match: PythonProbeResult | null; attempts: PythonProbeAttempt[] } {
  const targetPlatform = platform ?? process.platform;
  const candidates: Array<[string, string[]]> = [];

  const customPython = env?.TSUBASA_PYTHON?.trim();
  if (customPython) {
    candidates.push([customPython, []]);
  }

  if (targetPlatform === 'win32') {
    candidates.push(['py', ['-3']], ['python3', []], ['python', []]);
  } else {
    candidates.push(['python3', []], ['python', []]);
  }

  const attempts: PythonProbeAttempt[] = [];

  for (const [cmd, prefixArgs] of candidates) {
    const probeArgs = [...prefixArgs, '--version'];
    const result = spawnSync(cmd, probeArgs, {
      shell: false,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ?? process.env,
    });

    const version = [result.stdout, result.stderr]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n')
      .trim();
    const errorCode =
      result.error && typeof (result.error as NodeJS.ErrnoException).code === 'string'
        ? (result.error as NodeJS.ErrnoException).code ?? null
        : null;

    attempts.push({
      command: cmd,
      args: probeArgs,
      status: result.status,
      errorCode,
      version: version.length > 0 ? version : null,
    });

    if (result.status === 0 && !result.error && isPython3VersionOutput(version)) {
      return {
        match: {
          command: cmd,
          args: prefixArgs,
          version,
        },
        attempts,
      };
    }
  }

  return { match: null, attempts };
}

export function probePythonInterpreter(
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): PythonProbeResult | null {
  return probePythonInterpreterDetailed(env, platform).match;
}

export function buildExtensionChildEnv(
  options: ExtensionChildEnvOptions,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };

  const command = [process.execPath];
  if (options.cliBin.endsWith('.ts')) {
    const loader = createRequire(import.meta.url).resolve('tsx');
    command.push('--import', pathToFileURL(loader).href);
  }
  command.push(options.cliBin);
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  env.TSUBASA_CLI_BIN = options.cliBin;
  env.TSUBASA_CLI_COMMAND_JSON = JSON.stringify(command);
  env.TSUBASA_SCHEMA_VERSION = String(options.schemaVersion ?? EXPORT_SCHEMA_VERSION);
  env.TSUBASA_TRANSPORT = options.transport;
  env.TSUBASA_HOME = options.homeDir;

  if (options.pool && options.pool.length > 0) {
    env.TSUBASA_POOL = options.pool;
  }

  if (options.transport === 'local') {
    delete env.TSUBASA_API_URL;
  } else if (options.transport === 'http' && options.apiUrl && options.apiUrl.length > 0) {
    env.TSUBASA_API_URL = options.apiUrl;
  }

  return env;
}

function buildSpawnFailureError(
  extension: ResolvedExtension,
  command: string,
  argv: readonly string[],
  err: unknown,
): CliError {
  const message = err instanceof Error ? err.message : String(err);
  const rawCode =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  return new CliError(
    'RUNTIME_ERROR',
    `Failed to execute extension "${extension.manifest.name}": ${message}`,
    {
      exitCode: EXIT_CODES.RUNTIME,
      details: {
        extension: extension.manifest.name,
        runtime: extension.manifest.runtime,
        command,
        argv: [...argv],
        entryPath: extension.entryPath,
        errorCode: typeof rawCode === 'string' ? rawCode : null,
      },
      cause: err,
    },
  );
}

export async function runExtension(options: RunExtensionOptions): Promise<number> {
  const childEnv = buildExtensionChildEnv(options.envOptions);
  const { extension, args } = options;

  let command: string;
  let argv: string[];

  switch (extension.manifest.runtime) {
    case 'node': {
      command = process.execPath;
      argv = [extension.entryPath, ...args];
      break;
    }
    case 'python': {
      const probe = probePythonInterpreterDetailed(childEnv);
      if (!probe.match) {
        throw new CliError('RUNTIME_ERROR', 'No Python 3 interpreter found', {
          exitCode: EXIT_CODES.RUNTIME,
          hint: 'Install Python 3 or set TSUBASA_PYTHON.',
          details: {
            extension: extension.manifest.name,
            runtime: extension.manifest.runtime,
            command: probe.attempts[0]?.command ?? null,
            argv: [extension.entryPath, ...args],
            entryPath: extension.entryPath,
            errorCode: probe.attempts[0]?.errorCode ?? null,
            probedInterpreters: probe.attempts,
          },
        });
      }
      command = probe.match.command;
      argv = [...probe.match.args, extension.entryPath, ...args];
      break;
    }
    case 'exec': {
      command = extension.entryPath;
      argv = [...args];
      break;
    }
  }

  return new Promise<number>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, argv, {
        shell: false,
        stdio: 'inherit',
        env: childEnv,
        cwd: options.cwd ?? process.cwd(),
      });
    } catch (err) {
      reject(buildSpawnFailureError(extension, command, argv, err));
      return;
    }

    const onSigInt = () => {
      if (!child.killed) {
        child.kill('SIGINT');
      }
    };

    const onSigTerm = () => {
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    };

    const cleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    };

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    child.once('error', (err: NodeJS.ErrnoException) => {
      cleanup();
      reject(buildSpawnFailureError(extension, command, argv, err));
    });

    child.once('close', (code, signal) => {
      cleanup();
      if (typeof code === 'number') {
        resolve(code);
        return;
      }
      if (signal === 'SIGINT') {
        resolve(130);
        return;
      }
      if (signal === 'SIGTERM') {
        resolve(143);
        return;
      }
      resolve(1);
    });
  });
}
