import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  emitSuccess,
  parseBoundedInt,
  readFlagValue,
  readInlineFlagValue,
  resolveRemoteTarget,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import {
  formatBytes,
  formatStderrEvent,
  parseProgressIntervalMs,
  renderTable,
} from '../lib/format.js';
import {
  renderTargetAccountSummaryTable,
  runAndWaitJob,
} from '../lib/jobWaiter.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from '../lib/redact.js';

type ImportDriveMode = 'copy' | 'stream';
type ImportDriveConflictMode = 'skip' | 'reject' | 'replace' | 'keep_both';
type ImportSkipReason =
  | 'skipped_workspace_doc'
  | 'skipped_shortcut'
  | 'skipped_not_copyable'
  | 'skipped_exceeds_ceiling'
  | 'skipped_conflict';

interface ProjectedAccountSummary {
  accountId: string;
  email: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  projectedHeadroomAfterBytes: number;
}

interface ImportDrivePlanSummary {
  sourceFolderId: string;
  isRootTarget: boolean;
  destPath: string;
  poolId: number;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  sourceEmail: string | null;
  totalDiscovered: number;
  importableCount: number;
  importableBytes: number;
  rootLooseStreamCount: number;
  shareFolderCount: number;
  skipCounts: Record<ImportSkipReason, number>;
  skippedBytesByReason?: Record<ImportSkipReason, number>;
  totalSkippedBytes?: number;
  availablePoolHeadroomBytes: number;
  availableDailyBudgetBytes: number;
  hasSufficientHeadroom: boolean;
  dailyCapPauseExpected: boolean;
  feasible?: boolean;
  canPack?: boolean;
  packingStrategy?: 'branch' | 'bfd' | 'none';
  packingFailureReason?: string | null;
  unplaceableCount?: number;
  unplaceableBytes?: number;
  projectedAccountSummary?: ProjectedAccountSummary[];
  pathLimitViolations?: Array<{
    virtualPath: string;
    byteLength: number;
    maxBytes: number;
    excessBytes: number;
  }>;
  itemsLimit?: number;
  itemsTotal?: number;
  itemsTruncated?: boolean;
  items: Array<{
    sourceDriveFileId: string;
    relativePath: string;
    destVirtualPath: string;
    sizeBytes: number;
    md5Checksum: string | null;
    effectiveMode: ImportDriveMode;
    shareScopeFolderId: string | null;
    status: 'import' | ImportSkipReason;
    plannedAccountId?: string | null;
    unplaceable?: boolean;
  }>;
}

interface ImportDriveJobResult {
  jobId: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  phase?: string | null;
  errorCode?: string | null;
  poolId: number;
  sourceFolderId: string;
  destPath: string;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  copiedBytes?: number;
  streamedBytes?: number;
  totalSkippedBytes?: number;
  skipCounts?: Record<ImportSkipReason, number> | null;
  skippedBytesByReason?: Record<ImportSkipReason, number> | null;
  activeShareCount?: number;
  warnings?: string[];
  pauseReason: string | null;
  lastError: string | null;
  queued: boolean;
}

type SourceAuthSessionStartResult =
  | {
      sessionId: '';
      status: 'authorized';
      reused: true;
      email: string | null;
      sourcePermissionId: string | null;
      cacheKey: string;
    }
  | {
      sessionId: string;
      status: 'pending';
      authUrl: string;
      reused: false;
      cacheKey: string;
      expiresAt: number;
    };

interface SourceAuthSessionStatus {
  sessionId: string;
  status: 'pending' | 'authorized' | 'failed' | 'expired';
  cacheKey: string;
  expiresAt: number;
  email: string | null;
  sourcePermissionId: string | null;
  errorCode?: string;
}

interface CachedSourceTokenSummary {
  cacheKey: string;
  clientId: string;
  scopeMode: string;
  email: string | null;
  hasRefreshToken: boolean;
  expiryDate: number | null;
  tokenPath: string;
}

const VALID_MODES = new Set<ImportDriveMode>(['copy', 'stream']);
const VALID_CONFLICTS = new Set<ImportDriveConflictMode>([
  'skip',
  'reject',
  'replace',
  'keep_both',
]);

function tryOpenBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function quoteCliArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function enrichSourceAuthError(err: unknown, sourceAuthRaw: string, mode: ImportDriveMode): never {
  if (err instanceof CliError && err.code === 'SOURCE_AUTH_REQUIRED') {
    const modeFlag = mode === 'stream' ? ' --mode stream' : '';
    const hint = `Run 'tsubasa import auth --source-auth ${quoteCliArg(sourceAuthRaw)}${modeFlag}', then retry.`;
    throw new CliError(err.code, err.message, {
      exitCode: err.exitCode,
      details: err.details,
      hint: err.hint && err.hint.includes('--source-auth') ? err.hint : hint,
      cause: err,
    });
  }
  throw err;
}

async function promptForSourceAuthCode(
  ctx: CliContext,
  signal: AbortSignal
): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: ctx.stderr });
  try {
    const raw = (
      await rl.question('Paste the authorization code or callback URL: ', { signal })
    ).trim();
    if (!raw) {
      throw new CliError('USAGE_ERROR', 'Authorization code or callback URL is required.', {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    return raw;
  } finally {
    rl.close();
  }
}

function formatSourceAuthSuccess(
  ctx: CliContext,
  result: {
    authorized: true;
    reused: boolean;
    sessionId?: string;
    cacheKey: string;
    email: string | null;
    sourcePermissionId: string | null;
  }
): { payload: Record<string, unknown>; text: string } {
  const accountRef = result.email ? toAccountRef(result.email) : null;
  const emailLabel = result.email
    ? ctx.flags.showEmails
      ? result.email
      : maskEmail(result.email)
    : '-';
  const payload: Record<string, unknown> = {
    authorized: true,
    reused: result.reused,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    cacheKey: result.cacheKey,
    accountRef,
    email: result.email,
    sourcePermissionId: result.sourcePermissionId,
  };
  const statusText = result.reused ? 'already authorized (reused cached token)' : 'authorized';
  return {
    payload,
    text: `Source Drive account ${statusText} (key=${result.cacheKey}, account=${emailLabel}).`,
  };
}

async function handleSourceAuthCommand(ctx: CliContext, args: string[]): Promise<void> {
  let sourceAuthRaw: string | undefined;
  let mode: ImportDriveMode = 'copy';
  let noBrowser = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--source-auth') {
      sourceAuthRaw = readFlagValue(args, i, '--source-auth');
      i += 1;
      continue;
    }
    if (token.startsWith('--source-auth=')) {
      sourceAuthRaw = readInlineFlagValue(token, '--source-auth');
      continue;
    }
    if (token === '--mode') {
      const val = readFlagValue(args, i, '--mode').toLowerCase() as ImportDriveMode;
      if (!VALID_MODES.has(val)) {
        throw new CliError('USAGE_ERROR', "Flag --mode must be 'copy' or 'stream'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      mode = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--mode=')) {
      const val = readInlineFlagValue(token, '--mode').toLowerCase() as ImportDriveMode;
      if (!VALID_MODES.has(val)) {
        throw new CliError('USAGE_ERROR', "Flag --mode must be 'copy' or 'stream'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      mode = val;
      continue;
    }
    if (token === '--no-browser') {
      noBrowser = true;
      continue;
    }
    throw new CliError(
      'USAGE_ERROR',
      token.startsWith('-')
        ? `Unknown flag '${token}' for import auth.`
        : `Unexpected argument '${token}' for import auth.`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  if (!sourceAuthRaw) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa import auth --source-auth <cred.json> [--mode copy|stream] [--no-browser]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const sourceAuthPath = path.resolve(process.cwd(), sourceAuthRaw);
  if (!fs.existsSync(sourceAuthPath)) {
    throw new CliError('NOT_FOUND', `Source OAuth credential file not found: ${sourceAuthPath}`, {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  const started = await ctx.transport.requestJson<SourceAuthSessionStartResult>(
    '/api/transfers/source-auth/start',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceAuthPath, mode }),
      signal: ctx.signal,
    }
  );

  if (started.reused) {
    const out = formatSourceAuthSuccess(ctx, {
      authorized: true,
      reused: true,
      cacheKey: started.cacheKey,
      email: started.email,
      sourcePermissionId: started.sourcePermissionId,
    });
    emitSuccess(ctx, out.payload, out.text);
    return;
  }

  if (ctx.flags.json) {
    ctx.stderr.write(
      formatStderrEvent({
        event: 'source_auth_url',
        sessionId: started.sessionId,
        authUrl: started.authUrl,
        cacheKey: started.cacheKey,
        expiresAt: started.expiresAt,
      })
    );
  } else {
    ctx.stderr.write(`Open this URL to authorize the source Drive account:\n${started.authUrl}\n`);
  }

  if (!noBrowser) {
    tryOpenBrowser(started.authUrl);
  }

  const pollSession = async (stopSignal: AbortSignal): Promise<SourceAuthSessionStatus> => {
    const url = `/api/transfers/source-auth/${encodeURIComponent(started.sessionId)}`;
    let transientErrors = 0;
    for (;;) {
      if (ctx.signal?.aborted) {
        throw new CliError('INTERRUPTED', 'Source authorization interrupted.', {
          exitCode: EXIT_CODES.RUNTIME,
        });
      }
      if (stopSignal.aborted) {
        return {
          sessionId: started.sessionId,
          status: 'pending',
          cacheKey: started.cacheKey,
          expiresAt: started.expiresAt,
          email: null,
          sourcePermissionId: null,
        };
      }
      try {
        const status = await ctx.transport.requestJson<SourceAuthSessionStatus>(url, {
          signal: ctx.signal,
        });
        transientErrors = 0;
        if (status.status !== 'pending') {
          return status;
        }
      } catch (err) {
        if (ctx.signal?.aborted) {
          throw new CliError('INTERRUPTED', 'Source authorization interrupted.', {
            exitCode: EXIT_CODES.RUNTIME,
          });
        }
        transientErrors += 1;
        const retryable =
          err instanceof CliError &&
          (err.code === 'SERVER_UNREACHABLE' || err.code === 'UPSTREAM_ERROR');
        if (!retryable || transientErrors >= 5) {
          throw err;
        }
      }
      await sleepWithSignal(500, stopSignal);
    }
  };

  let finalStatus: SourceAuthSessionStatus;
  if (noBrowser && ctx.isTTY && !ctx.flags.json) {
    const raceAbort = new AbortController();
    const onParentAbort = () => raceAbort.abort();
    ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const manualTask = promptForSourceAuthCode(ctx, raceAbort.signal).then((codeOrUrl) =>
        ctx.transport.requestJson<SourceAuthSessionStatus>(
          `/api/transfers/source-auth/${encodeURIComponent(started.sessionId)}/complete`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ codeOrUrl }),
            signal: ctx.signal,
          }
        )
      );
      const pollTask = pollSession(raceAbort.signal);
      finalStatus = await Promise.race([
        pollTask.then((res) => {
          raceAbort.abort();
          return res;
        }),
        manualTask.then((res) => {
          raceAbort.abort();
          return res;
        }),
      ]);
    } finally {
      raceAbort.abort();
      ctx.signal?.removeEventListener('abort', onParentAbort);
    }
  } else {
    const raceAbort = new AbortController();
    const onParentAbort = () => raceAbort.abort();
    ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      finalStatus = await pollSession(raceAbort.signal);
    } finally {
      ctx.signal?.removeEventListener('abort', onParentAbort);
    }
  }

  if (finalStatus.status === 'authorized') {
    const out = formatSourceAuthSuccess(ctx, {
      authorized: true,
      reused: false,
      sessionId: finalStatus.sessionId,
      cacheKey: finalStatus.cacheKey,
      email: finalStatus.email,
      sourcePermissionId: finalStatus.sourcePermissionId,
    });
    emitSuccess(ctx, out.payload, out.text);
    return;
  }

  const code = finalStatus.errorCode || 'SOURCE_AUTH_REQUIRED';
  throw new CliError(
    code,
    `Source Drive authorization ${finalStatus.status} (session=${started.sessionId}).`,
    {
      exitCode: EXIT_CODES.AUTH_UPSTREAM,
      details: {
        sessionId: finalStatus.sessionId,
        status: finalStatus.status,
        cacheKey: finalStatus.cacheKey,
      },
      hint: `Re-run 'tsubasa import auth --source-auth ${quoteCliArg(sourceAuthRaw)}${mode === 'stream' ? ' --mode stream' : ''}' to try again.`,
    }
  );
}

async function handleTokensCommand(ctx: CliContext, args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa import tokens <list|clear>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  if (action === 'list') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for import tokens list.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    const res = await ctx.transport.requestJson<{ tokens: CachedSourceTokenSummary[] }>(
      '/api/transfers/source-tokens'
    );
    const tokens = (res.tokens ?? []).map((t) => ({
      ...t,
      accountRef: t.email ? toAccountRef(t.email) : null,
    }));

    const table = renderTable(
      tokens,
      [
        { key: 'cacheKey', header: 'KEY' },
        {
          key: 'email',
          header: 'EMAIL',
          format: (r) => {
            if (!r.email) return '-';
            return ctx.flags.showEmails ? r.email : maskEmail(r.email);
          },
        },
        { key: 'scopeMode', header: 'SCOPE' },
        {
          key: 'hasRefreshToken',
          header: 'REFRESH',
          format: (r) => (r.hasRefreshToken ? 'yes' : 'no'),
        },
        { key: 'clientId', header: 'CLIENT ID' },
      ],
      { emptyMessage: 'No cached source OAuth tokens found.' }
    );

    emitSuccess(ctx, { tokens }, table);
    return;
  }

  if (action === 'clear') {
    let cacheKey: string | undefined;
    let email: string | undefined;
    let clientId: string | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === '--key') {
        cacheKey = readFlagValue(rest, i, '--key').trim();
        i += 1;
        continue;
      }
      if (token.startsWith('--key=')) {
        cacheKey = readInlineFlagValue(token, '--key');
        continue;
      }
      if (token === '--email') {
        email = readFlagValue(rest, i, '--email').trim();
        i += 1;
        continue;
      }
      if (token.startsWith('--email=')) {
        email = readInlineFlagValue(token, '--email');
        continue;
      }
      if (token === '--client-id') {
        clientId = readFlagValue(rest, i, '--client-id').trim();
        i += 1;
        continue;
      }
      if (token.startsWith('--client-id=')) {
        clientId = readInlineFlagValue(token, '--client-id');
        continue;
      }
      throw new CliError('USAGE_ERROR', `Unknown argument '${token}' for import tokens clear.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        { dryRun: true, action: 'import tokens clear', cacheKey: cacheKey ?? null, email: email ?? null, clientId: clientId ?? null },
        '[dry-run] clear cached source OAuth tokens'
      );
      return;
    }

    const params = new URLSearchParams();
    if (cacheKey) params.set('cacheKey', cacheKey);
    if (email) params.set('email', email);
    if (clientId) params.set('clientId', clientId);
    const qs = params.toString();

    const res = await ctx.transport.requestJson<{
      removedCount: number;
      deletedKeys: string[];
    }>(`/api/transfers/source-tokens${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });

    emitSuccess(
      ctx,
      res,
      `Cleared ${res.removedCount} cached source token(s).${res.removedCount > 0 ? '\nNote: if an import job is active or paused, re-run `tsubasa import auth --source-auth <cred.json>` before resuming.' : ''}`
    );
    return;
  }

  throw new CliError(
    'USAGE_ERROR',
    `Unknown import tokens subcommand '${action}'. Expected list or clear.`,
    { exitCode: EXIT_CODES.USAGE }
  );
}

