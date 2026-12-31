import {
  emitJsonl,
  emitSuccess,
  formatTimestamp,
  parseBoundedInt,
  readFlagValue,
  resolveAccountArg,
  resolveRemoteTarget,
  type CliContext,
} from '../../context.js';
import { CliError, EXIT_CODES } from '../../lib/errors.js';
import { detectHashAlgorithm } from '../../lib/chunks.js';
import { formatAccountCell, formatBytes, renderTable } from '../../lib/format.js';
import {
  statOptional,
  type FindResponse,
  type StatResponse,
} from '../../lib/remoteFiles.js';
import { parseRemoteSelector } from '../../lib/selectors.js';
import { maskEmail, toAccountRef } from '../../lib/redact.js';

function withHashAlgorithm<T extends { hash: string | null }>(item: T) {
  return { ...item, hashAlgorithm: detectHashAlgorithm(item.hash) };
}

export async function handleLs(ctx: CliContext, args: string[]): Promise<void> {
  let recursive = false;
  let limit = 100;
  let cursor: string | undefined;
  let format: 'table' | 'json' | 'jsonl' = 'table';
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-r' || token === '--recursive') {
      recursive = true;
      continue;
    }
    if (token === '--limit') {
      limit = parseBoundedInt(readFlagValue(args, i, '--limit'), '--limit', { max: 1000 });
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=')) {
      limit = parseBoundedInt(token.slice('--limit='.length), '--limit', { max: 1000 });
      continue;
    }
    if (token === '--cursor') {
      cursor = readFlagValue(args, i, '--cursor');
      i += 1;
      continue;
    }
    if (token.startsWith('--cursor=')) {
      cursor = token.slice('--cursor='.length);
      continue;
    }
    if (token === '--format') {
      const val = readFlagValue(args, i, '--format').toLowerCase();
      if (val !== 'table' && val !== 'json' && val !== 'jsonl') {
        throw new CliError('USAGE_ERROR', "Flag --format must be 'table', 'json', or 'jsonl'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      format = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--format=')) {
      const val = token.slice('--format='.length).toLowerCase();
      if (val !== 'table' && val !== 'json' && val !== 'jsonl') {
        throw new CliError('USAGE_ERROR', "Flag --format must be 'table', 'json', or 'jsonl'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      format = val;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for ls.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length > 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa ls [path]', { exitCode: EXIT_CODES.USAGE });
  }

  const rawPath = positionals[0] ?? '/';
  const { pool, path: virtualPath } = await resolveRemoteTarget(ctx, rawPath);

  const params = new URLSearchParams({
    poolId: String(pool.id),
    path: virtualPath,
    recursive: recursive ? 'true' : 'false',
    limit: String(limit),
  });
  if (cursor) {
    params.set('afterPath', cursor);
  }

  const res = await ctx.transport.requestJson<FindResponse>(`/api/items/find?${params.toString()}`);
  let items = res.items ?? [];

  if (items.length === 0 && virtualPath !== '/' && !cursor) {
    const itemStat = await statOptional(ctx, pool.id, virtualPath);
    if (!itemStat) {
      throw new CliError('NOT_FOUND', `Path '${virtualPath}' not found in pool '${pool.slug}'.`, {
        exitCode: EXIT_CODES.NOT_FOUND,
      });
    }
    if (itemStat.kind === 'file') {
      items = [
        {
          kind: 'file',
          id: itemStat.item.id,
          poolId: itemStat.item.poolId,
          virtualPath: itemStat.item.virtualPath,
          name: itemStat.item.name,
          sizeBytes: itemStat.item.sizeBytes,
          mimeType: itemStat.item.mimeType,
          hash: itemStat.item.hash,
          accountId: itemStat.item.accountId,
          updatedAt: itemStat.item.updatedAt,
        },
      ];
    }
  }

  const labeledItems = items.map(withHashAlgorithm);
  if (format === 'jsonl') {
    emitJsonl(ctx, labeledItems);
    return;
  }

  const payload = {
    poolId: pool.id,
    poolSlug: pool.slug,
    path: virtualPath,
    recursive,
    items: labeledItems,
    nextCursor: res.nextCursor,
    hasMore: res.hasMore,
  };

  if (ctx.flags.json || format === 'json') {
    emitSuccess(ctx, payload, undefined, { forceJson: format === 'json' });
    return;
  }

  const table = renderTable(
    items.map((item) => ({ ...item })),
    [
      { key: 'kind', header: 'TYPE', format: (r) => (r.kind === 'folder' ? 'dir' : 'file') },
      {
        key: 'name',
        header: recursive ? 'PATH' : 'NAME',
        format: (r) => (recursive ? r.virtualPath : r.name),
      },
      {
        key: 'sizeBytes',
        header: 'SIZE',
        align: 'right',
        format: (r) => (r.kind === 'file' && r.sizeBytes !== null ? formatBytes(r.sizeBytes) : '-'),
      },
      {
        key: 'accountId',
        header: 'ACCOUNT',
        format: (r) => formatAccountCell(r.accountId, ctx.flags.showEmails),
      },
      {
        key: 'updatedAt',
        header: 'UPDATED',
        format: (r) => formatTimestamp(r.updatedAt),
      },
    ],
    { emptyMessage: `(${pool.slug}:${virtualPath} is empty)` }
  );

  const footer = res.hasMore && res.nextCursor ? `\nMore items available. Next cursor: ${res.nextCursor}` : '';
  emitSuccess(ctx, payload, `${table}${footer}`);
}

export async function handleStat(ctx: CliContext, args: string[]): Promise<void> {
  let driveFolders = false;
  const positionals: string[] = [];
  for (const token of args) {
    if (token === '--drive-folders') {
      driveFolders = true;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for stat.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa stat <path> [--drive-folders]', { exitCode: EXIT_CODES.USAGE });
  }

  const { pool, path: virtualPath } = await resolveRemoteTarget(ctx, positionals[0]);
  const params = new URLSearchParams({ poolId: String(pool.id), path: virtualPath, summary: 'true' });
  if (driveFolders) params.set('includeDriveFolders', 'true');
  const statRes = await ctx.transport.requestJson<StatResponse>(`/api/items/stat?${params}`);
  if (driveFolders && statRes.kind === 'file') {
    throw new CliError('USAGE_ERROR', '--drive-folders requires a folder.', { exitCode: EXIT_CODES.USAGE });
  }
  const payload = {
    kind: statRes.kind,
    poolId: pool.id,
    poolSlug: pool.slug,
    item: statRes.kind === 'file'
      ? withHashAlgorithm(statRes.item)
      : statRes.item,
  };

  let lines: string[];
  if (statRes.kind === 'file') {
    const f = statRes.item;
    lines = [
      `Kind:        file`,
      `Pool:        ${pool.slug} (id=${pool.id})`,
      `Path:        ${f.virtualPath}`,
      `Name:        ${f.name}`,
      `ID:          ${f.id}`,
      `Size:        ${formatBytes(f.sizeBytes)} (${f.sizeBytes} bytes)`,
      `MIME Type:   ${f.mimeType}`,
      `Hash:        ${f.hash ?? '-'}${f.hash ? ` (${detectHashAlgorithm(f.hash) ?? 'unknown algorithm'})` : ''}`,
      `Account:     ${formatAccountCell(f.accountId, ctx.flags.showEmails)}`,
      `Drive ID:    ${f.driveFileId}`,
      `Created:     ${formatTimestamp(f.createdAt)}`,
      `Updated:     ${formatTimestamp(f.updatedAt)}`,
    ];
  } else {
    const d = statRes.item;
    lines = [
      `Kind:        folder`,
      `Pool:        ${pool.slug} (id=${pool.id})`,
      `Path:        ${d.virtualPath}`,
      `Name:        ${d.name}`,
      `ID:          ${d.id ?? '-'}`,
      `Parent ID:   ${d.parentFolderId ?? '-'}`,
      `Created:     ${formatTimestamp(d.createdAt)}`,
      `Updated:     ${formatTimestamp(d.updatedAt)}`,
    ];
    const summary = d.summary;
    if (summary) {
      lines.push(
        `Files:       ${summary.fileCount} active, recursive`,
        `Folders:     ${summary.folderCount} recursive, ${summary.directSubfolderCount} direct`,
        `Size:        ${formatBytes(summary.totalBytes)} (${summary.totalBytes} bytes)`,
        `Largest:     ${summary.largestFileSizeBytes === null ? 'none' : `${formatBytes(summary.largestFileSizeBytes)} (${summary.largestFileSizeBytes} bytes)`}`,
        `Over limit:  ${summary.exceedsCeilingCount} files above ${formatBytes(summary.ceilingSizeBytes)}`,
        `Accounts:    ${summary.accounts.length} hold files`,
      );
    }
    if (driveFolders) {
      const mappings = d.driveFolders ?? [];
      if (mappings.length === 0) lines.push('Drive IDs:   none');
      else lines.push('Drive IDs:', renderTable(mappings.map((mapping) => ({
        ...mapping,
        email: ctx.flags.showEmails ? mapping.email : maskEmail(mapping.email),
      })), [
        { key: 'accountId', header: 'REF', format: (r) => toAccountRef(r.accountId) },
        { key: 'email', header: 'EMAIL' },
        { key: 'driveFolderId', header: 'DRIVE FOLDER ID' },
        { key: 'rootFolderId', header: 'ROOT FOLDER ID' },
      ]));
    }
  }

  emitSuccess(ctx, payload, lines.join('\n'));
}

export async function handleFind(ctx: CliContext, args: string[]): Promise<void> {
  let glob: string | undefined;
  let scopePath = '/';
  let accountSelector: string | undefined;
  let limit = 100;
  let cursor: string | undefined;
  let recursive = true;
  let format: 'table' | 'json' | 'jsonl' = 'table';
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--account') {
      const value = readFlagValue(args, i, '--account').trim();
      if (!value) {
        throw new CliError('USAGE_ERROR', 'Flag --account requires a non-empty value.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      accountSelector = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--account=')) {
      const value = token.slice('--account='.length).trim();
      if (!value) {
        throw new CliError('USAGE_ERROR', 'Flag --account requires a non-empty value.', {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      accountSelector = value;
      continue;
    }
    if (token === '--glob') {
      glob = readFlagValue(args, i, '--glob');
      i += 1;
      continue;
    }
    if (token.startsWith('--glob=')) {
      glob = token.slice('--glob='.length);
      continue;
    }
    if (token === '--path') {
      scopePath = readFlagValue(args, i, '--path');
      i += 1;
      continue;
    }
    if (token.startsWith('--path=')) {
      scopePath = token.slice('--path='.length);
      continue;
    }
    if (token === '--limit') {
      limit = parseBoundedInt(readFlagValue(args, i, '--limit'), '--limit', { max: 1000 });
      i += 1;
      continue;
    }
    if (token.startsWith('--limit=')) {
      limit = parseBoundedInt(token.slice('--limit='.length), '--limit', { max: 1000 });
      continue;
    }
    if (token === '--cursor') {
      cursor = readFlagValue(args, i, '--cursor');
      i += 1;
      continue;
    }
    if (token.startsWith('--cursor=')) {
      cursor = token.slice('--cursor='.length);
      continue;
    }
    if (token === '--no-recursive') {
      recursive = false;
      continue;
    }
    if (token === '--format') {
      const val = readFlagValue(args, i, '--format').toLowerCase();
      if (val !== 'table' && val !== 'json' && val !== 'jsonl') {
        throw new CliError('USAGE_ERROR', "Flag --format must be 'table', 'json', or 'jsonl'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      format = val;
      i += 1;
      continue;
    }
    if (token.startsWith('--format=')) {
      const val = token.slice('--format='.length).toLowerCase();
      if (val !== 'table' && val !== 'json' && val !== 'jsonl') {
        throw new CliError('USAGE_ERROR', "Flag --format must be 'table', 'json', or 'jsonl'.", {
          exitCode: EXIT_CODES.USAGE,
        });
      }
      format = val;
      continue;
    }
    if (token.startsWith('-')) {
      throw new CliError('USAGE_ERROR', `Unknown flag '${token}' for find.`, {
        exitCode: EXIT_CODES.USAGE,
      });
    }
    positionals.push(token);
  }

  if (positionals.length > 1) {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa find [query] [--glob <pattern>]', {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const query = positionals[0] ?? '';
  const resolvedAccount = accountSelector ? await resolveAccountArg(ctx, accountSelector) : null;
  const parsedScope = parseRemoteSelector(scopePath);
  const hasExplicitPool = Boolean(parsedScope.isRemote && parsedScope.pool) || Boolean(ctx.flags.pool?.trim());
  const { pool, path: virtualPath } =
    resolvedAccount && !hasExplicitPool
      ? await resolveRemoteTarget(ctx, scopePath, { explicitPool: String(resolvedAccount.poolId) })
      : await resolveRemoteTarget(ctx, scopePath);

  if (resolvedAccount && resolvedAccount.poolId !== pool.id) {
    throw new CliError(
      'VALIDATION_ERROR',
      `Account ${resolvedAccount.accountRef} belongs to pool ${resolvedAccount.poolId}, not pool '${pool.slug}' (${pool.id}).`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }

  const params = new URLSearchParams({
    poolId: String(pool.id),
    path: virtualPath,
    recursive: recursive ? 'true' : 'false',
    limit: String(limit),
  });
  if (query) params.set('q', query);
  if (glob) params.set('glob', glob);
  if (resolvedAccount) params.set('accountId', resolvedAccount.accountId);
  if (cursor) params.set('afterPath', cursor);

  const res = await ctx.transport.requestJson<FindResponse>(`/api/items/find?${params.toString()}`);
  const items = (res.items ?? []).map(withHashAlgorithm);

  if (format === 'jsonl') {
    emitJsonl(ctx, items);
    return;
  }

  const payload = {
    poolId: pool.id,
    poolSlug: pool.slug,
    ...(resolvedAccount
      ? { accountId: resolvedAccount.accountId, accountRef: resolvedAccount.accountRef }
      : {}),
    query: query || null,
    glob: glob ?? null,
    path: virtualPath,
    items,
    nextCursor: res.nextCursor,
    hasMore: res.hasMore,
  };

  if (ctx.flags.json || format === 'json') {
    emitSuccess(ctx, payload, undefined, { forceJson: format === 'json' });
    return;
  }

  const table = renderTable(
    items.map((item) => ({ ...item })),
    [
      { key: 'kind', header: 'TYPE', format: (r) => (r.kind === 'folder' ? 'dir' : 'file') },
      { key: 'virtualPath', header: 'PATH' },
      {
        key: 'sizeBytes',
        header: 'SIZE',
        align: 'right',
        format: (r) => (r.kind === 'file' && r.sizeBytes !== null ? formatBytes(r.sizeBytes) : '-'),
      },
      {
        key: 'accountId',
        header: 'ACCOUNT',
        format: (r) => formatAccountCell(r.accountId, ctx.flags.showEmails),
      },
    ],
    { emptyMessage: 'No matching items found.' }
  );

  const footer = res.hasMore && res.nextCursor ? `\nMore items available. Next cursor: ${res.nextCursor}` : '';
  emitSuccess(ctx, payload, `${table}${footer}`);
}
