import {
  EDITOR_PLAN_REQUIRED, FOLDER_EDITORS_PATH, FOLDER_VIEWERS_PATH, parseViewerSelection,
  type FolderGrantRole, type ViewerInput, type ViewerRequest,
} from '../../shared/folderViewerShare.js';
import { isLoopbackHostname } from '../../shared/lanAccess.js';
import {
  emitSuccess,
  fetchAccountCandidates,
  readStdinLines,
  requireConfirmation,
  resolveAccountArg,
  resolvePoolArg,
  throwHttpError,
  type CliContext,
  type PoolInfo,
} from '../context.js';
import { CliError, EXIT_CODES } from '../lib/errors.js';
import { readFolderViewerResponse } from '../lib/folderViewerProgress.js';
import { formatBytes, renderTable } from '../lib/format.js';
import { maskEmail, scrubEmailsInString, toAccountRef } from '../lib/redact.js';
import { AmbiguousAccountSelectorError } from '../lib/selectors.js';

interface StoredShareLink {
  batchFolderName: string;
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  driveFolderId: string;
  webViewLink: string;
  filesCount: number;
  bytesAllocated: number;
}

export function folderGrantRole(command: string | undefined): FolderGrantRole | undefined {
  if (command === 'grant-viewer') return 'reader';
  if (command === 'grant-editor') return 'writer';
}

export function checkGrantServer(serverUrl: string | null | undefined, role: FolderGrantRole): void {
  if (!serverUrl) return;
  const url = URL.canParse(serverUrl) ? new URL(serverUrl) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || !isLoopbackHostname(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    const label = role === 'writer' ? 'Editor' : 'Viewer';
    throw new CliError('LOOPBACK_ONLY', `Use a local Tsubasa server for ${label} grants.`, { exitCode: EXIT_CODES.AUTH_UPSTREAM });
  }
}

async function resolveGrantTargets(ctx: CliContext, input: ViewerInput): Promise<ViewerRequest['targets']> {
  const accounts = input.targets.some(t => t.account) ? await fetchAccountCandidates(ctx) : [];
  const targets: ViewerRequest['targets'] = [];
  for (const [index, target] of input.targets.entries()) {
    try {
      const account = target.account ? await resolveAccountArg(ctx, target.account, undefined, accounts) : null;
      const poolId = target.pool ? (await resolvePoolArg(ctx, target.pool)).id : account?.poolId;
      if (poolId === undefined || (account && poolId !== account.poolId)) {
        throw new CliError('ACCOUNT_POOL_MISMATCH', 'The account belongs to another pool.', { exitCode: EXIT_CODES.USAGE });
      }
      targets.push({ poolId, accountId: account?.id, path: target.path });
    } catch (error) {
      if (error instanceof CliError || error instanceof AmbiguousAccountSelectorError) {
        const message = error.code === 'ACCOUNT_POOL_MISMATCH'
          ? 'The account belongs to another pool.' : 'Check the pool or account selector.';
        throw new CliError(error.code, `Target ${index + 1}: ${message}`, {
          exitCode: error instanceof CliError ? error.exitCode : EXIT_CODES.USAGE,
          details: { index },
        });
      }
      throw error;
    }
  }
  return targets;
}

async function grantFolderAccess(ctx: CliContext, role: FolderGrantRole): Promise<void> {
  checkGrantServer(ctx.transport.serverUrl, role);
  const label = role === 'writer' ? 'Editor' : 'Viewer';
  const lines = await readStdinLines();
  let value: unknown;
  try {
    value = JSON.parse(lines.join('\n'));
  } catch {
    throw new CliError('VALIDATION_ERROR', 'Pipe one JSON document to --stdin.');
  }
  const input = parseViewerSelection(value, 'cli');
  if (!input) {
    throw new CliError('VALIDATION_ERROR', 'Supply a service account email and absolute paths with a pool or account selector.');
  }
  const dryRun = ctx.flags.dryRun;
  if (!dryRun) {
    await requireConfirmation(ctx, `grant ${label} access to the entire selected Drive folders`);
    if (role === 'writer' && !input.expectedPlanKey) throw new CliError('VALIDATION_ERROR', EDITOR_PLAN_REQUIRED);
  }
  const targets = await resolveGrantTargets(ctx, input);
  const request: ViewerRequest = { ...input, targets, dryRun };
  const response = await ctx.transport.request(role === 'writer' ? FOLDER_EDITORS_PATH : FOLDER_VIEWERS_PATH, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
    body: JSON.stringify(request),
  });
  if (!response.ok) await throwHttpError(response);
  const result = await readFolderViewerResponse(ctx, response, request.dryRun, role);
  const linesOut = result.permissions.map(p => `${p.folderId}  ${p.status}`);
  if (role === 'writer' && dryRun) linesOut.push(`expectedPlanKey: ${result.planKey}`);
  linesOut.push(`${label} access covers the entire Drive folder, including unindexed and future files.`);
  if (result.warnings.includes('POOL_ROOT')) linesOut.push('The selection includes a pool root.');
  emitSuccess(ctx, result, linesOut.join('\n'));
}