function renderPlanHuman(
  ctx: CliContext,
  pool: PoolInfo,
  plan: ImportDrivePlanSummary
): string {
  const sourceLabel = plan.sourceEmail
    ? ctx.flags.showEmails
      ? plan.sourceEmail
      : maskEmail(plan.sourceEmail)
    : '-';
  const feasible = plan.feasible ?? plan.hasSufficientHeadroom;
  const canPack = plan.canPack ?? plan.hasSufficientHeadroom;
  const packingStrategy = plan.packingStrategy ?? 'none';
  const unplaceableCount = plan.unplaceableCount ?? 0;
  const unplaceableBytes = plan.unplaceableBytes ?? 0;
  const totalSkippedBytes = plan.totalSkippedBytes ?? 0;
  const feasibleLabel = feasible
    ? 'YES'
    : `NO (${canPack ? 'path limit violation' : `packing failed: ${plan.packingFailureReason ?? 'unknown'}`})`;

  const lines = [
    `[dry-run] Import drive plan -> ${pool.slug}:${plan.destPath} (poolId=${pool.id})`,
    `FEASIBLE:   ${feasibleLabel}`,
    `Source:     folderId=${plan.sourceFolderId} (root=${plan.isRootTarget}) account=${sourceLabel}`,
    `Mode:       ${plan.mode} | Conflict: ${plan.conflictMode}`,
    `Discovered: ${plan.totalDiscovered} | Importable: ${plan.importableCount} (${formatBytes(plan.importableBytes)})`,
    `Strategy:   shareFolders=${plan.shareFolderCount}, rootLooseStream=${plan.rootLooseStreamCount}`,
    `Packing:    canPack=${canPack} strategy=${packingStrategy} unplaceable=${unplaceableCount} (${formatBytes(unplaceableBytes)})${plan.packingFailureReason ? ` reason=${plan.packingFailureReason}` : ''}`,
    `Headroom:   ${formatBytes(plan.availablePoolHeadroomBytes)} (sufficient=${plan.hasSufficientHeadroom}) | 24h Budget: ${formatBytes(plan.availableDailyBudgetBytes)} (pauseExpected=${plan.dailyCapPauseExpected})`,
    `Skipped:    workspace_doc=${plan.skipCounts.skipped_workspace_doc} shortcut=${plan.skipCounts.skipped_shortcut} not_copyable=${plan.skipCounts.skipped_not_copyable} exceeds_ceiling=${plan.skipCounts.skipped_exceeds_ceiling} conflict=${plan.skipCounts.skipped_conflict} (total=${formatBytes(totalSkippedBytes)})`,
  ];

  if (plan.skippedBytesByReason) {
    lines.push(
      `Skip Bytes: workspace_doc=${formatBytes(plan.skippedBytesByReason.skipped_workspace_doc)} shortcut=${formatBytes(plan.skippedBytesByReason.skipped_shortcut)} not_copyable=${formatBytes(plan.skippedBytesByReason.skipped_not_copyable)} exceeds_ceiling=${formatBytes(plan.skippedBytesByReason.skipped_exceeds_ceiling)} conflict=${formatBytes(plan.skippedBytesByReason.skipped_conflict)}`
    );
  }

  const projected = plan.projectedAccountSummary ?? [];
  if (projected.length > 0) {
    lines.push(
      '',
      'Projected Accounts:',
      renderTable(
        projected.map((acc) => ({
          ...acc,
          accountRef: acc.accountId ? toAccountRef(acc.accountId) : '-',
          accountLabel: ctx.flags.showEmails ? (acc.email || acc.accountId) : maskEmail(acc.email || acc.accountId),
        })),
        [
          { key: 'accountRef', header: 'REF' },
          { key: 'accountLabel', header: 'ACCOUNT' },
          { key: 'filesCount', header: 'FILES', align: 'right' },
          { key: 'bytesAllocated', header: 'ALLOCATED', align: 'right', format: (r) => formatBytes(r.bytesAllocated) },
          { key: 'projectedHeadroomAfterBytes', header: 'HEADROOM AFTER', align: 'right', format: (r) => formatBytes(r.projectedHeadroomAfterBytes) },
        ]
      )
    );
  }

  if (plan.items.length > 0 || plan.itemsLimit !== 0) {
    const table = renderTable(
      plan.items.map((it) => ({ ...it })),
      [
        { key: 'status', header: 'STATUS' },
        { key: 'effectiveMode', header: 'MODE' },
        { key: 'sizeBytes', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.sizeBytes) },
        { key: 'destVirtualPath', header: 'DEST PATH' },
      ],
      { emptyMessage: 'No items discovered in source folder.' }
    );
    lines.push('', table);
  }

  if (plan.itemsTruncated) {
    lines.push(
      '',
      `Showing ${plan.items.length} of ${plan.itemsTotal ?? plan.totalDiscovered} item(s) (itemsLimit=${plan.itemsLimit ?? 20}). Pass --items-limit <n> to adjust.`
    );
  }

  return lines.join('\n');
}

