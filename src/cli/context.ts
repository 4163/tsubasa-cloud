import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { matchPoolsBySlugOrName } from '../shared/poolSelector.js';
import {
  CliError,
  EXIT_CODES,
  throwHttpError,
} from './lib/errors.js';
import { formatJsonlLine } from './lib/format.js';
import { redactPayload, scrubEmailsInString, toAccountRef } from './lib/redact.js';
import {
  parseRemoteSelector,
  resolveAccountSelector,
  type AccountCandidate,
} from './lib/selectors.js';
import type { CliTransport } from './lib/transportTypes.js';

export { throwHttpError };

export interface GlobalFlags {
  json: boolean;
  dryRun: boolean;
  yes: boolean;
  quiet: boolean;
  showEmails: boolean;
  noWaitOutbox: boolean;
  pool?: string;
  server?: string;
  local: boolean;
  home?: string;
  help: boolean;
}

export interface ParsedGlobalArgs {
  flags: GlobalFlags;
  args: string[];
  argPositions: number[];
}

export interface PoolInfo {
  id: number;
  name: string;
  slug: string;
  sortOrder: number;
  driveFolderName: string;
  isSharePool: boolean;
  accountCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface AccountListItem {
  accountId: string;
  clientId: string;
  authorized: boolean;
  sourceFile: string;
  isDisabled: boolean;
  mtimeMs: number;
  poolId: number;
  canSwitchPool: boolean;
}

export interface ResolvedAccount extends AccountListItem, AccountCandidate {
  id: string;
  email: string;
  accountRef: string;
}

export interface CliContext {
  flags: GlobalFlags;
  argPositions?: readonly number[];
  transport: CliTransport;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  isTTY: boolean;
  signal?: AbortSignal;
}

export type CommandHandler = (ctx: CliContext, args: string[]) => Promise<void>;

export function createDefaultGlobalFlags(): GlobalFlags {
  return {
    json: false,
    dryRun: false,
    yes: false,
    quiet: false,
    showEmails: false,
    noWaitOutbox: false,
    local: false,
    help: false,
  };
}

export function readFlagValue(argv: readonly string[], index: number, flagName: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new CliError('USAGE_ERROR', `Flag ${flagName} requires a value.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return value;
}

export function readInlineFlagValue(token: string, flagName: string): string {
  const value = token.slice(`${flagName}=`.length).trim();
  if (!value) {
    throw new CliError('USAGE_ERROR', `Flag ${flagName} requires a non-empty value.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return value;
}

export function parseBoundedInt(
  raw: string,
  flagName: string,
  options: { min?: number; max?: number } = {}
): number {
  const min = options.min ?? 1;
  const max = options.max;
  const trimmed = raw.trim();
  const isIntString = /^-?\d+$/.test(trimmed);
  const parsed = isIntString ? Number(trimmed) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < min ||
    (max !== undefined && parsed > max)
  ) {
    const rangeText =
      max !== undefined ? `an integer between ${min} and ${max}` : `an integer >= ${min}`;
    throw new CliError('VALIDATION_ERROR', `Flag ${flagName} must be ${rangeText}.`, {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  return parsed;
}

export function normalizePosixPath(input: string): string {
  const trimmed = input.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/' || trimmed === '.') {
    return '/';
  }
  const normalized = path.posix.normalize(trimmed.startsWith('/') ? trimmed : `/${trimmed}`);
  if (normalized === '.' || normalized === '/') {
    return '/';
  }
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

export interface ResolvedRemoteTarget {
  pool: PoolInfo;
  path: string;
  isRemote: boolean;
}

export async function resolveRemoteTarget(
  ctx: CliContext,
  rawTarget: string,
  options?: { explicitPool?: string }
): Promise<ResolvedRemoteTarget> {
  const parsed = parseRemoteSelector(rawTarget);
  const flagPool = options?.explicitPool?.trim() || ctx.flags.pool?.trim();

  if (parsed.isRemote && parsed.pool && flagPool) {
    const [prefixPool, explicitResolved] = await Promise.all([
      resolvePoolArg(ctx, parsed.pool),
      resolvePoolArg(ctx, flagPool),
    ]);
    if (prefixPool.id !== explicitResolved.id) {
      throw new CliError(
        'USAGE_ERROR',
        `Conflicting pool selectors: '${parsed.pool}' (pool ${prefixPool.id}) in '${rawTarget}' and --pool '${flagPool}' (pool ${explicitResolved.id}).`,
        { exitCode: EXIT_CODES.USAGE }
      );
    }
    return {
      pool: prefixPool,
      path: normalizePosixPath(parsed.path),
      isRemote: true,
    };
  }

  const pool = await resolvePoolArg(ctx, parsed.pool ?? options?.explicitPool);
  return {
    pool,
    path: normalizePosixPath(parsed.path),
    isRemote: parsed.isRemote,
  };
}

export async function resolveBatchTargets(
  ctx: CliContext,
  rawInputs: readonly string[]
): Promise<{ pool: PoolInfo; paths: string[] }> {
  const resolved = await Promise.all(rawInputs.map((raw) => resolveRemoteTarget(ctx, raw)));
  const firstPool = resolved[0].pool;
  for (const item of resolved) {
    if (item.pool.id !== firstPool.id) {
      throw new CliError(
        'USAGE_ERROR',
        `Cross-pool paths are not supported in this command ('${firstPool.slug}' vs '${item.pool.slug}').`,
        { exitCode: EXIT_CODES.USAGE }
      );
    }
  }
  return { pool: firstPool, paths: resolved.map((r) => r.path) };
}

export function formatTimestamp(value: number | string | Date | null | undefined): string {
  if (value === null || value === undefined || value === '') {
    return '-';
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '-' : value.toISOString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return '-';
    }
    const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  const asNum = Number(value);
  if (Number.isFinite(asNum) && value.trim() !== '') {
    const ms = Math.abs(asNum) < 1e12 ? asNum * 1000 : asNum;
    return new Date(ms).toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
}

export function parseGlobalArgs(argv: readonly string[]): ParsedGlobalArgs {
  const flags = createDefaultGlobalFlags();
  const args: string[] = [];
  const argPositions: number[] = [];
  const appendArgument = (token: string, position: number) => {
    args.push(token);
    argPositions.push(position);
  };

  let stopGlobalFlags = false;
  let extSeen = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (stopGlobalFlags) {
      appendArgument(token, i);
      continue;
    }

    if (token === '--') {
      stopGlobalFlags = true;
      appendArgument(token, i);
      continue;
    }

    if (extSeen && !token.startsWith('-')) {
      appendArgument(token, i);
      if (token !== 'list') {
        stopGlobalFlags = true;
      }
      extSeen = false;
      continue;
    }

    if (token === '--json') {
      flags.json = true;
      continue;
    }
    if (token === '--dry-run') {
      flags.dryRun = true;
      continue;
    }
    if (token === '--yes' || token === '-y') {
      flags.yes = true;
      continue;
    }
    if (token === '--quiet' || token === '-q') {
      flags.quiet = true;
      continue;
    }
    if (token === '--show-emails') {
      flags.showEmails = true;
      continue;
    }
    if (token === '--no-wait-outbox') {
      flags.noWaitOutbox = true;
      continue;
    }
    if (token === '--local') {
      if (args[0] === 'audit') {
        appendArgument(token, i);
      } else {
        flags.local = true;
      }
      continue;
    }
    if (token === '--help' || token === '-h') {
      flags.help = true;
      continue;
    }

    if (token === '--pool') {
      flags.pool = readFlagValue(argv, i, '--pool');
      i += 1;
      continue;
    }
    if (token.startsWith('--pool=')) {
      flags.pool = readInlineFlagValue(token, '--pool');
      continue;
    }

    if (token === '--server') {
      flags.server = readFlagValue(argv, i, '--server');
      i += 1;
      continue;
    }
    if (token.startsWith('--server=')) {
      flags.server = readInlineFlagValue(token, '--server');
      continue;
    }

    if (token === '--home') {
      flags.home = readFlagValue(argv, i, '--home');
      i += 1;
      continue;
    }
    if (token.startsWith('--home=')) {
      flags.home = readInlineFlagValue(token, '--home');
      continue;
    }

    if (args.length === 0 && token === 'ext') {
      extSeen = true;
    }
    appendArgument(token, i);
  }

  return { flags, args, argPositions };
}

export async function requireConfirmation(
  ctx: CliContext,
  actionDescription: string
): Promise<void> {
  if (ctx.flags.yes) {
    return;
  }

  if (!ctx.isTTY) {
    throw new CliError(
      'CONFIRMATION_REQUIRED',
      `Refusing to ${actionDescription} in non-interactive mode without --yes.`,
      {
        exitCode: EXIT_CODES.USAGE,
        hint: 'Pass --yes to confirm this destructive action.',
      }
    );
  }

  const rl = createInterface({
    input: process.stdin,
    output: ctx.stderr,
  });
  try {
    const answer = await rl.question(`Proceed to ${actionDescription}? [y/N] `);
    const normalized = answer.trim().toLowerCase();
    if (normalized !== 'y' && normalized !== 'yes') {
      throw new CliError('CONFIRMATION_REQUIRED', 'Action cancelled by user.', {
        exitCode: EXIT_CODES.USAGE,
      });
    }
  } finally {
    rl.close();
  }
}

export async function readStdinLines(): Promise<string[]> {
  if (process.stdin.isTTY) {
    throw new CliError('USAGE_ERROR', 'Flag --stdin requires piped input on standard input.', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function selectPoolFromList(pools: readonly PoolInfo[], selector?: string): PoolInfo {
  if (pools.length === 0) {
    throw new CliError('POOL_NOT_FOUND', 'No storage pools exist.', {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  const trimmed = selector?.trim() ?? '';
  if (!trimmed) {
    const firstStandard = pools.find((p) => !p.isSharePool);
    if (!firstStandard) {
      throw new CliError('POOL_NOT_FOUND', 'No standard storage pool is available.', {
        exitCode: EXIT_CODES.NOT_FOUND,
      });
    }
    return firstStandard;
  }

  if (/^\d+$/.test(trimmed)) {
    const targetId = Number(trimmed);
    const byId = pools.find((p) => p.id === targetId);
    if (byId) {
      return byId;
    }
  }

  const matches = matchPoolsBySlugOrName(pools, trimmed);
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new CliError('AMBIGUOUS_POOL_SELECTOR', `Pool name '${trimmed}' matches multiple pools.`, {
      exitCode: EXIT_CODES.USAGE,
      details: { candidates: matches.map(({ id, name, slug }) => ({ id, name, slug })) },
      hint: 'Pass a pool ID or slug to select one of these pools.',
    });
  }

  throw new CliError('POOL_NOT_FOUND', `Pool '${trimmed}' not found.`, {
    exitCode: EXIT_CODES.NOT_FOUND,
    hint: 'Run `tsubasa pool list` to see available pool IDs, slugs, and names.',
  });
}

const poolsCacheByContext = new WeakMap<CliContext, Promise<PoolInfo[]>>();

export function listPoolsCached(ctx: CliContext): Promise<PoolInfo[]> {
  const existing = poolsCacheByContext.get(ctx);
  if (existing) {
    return existing;
  }
  const pending = ctx.transport
    .requestJson<{ pools?: PoolInfo[] }>('/api/pools')
    .then((payload) => payload.pools ?? [])
    .catch((err) => {
      poolsCacheByContext.delete(ctx);
      throw err;
    });
  poolsCacheByContext.set(ctx, pending);
  return pending;
}

export async function resolvePoolArg(
  ctx: CliContext,
  explicitPool?: string
): Promise<PoolInfo> {
  const allPools = await listPoolsCached(ctx);
  const selector =
    explicitPool?.trim() ||
    ctx.flags.pool?.trim() ||
    process.env.TSUBASA_POOL?.trim() ||
    '';
  return selectPoolFromList(allPools, selector);
}

export async function fetchAccountCandidates(
  ctx: CliContext,
  poolId?: number
): Promise<ResolvedAccount[]> {
  const url = poolId !== undefined ? `/api/accounts?poolId=${poolId}` : '/api/accounts';
  const res = await ctx.transport.requestJson<{ accounts: AccountListItem[] }>(url);
  return (res.accounts ?? []).map((acc) => ({
    ...acc,
    id: acc.accountId,
    email: acc.accountId,
    accountRef: toAccountRef(acc.accountId),
  }));
}

export async function resolveAccountArg(
  ctx: CliContext,
  selector: string,
  poolId?: number,
  accountList?: readonly ResolvedAccount[]
): Promise<ResolvedAccount> {
  const candidates = accountList
    ? poolId === undefined ? accountList : accountList.filter(account => account.poolId === poolId)
    : await fetchAccountCandidates(ctx, poolId);
  const matched = resolveAccountSelector(selector, candidates);
  if (!matched) {
    throw new CliError('ACCOUNT_NOT_FOUND', `Account '${selector}' not found.`, {
      exitCode: EXIT_CODES.NOT_FOUND,
      hint: 'Run `tsubasa account list` to see available accountRef values and accounts.',
    });
  }
  return matched;
}

export interface EmitSuccessOptions {
  forceJson?: boolean;
}

export function emitSuccess<T>(
  ctx: CliContext,
  data: T,
  humanText?: string,
  options?: EmitSuccessOptions
): void {
  const redacted = redactPayload(data, { showEmails: ctx.flags.showEmails });
  if (ctx.flags.json || options?.forceJson) {
    ctx.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
    return;
  }
  if (ctx.flags.quiet) {
    return;
  }
  if (humanText !== undefined) {
    const safeHumanText = ctx.flags.showEmails ? humanText : scrubEmailsInString(humanText);
    const normalized =
      safeHumanText.endsWith('\n') || safeHumanText.length === 0
        ? safeHumanText
        : `${safeHumanText}\n`;
    ctx.stdout.write(normalized);
    return;
  }
  ctx.stdout.write(`${JSON.stringify(redacted, null, 2)}\n`);
}

export function emitJsonl(ctx: CliContext, records: Iterable<unknown>): void {
  for (const record of records) {
    const redacted = redactPayload(record, { showEmails: ctx.flags.showEmails });
    ctx.stdout.write(formatJsonlLine(redacted));
  }
}