export async function handleShare(ctx: CliContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa share <list|clear|grant-viewer|grant-editor>', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const role = folderGrantRole(subcommand);
  if (role) {
    if (rest.length !== 1 || rest[0] !== '--stdin' || ctx.flags.pool !== undefined) {
      throw new CliError('USAGE_ERROR', `Usage: tsubasa share ${subcommand} --stdin [--json] (--dry-run | --yes)`);
    }
    return grantFolderAccess(ctx, role);
  }

  if (subcommand === 'list') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for share list.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const pool = ctx.flags.pool ? await resolvePoolArg(ctx) : null;
    const qs = pool ? `?poolId=${pool.id}` : '';
    const res = await ctx.transport.requestJson<{ links: StoredShareLink[] }>(
      `/api/share/links${qs}`
    );

    const links = (res.links ?? []).map((link) => {
      const accountRef = toAccountRef(link.accountId);
      if (ctx.flags.showEmails) {
        return { accountRef, ...link };
      }
      return {
        accountRef,
        ...link,
        accountEmail: maskEmail(link.accountEmail),
        accountDisplayName: scrubEmailsInString(link.accountDisplayName),
      };
    });

    const table = renderTable(
      links,
      [
        { key: 'batchFolderName', header: 'BATCH' },
        { key: 'accountRef', header: 'REF' },
        { key: 'accountEmail', header: 'EMAIL' },
        { key: 'filesCount', header: 'FILES', align: 'right' },
        { key: 'bytesAllocated', header: 'SIZE', align: 'right', format: (r) => formatBytes(r.bytesAllocated) },
        { key: 'webViewLink', header: 'LINK' },
      ],
      { emptyMessage: 'No active Share Pool links found.' }
    );

    emitSuccess(ctx, { links }, table);
    return;
  }

  if (subcommand === 'clear') {
    if (rest.length > 0) {
      throw new CliError('USAGE_ERROR', `Unexpected argument '${rest[0]}' for share clear.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }

    const poolsRes = await ctx.transport.requestJson<{ pools: PoolInfo[] }>('/api/pools');
    const sharePool = (poolsRes.pools ?? []).find((p) => p.isSharePool);
    if (!sharePool) {
      throw new CliError('POOL_NOT_FOUND', 'Share Pool does not exist.', {
        exitCode: EXIT_CODES.NOT_FOUND,
      });
    }

    if (ctx.flags.dryRun) {
      emitSuccess(
        ctx,
        {
          dryRun: true,
          action: 'share clear',
          sharePoolId: sharePool.id,
          filesCount: sharePool.fileCount,
          totalBytes: sharePool.totalBytes,
        },
        `[dry-run] clear Share Pool (id=${sharePool.id}, files=${sharePool.fileCount}, size=${formatBytes(sharePool.totalBytes)})`
      );
      return;
    }

    await requireConfirmation(
      ctx,
      `clear all items and links from Share Pool (id=${sharePool.id})`
    );

    const res = await ctx.transport.requestJson<{
      sharePoolId: number;
      filesRemoved: number;
      foldersRemoved: number;
      bytesReclaimed: number;
      warnings: string[];
    }>(`/api/pools/${sharePool.id}/clear-share`, { method: 'POST' });

    if (res.warnings?.length && !ctx.flags.json && !ctx.flags.quiet) {
      for (const warning of res.warnings) {
        ctx.stderr.write(`Warning: ${ctx.flags.showEmails ? warning : scrubEmailsInString(warning)}\n`);
      }
    }

    emitSuccess(
      ctx,
      res,
      `Cleared Share Pool: removed ${res.filesRemoved} file(s), ${res.foldersRemoved} folder(s), reclaimed ${formatBytes(res.bytesReclaimed)}.`
    );
    return;
  }

  throw new CliError(
    'USAGE_ERROR',
    `Unknown share subcommand '${subcommand}'. Expected list, clear, grant-viewer or grant-editor.`,
    { exitCode: EXIT_CODES.USAGE }
  );
}