async function runImportDriveImpl(
  ctx: CliContext,
  args: string[],
  forceDryRun: boolean
): Promise<void> {
  let destRaw = '/';
  let sourceAuthRaw: string | undefined;
  let mode: ImportDriveMode = 'copy';
  let conflictMode: ImportDriveConflictMode = 'skip';
  let itemsLimit = 20;
  let idempotencyKey: string | undefined;
  let pollIntervalMs: number | undefined;
  let noBrowser = false;
  let detach = false;
  let clearSourceTokensFirst = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--dest') {
      destRaw = readFlagValue(args, i, '--dest');
      i += 1;
      continue;
    }
    if (token.startsWith('--dest=')) {
      destRaw = readInlineFlagValue(token, '--dest');
      continue;
    }
    if (token === '--source-auth') {
      sourceAuthRaw = readFlagValue(args, i, '--source-auth');
      i += 1;
      continue;
    }
    if (token.startsWith('--source-auth=')) {
      sourceAuthRaw = token.slice('--source-auth='.length).trim();
      continue;
    }
    if (token === '--items-limit') {
      itemsLimit = parseBoundedInt(readFlagValue(args, i, '--items-limit'), '--items-limit', { min: 0 });
      i += 1;
      continue;
    }
    if (token.startsWith('--items-limit=')) {
      itemsLimit = parseBoundedInt(readInlineFlagValue(token, '--items-limit'), '--items-limit', { min: 0 });
      continue;
    }
    if (token === '--idempotency-key') {
      idempotencyKey = readFlagValue(args, i, '--idempotency-key').trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--idempotency-key=')) {
      idempotencyKey = readInlineFlagValue(token, '--idempotency-key');
      continue;
    }
    if (token === '--progress-interval') {
      pollIntervalMs = parseProgressIntervalMs(readFlagValue(args, i, '--progress-interval'));
      i += 1;
      continue;
    }
    if (token.startsWith('--progress-interval=')) {
      pollIntervalMs = parseProgressIntervalMs(readInlineFlagValue(token, '--progress-interval'));
      continue;
    }
    if (token === '--mode') {
      const val = readFlagValue(args, i, '--mode').toLowerCase() as ImportDriveMode;
      if (!VALID_MODES.has(val)) {
        throw new CliError('USAGE_ERROR', "Flag --mode must be 'copy' or 'stream'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      mode = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--mode=')) {
      const val = token.slice('--mode='.length).toLowerCase() as ImportDriveMode;
      if (!VALID_MODES.has(val)) {
        throw new CliError('USAGE_ERROR', "Flag --mode must be 'copy' or 'stream'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      mode = val;
      continue;
    }
    if (token === '--conflict') {
      const val = readFlagValue(args, i, '--conflict').toLowerCase() as ImportDriveConflictMode;
      if (!VALID_CONFLICTS.has(val)) {
        throw new CliError(
          'USAGE_ERROR',
          "Flag --conflict must be 'skip', 'reject', 'replace', or 'keep_both'.",
          { exitCode: EXIT_CODES.USAGE }
        );
      }
      conflictMode = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--conflict=')) {
      const val = token.slice('--conflict='.length).toLowerCase() as ImportDriveConflictMode;
      if (!VALID_CONFLICTS.has(val)) {
        throw new CliError(
          'USAGE_ERROR',
          "Flag --conflict must be 'skip', 'reject', 'replace', or 'keep_both'.",
          { exitCode: EXIT_CODES.USAGE }
        );
      }
      conflictMode = val;
      continue;
    }
    if (token === '--no-browser') {
      noBrowser = true;
      continue;
    }
    if (token === '--wait') {
      detach = false;
      continue;
    }
    if (token === '--detach') {
      detach = true;
      continue;
    }
    if (token === '--clear-source-tokens') {
      clearSourceTokensFirst = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for import drive.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  const dryRun = forceDryRun || ctx.flags.dryRun;

  if (clearSourceTokensFirst && positionals.length === 0 && !sourceAuthRaw) {
    if (dryRun) {
      emitSuccess(
        ctx,
        { dryRun: true, action: 'import tokens clear', cacheKey: null, email: null, clientId: null },
        '[dry-run] clear cached source OAuth tokens'
      );
      return;
    }
    const res = await ctx.transport.requestJson<{
      removedCount: number;
      deletedKeys: string[];
    }>('/api/transfers/source-tokens', { method: 'DELETE' });
    emitSuccess(
      ctx,
      res,
      `Cleared ${res.removedCount} cached source token(s).${res.removedCount > 0 ? '\nNote: if an import job is active or paused, re-run `tsubasa import auth --source-auth <cred.json>` before resuming.' : ''}`
    );
    return;
  }

  if (positionals.length !== 1 || !sourceAuthRaw) {
    throw new CliError(
      'USAGE_ERROR',
      'Usage: tsubasa import drive <folderIdOrUrl> --dest <path> --source-auth <cred.json> [--mode copy|stream] [--conflict skip|reject|replace|keep_both] [--items-limit <n>] [--idempotency-key <key>] [--no-browser] [--detach]',
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const folderIdOrUrl = positionals[0].trim();
  const sourceAuthPath = path.resolve(process.cwd(), sourceAuthRaw);
  if (!fs.existsSync(sourceAuthPath)) {
    throw new CliError('NOT_FOUND', `Source OAuth credential file not found: ${sourceAuthPath}`, {
      exitCode: EXIT_CODES.NOT_FOUND,
    });
  }

  const { pool, path: destPath } = await resolveRemoteTarget(ctx, destRaw);
  if (pool.isSharePool) {
    throw new CliError('SHARE_POOL_READ_ONLY', 'Importing directly into Share Pool is disabled.', {
      exitCode: EXIT_CODES.CONFLICT,
    });
  }

  if (ctx.transport.mode === 'local' && detach) {
    throw new CliError('USAGE_ERROR', 'Cannot use --detach in standalone --local mode.', {
      exitCode: EXIT_CODES.USAGE,
      hint: 'Start the Tsubasa server for detached background jobs, or omit --detach.',
    });
  }

  if (clearSourceTokensFirst && !dryRun) {
    await ctx.transport.requestJson('/api/transfers/source-tokens', { method: 'DELETE' });
  }

  if (dryRun) {
    let plan: ImportDrivePlanSummary;
    try {
      plan = await ctx.transport.requestJson<ImportDrivePlanSummary>(
        '/api/transfers/import-drive/plan',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderIdOrUrl,
            destPath,
            poolId: pool.id,
            sourceAuthPath,
            mode,
            conflictMode,
            itemsLimit,
            noBrowser,
          }),
          signal: ctx.signal,
        }
      );
    } catch (err) {
      enrichSourceAuthError(err, sourceAuthRaw, mode);
    }

    const safePlan = {
      ...plan,
      poolSlug: pool.slug,
      sourceEmail:
        plan.sourceEmail && !ctx.flags.showEmails ? maskEmail(plan.sourceEmail) : plan.sourceEmail,
      projectedAccountSummary: (plan.projectedAccountSummary ?? []).map((acc) => ({
        ...acc,
        accountRef: acc.accountId ? toAccountRef(acc.accountId) : null,
        email: acc.email && !ctx.flags.showEmails ? maskEmail(acc.email) : acc.email,
      })),
    };
    emitSuccess(ctx, { dryRun: true, ...safePlan }, renderPlanHuman(ctx, pool, plan));
    return;
  }

  const effectiveIdempotencyKey = idempotencyKey || randomUUID();

  let runRes;
  try {
    runRes = await runAndWaitJob(ctx, {
      localNoticeLabel: 'Drive import',
      alwaysAsyncStart: true,
      wait: !detach,
      pollIntervalMs,
      start: () =>
        ctx.transport.requestJson<ImportDriveJobResult>('/api/transfers/import-drive', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            folderIdOrUrl,
            destPath,
            poolId: pool.id,
            sourceAuthPath,
            mode,
            conflictMode,
            noBrowser,
            idempotencyKey: effectiveIdempotencyKey,
            detach,
            wait: false,
          }),
          signal: ctx.signal,
        }),
      getJobId: (started) => started.jobId,
      getInitialStatus: (started) => started.status,
      getInitialPhase: (started) => started.phase ?? null,
      kind: 'import_drive',
      eventName: 'import_progress',
      labelPrefix: 'import',
      extraDetails: (_started, detail) => ({
        poolId: pool.id,
        poolSlug: pool.slug,
        destPath,
        itemSummary: detail?.itemSummary,
        activeShareCount: detail?.activeShareCount,
      }),
    });
  } catch (err) {
    enrichSourceAuthError(err, sourceAuthRaw, mode);
  }

  if (runRes.detached) {
    const started = runRes.startResult;
    const phaseText = started.phase ? `, phase=${started.phase}` : '';
    emitSuccess(
      ctx,
      { poolSlug: pool.slug, idempotencyKey: effectiveIdempotencyKey, ...started },
      `Started import drive job ${started.jobId} (status=${started.status}${phaseText}, queued=${started.queued}).`
    );
    return;
  }

  const { outcome } = runRes;
  const summary = {
    jobId: outcome.jobId,
    status: outcome.status,
    phase: outcome.phase,
    errorCode: outcome.errorCode,
    idempotencyKey: effectiveIdempotencyKey,
    poolId: pool.id,
    poolSlug: pool.slug,
    destPath,
    totalItems: outcome.totalItems,
    completedItems: outcome.completedItems,
    skippedItems: outcome.skippedItems,
    failedItems: outcome.failedItems,
    totalBytes: outcome.totalBytes,
    transferredBytes: outcome.transferredBytes,
    copiedBytes: outcome.copiedBytes,
    streamedBytes: outcome.streamedBytes,
    totalSkippedBytes: outcome.totalSkippedBytes,
    skipCounts: outcome.skipCounts,
    skippedBytesByReason: outcome.skippedBytesByReason,
    pauseReason: outcome.pauseReason,
    lastError: outcome.lastError,
    itemSummary: outcome.detail?.itemSummary ?? {},
    activeShareCount: outcome.activeShareCount,
    warnings: outcome.warnings,
    targetAccountSummary: outcome.targetAccountSummary,
  };

  const lines = [
    `Import drive job ${outcome.jobId} (${outcome.status}${outcome.phase ? `, phase=${outcome.phase}` : ''}): completed=${outcome.completedItems}/${outcome.totalItems}, skipped=${outcome.skippedItems}, failed=${outcome.failedItems}, transferred=${formatBytes(outcome.transferredBytes)} (copied=${formatBytes(outcome.copiedBytes)}, streamed=${formatBytes(outcome.streamedBytes)}), sharesOpen=${outcome.activeShareCount}.`,
  ];
  for (const warning of outcome.warnings) {
    lines.push(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}`);
  }
  if (outcome.targetAccountSummary.length > 0) {
    lines.push('', 'Target Accounts:', renderTargetAccountSummaryTable(outcome.targetAccountSummary));
  }

  emitSuccess(ctx, summary, lines.join('\n'));
}

export async function handleImport(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa import <auth|drive|tokens> ...', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  switch (subcommand) {
    case 'auth':
      return handleSourceAuthCommand(ctx, rest);
    case 'drive':
      return runImportDriveImpl(ctx, rest, false);
    case 'tokens':
      return handleTokensCommand(ctx, rest);
    default:
      throw new CliError(
        'USAGE_ERROR',
        `Unknown import subcommand '${subcommand}'. Expected auth, drive, or tokens.`,
        { exitCode: EXIT_CODES.USAGE }
      );
  }
}

export async function handlePlanImportDrive(ctx: CliContext, args: string[]): Promise<void> {
  return runImportDriveImpl(ctx, args, true);
}
