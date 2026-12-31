import type { CliContext } from '../context.js';
import { CliError, EXIT_CODES } from './errors.js';

export interface FolderSummaryAccount {
  accountId: string;
  fileCount: number;
  totalBytes: number;
}

export interface FolderSummary {
  fileCount: number;
  folderCount: number;
  directSubfolderCount: number;
  totalBytes: number;
  largestFileSizeBytes: number | null;
  ceilingSizeBytes: number;
  exceedsCeilingCount: number;
  accounts: FolderSummaryAccount[];
}

export interface DriveFolderMapping {
  accountId: string;
  email: string;
  driveFolderId: string;
  rootFolderId: string;
}

export interface FolderStatDetails {
  summary?: FolderSummary;
  driveFolders?: DriveFolderMapping[];
}

export interface FindItem {
  kind: 'folder' | 'file';
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number | null;
  mimeType: string | null;
  hash: string | null;
  accountId: string | null;
  updatedAt: number;
}

export interface FindResponse {
  poolId: number;
  path: string;
  items: FindItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface StatFileItem {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  driveFileId: string;
  folderId: string | null;
  isTrashed: boolean;
  trashedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StatFolderItem extends FolderStatDetails {
  id: string | null;
  poolId: number;
  virtualPath: string;
  name: string;
  parentFolderId: string | null;
  createdAt: number | null;
  updatedAt: number | null;
}

export type StatResponse =
  | { kind: 'file'; item: StatFileItem }
  | { kind: 'folder'; item: StatFolderItem };

export async function statRequired(
  ctx: CliContext,
  poolId: number,
  virtualPath: string
): Promise<StatResponse> {
  return ctx.transport.requestJson<StatResponse>(
    `/api/items/stat?poolId=${poolId}&path=${encodeURIComponent(virtualPath)}`
  );
}

export async function statOptional(
  ctx: CliContext,
  poolId: number,
  virtualPath: string
): Promise<StatResponse | null> {
  try {
    return await statRequired(ctx, poolId, virtualPath);
  } catch (err) {
    if (err instanceof CliError && err.exitCode === EXIT_CODES.NOT_FOUND) {
      return null;
    }
    throw err;
  }
}

export async function listFolderDescendants(
  ctx: CliContext,
  poolId: number,
  folderPath: string,
  options?: { kind?: 'file' | 'folder' | 'all'; limit?: number }
): Promise<FindItem[]> {
  const kindFilter = options?.kind ?? 'all';
  const pageLimit = options?.limit ?? 1000;
  const results: FindItem[] = [];
  let cursor: string | undefined;

  while (true) {
    const params = new URLSearchParams({
      poolId: String(poolId),
      path: folderPath,
      recursive: 'true',
      limit: String(pageLimit),
    });
    if (cursor) {
      params.set('afterPath', cursor);
    }

    const page = await ctx.transport.requestJson<FindResponse>(
      `/api/items/find?${params.toString()}`
    );
    for (const item of page.items ?? []) {
      if (kindFilter === 'all' || item.kind === kindFilter) {
        results.push(item);
      }
    }
    if (!page.hasMore || !page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }

  return results;
}
