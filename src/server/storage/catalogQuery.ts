import { buildDirectoryPrefixBounds, chunkArray, sqlite } from '../db/index.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { MAX_SINGLE_FILE_BYTES } from '../../shared/storageLimits.js';

export interface ActiveFileDownloadCandidate {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
}

export interface DupeFileRow {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  folderId: string | null;
  updatedAt: number;
}

export interface DuplicateGroup {
  key: string;
  hash: string | null;
  name: string | null;
  sizeBytes: number;
  count: number;
  wastedBytes: number;
  files: DupeFileRow[];
}

export interface DuplicateFilesReport {
  by: 'hash' | 'name-size';
  poolId: number | null;
  groupCount: number;
  duplicateFileCount: number;
  wastedBytes: number;
  groups: DuplicateGroup[];
}

export interface FileMetaRow {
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

export interface FolderStatRow {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  parentFolderId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RootFolderStatRow {
  id: null;
  poolId: number;
  virtualPath: '/';
  name: '/';
  parentFolderId: null;
  createdAt: null;
  updatedAt: null;
}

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

export interface StatCatalogOptions {
  summary?: boolean;
  includeDriveFolders?: boolean;
}

export interface FolderStatDetails {
  summary?: FolderSummary;
  driveFolders?: DriveFolderMapping[];
}

export type StatCatalogResult =
  | { kind: 'file'; item: FileMetaRow }
  | { kind: 'folder'; item: (FolderStatRow | RootFolderStatRow) & FolderStatDetails };

export interface FindCatalogOptions {
  poolId: number;
  q: string;
  glob: string;
  accountId: string;
  normPath: string;
  targetFolderId: string | null;
  recursive: boolean;
  afterPath: string;
  limit: number;
}

export interface FindCatalogItem {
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

export interface FindCatalogResult {
  poolId: number;
  path: string;
  accountId?: string;
  items: FindCatalogItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface AccountQuotaRow {
  id: string;
  email: string;
  poolId: number;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  syncState: string;
}

interface RawFileMetaRow extends Omit<FileMetaRow, 'isTrashed'> {
  isTrashed: number;
}

interface FolderFindRow {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  updatedAt: number;
}

interface FileFindRow {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  updatedAt: number;
}

function compileGlobRegex(pattern: string): RegExp {
  let regexBody = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        regexBody += '.*';
        while (pattern[i + 1] === '*') {
          i += 1;
        }
      } else {
        regexBody += '[^/]*';
      }
    } else if (ch === '?') {
      regexBody += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexBody += `\\${ch}`;
    } else {
      regexBody += ch;
    }
  }
  return new RegExp(`^${regexBody}$`, 'i');
}

export function findActiveFileDownloadCandidate(
  fileIdOrPath: string,
  poolId?: number
): ActiveFileDownloadCandidate | undefined {
  let candidate = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT id, name, size_bytes as sizeBytes, mime_type as mimeType, hash
             FROM files
             WHERE id = ? AND is_trashed = 0 AND pool_id = ?
             LIMIT 1`
          )
          .get(fileIdOrPath, poolId)
      : sqlite
          .prepare(
            `SELECT id, name, size_bytes as sizeBytes, mime_type as mimeType, hash
             FROM files
             WHERE id = ? AND is_trashed = 0
             LIMIT 1`
          )
          .get(fileIdOrPath)
  ) as ActiveFileDownloadCandidate | undefined;

  if (!candidate && fileIdOrPath.startsWith('/')) {
    const normalizedFilePath = normalizeVirtualPath(fileIdOrPath);
    candidate = (
      poolId !== undefined
        ? sqlite
            .prepare(
              `SELECT id, name, size_bytes as sizeBytes, mime_type as mimeType, hash
               FROM files
               WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0
               LIMIT 1`
            )
            .get(poolId, normalizedFilePath)
        : sqlite
            .prepare(
              `SELECT id, name, size_bytes as sizeBytes, mime_type as mimeType, hash
               FROM files
               WHERE virtual_path = ? AND is_trashed = 0
               LIMIT 1`
            )
            .get(normalizedFilePath)
    ) as ActiveFileDownloadCandidate | undefined;
  }

  return candidate;
}

export function findDuplicateFiles(options: {
  by: 'hash' | 'name-size';
  poolId?: number;
}): DuplicateFilesReport {
  const { by, poolId } = options;
  const poolClause = poolId !== undefined ? 'AND pool_id = ?' : '';
  const poolParams = poolId !== undefined ? [poolId] : [];
  const groups: DuplicateGroup[] = [];

  if (by === 'hash') {
    const dupeHashes = (
      poolId !== undefined
        ? sqlite
            .prepare(
              `SELECT hash, COUNT(*) as cnt
               FROM files
               WHERE pool_id = ? AND is_trashed = 0 AND hash IS NOT NULL AND hash != ''
               GROUP BY hash
               HAVING COUNT(*) > 1
               ORDER BY SUM(size_bytes) DESC, hash ASC`
            )
            .all(poolId)
        : sqlite
            .prepare(
              `SELECT hash, COUNT(*) as cnt
               FROM files
               WHERE is_trashed = 0 AND hash IS NOT NULL AND hash != ''
               GROUP BY hash
               HAVING COUNT(*) > 1
               ORDER BY SUM(size_bytes) DESC, hash ASC`
            )
            .all()
    ) as Array<{ hash: string; cnt: number }>;

    const membersStmt =
      poolId !== undefined
        ? sqlite.prepare(
            `SELECT
               id,
               pool_id as poolId,
               virtual_path as virtualPath,
               name,
               size_bytes as sizeBytes,
               mime_type as mimeType,
               hash,
               account_id as accountId,
               folder_id as folderId,
               updated_at as updatedAt
             FROM files
             WHERE pool_id = ? AND is_trashed = 0 AND hash = ?`
          )
        : sqlite.prepare(
            `SELECT
               id,
               pool_id as poolId,
               virtual_path as virtualPath,
               name,
               size_bytes as sizeBytes,
               mime_type as mimeType,
               hash,
               account_id as accountId,
               folder_id as folderId,
               updated_at as updatedAt
             FROM files
             WHERE is_trashed = 0 AND hash = ?`
          );

    for (const row of dupeHashes) {
      const members = (
        poolId !== undefined ? membersStmt.all(poolId, row.hash) : membersStmt.all(row.hash)
      ) as DupeFileRow[];
      members.sort((a, b) =>
        a.poolId !== b.poolId ? a.poolId - b.poolId : a.virtualPath.localeCompare(b.virtualPath)
      );
      const sizeBytes = members[0]?.sizeBytes ?? 0;
      const wastedBytes = Math.max(0, (members.length - 1) * sizeBytes);
      groups.push({
        key: row.hash,
        hash: row.hash,
        name: null,
        sizeBytes,
        count: members.length,
        wastedBytes,
        files: members,
      });
    }
  } else {
    const dupeKeys = sqlite
      .prepare(
        `SELECT name, size_bytes as sizeBytes, COUNT(*) as cnt
         FROM files
         WHERE is_trashed = 0 ${poolClause}
         GROUP BY name, size_bytes
         HAVING COUNT(*) > 1
         ORDER BY (COUNT(*) - 1) * size_bytes DESC, name ASC`
      )
      .all(...poolParams) as Array<{ name: string; sizeBytes: number; cnt: number }>;

    const membersStmt = sqlite.prepare(
      `SELECT
         id,
         pool_id as poolId,
         virtual_path as virtualPath,
         name,
         size_bytes as sizeBytes,
         mime_type as mimeType,
         hash,
         account_id as accountId,
         folder_id as folderId,
         updated_at as updatedAt
       FROM files
       WHERE is_trashed = 0 AND name = ? AND size_bytes = ? ${poolClause}
       ORDER BY pool_id ASC, virtual_path ASC`
    );

    for (const row of dupeKeys) {
      const members = membersStmt.all(row.name, row.sizeBytes, ...poolParams) as DupeFileRow[];
      const wastedBytes = Math.max(0, (members.length - 1) * row.sizeBytes);
      groups.push({
        key: `${row.name}:${row.sizeBytes}`,
        hash: null,
        name: row.name,
        sizeBytes: row.sizeBytes,
        count: members.length,
        wastedBytes,
        files: members,
      });
    }
  }

  const duplicateFileCount = groups.reduce((acc, g) => acc + g.count, 0);
  const wastedBytes = groups.reduce((acc, g) => acc + g.wastedBytes, 0);

  return {
    by,
    poolId: poolId ?? null,
    groupCount: groups.length,
    duplicateFileCount,
    wastedBytes,
    groups,
  };
}

export function getFileMetaById(fileId: string, poolId?: number): FileMetaRow | undefined {
  const row = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT
               id,
               pool_id as poolId,
               virtual_path as virtualPath,
               name,
               size_bytes as sizeBytes,
               mime_type as mimeType,
               hash,
               account_id as accountId,
               drive_file_id as driveFileId,
               folder_id as folderId,
               is_trashed as isTrashed,
               trashed_at as trashedAt,
               created_at as createdAt,
               updated_at as updatedAt
             FROM files
             WHERE id = ? AND pool_id = ?
             LIMIT 1`
          )
          .get(fileId, poolId)
      : sqlite
          .prepare(
            `SELECT
               id,
               pool_id as poolId,
               virtual_path as virtualPath,
               name,
               size_bytes as sizeBytes,
               mime_type as mimeType,
               hash,
               account_id as accountId,
               drive_file_id as driveFileId,
               folder_id as folderId,
               is_trashed as isTrashed,
               trashed_at as trashedAt,
               created_at as createdAt,
               updated_at as updatedAt
             FROM files
             WHERE id = ?
             LIMIT 1`
          )
          .get(fileId)
  ) as RawFileMetaRow | undefined;

  if (!row) {
    return undefined;
  }

  return {
    ...row,
    isTrashed: Boolean(row.isTrashed),
  };
}

function readFolderSummary(poolId: number, normPath: string, folderId: string | null): FolderSummary {
  const bounds = buildDirectoryPrefixBounds(normPath);
  const aggregates = sqlite.prepare(`
    SELECT account_id AS accountId, COUNT(*) AS fileCount, SUM(size_bytes) AS totalBytes,
           MAX(size_bytes) AS largestFileSizeBytes,
           SUM(CASE WHEN size_bytes > @ceiling THEN 1 ELSE 0 END) AS exceedsCeilingCount
    FROM files
    WHERE pool_id = @poolId AND is_trashed = 0 AND virtual_path >= @lower AND virtual_path < @upper
    GROUP BY account_id ORDER BY totalBytes DESC, account_id ASC
  `).all({ poolId, ...bounds, ceiling: MAX_SINGLE_FILE_BYTES }) as Array<FolderSummaryAccount & {
    largestFileSizeBytes: number;
    exceedsCeilingCount: number;
  }>;
  const folderCount = sqlite.prepare(`
    SELECT COUNT(*) FROM folders
    WHERE pool_id = @poolId AND virtual_path >= @lower AND virtual_path < @upper AND virtual_path != @path
  `).pluck().get({ poolId, ...bounds, path: normPath }) as number;
  const directSubfolderCount = sqlite.prepare(`
    SELECT COUNT(*) FROM folders WHERE pool_id = ? AND parent_folder_id IS ?
  `).pluck().get(poolId, folderId) as number;
  const summary: FolderSummary = {
    fileCount: 0, folderCount, directSubfolderCount, totalBytes: 0,
    largestFileSizeBytes: null, ceilingSizeBytes: MAX_SINGLE_FILE_BYTES,
    exceedsCeilingCount: 0, accounts: [],
  };
  for (const row of aggregates) {
    summary.fileCount += row.fileCount;
    summary.totalBytes += row.totalBytes;
    summary.exceedsCeilingCount += row.exceedsCeilingCount;
    summary.largestFileSizeBytes = Math.max(summary.largestFileSizeBytes ?? 0, row.largestFileSizeBytes);
    summary.accounts.push({ accountId: row.accountId, fileCount: row.fileCount, totalBytes: row.totalBytes });
  }
  return summary;
}

function readFolderMappings(poolId: number, normPath: string): DriveFolderMapping[] {
  if (normPath === '/') {
    return sqlite.prepare(`
      SELECT id AS accountId, email, root_folder_id AS rootFolderId, root_folder_id AS driveFolderId
      FROM accounts WHERE pool_id = ? AND root_folder_id IS NOT NULL AND root_folder_id != ''
      ORDER BY id ASC
    `).all(poolId) as DriveFolderMapping[];
  }
  return sqlite.prepare(`
    SELECT a.id AS accountId, a.email, a.root_folder_id AS rootFolderId, p.drive_folder_id AS driveFolderId
    FROM accounts a JOIN drive_folder_paths p
      ON p.account_id = a.id AND p.root_folder_id = a.root_folder_id AND p.virtual_path = @path
    WHERE a.pool_id = @poolId ORDER BY a.id ASC, p.drive_folder_id ASC
  `).all({ poolId, path: normPath }) as DriveFolderMapping[];
}

export function statCatalogPath(
  poolId: number, normPath: string, options: StatCatalogOptions = {}
): StatCatalogResult | null {
  if (!options.summary && !options.includeDriveFolders) return readCatalogPath(poolId, normPath);
  return sqlite.transaction(() => {
    const result = readCatalogPath(poolId, normPath);
    if (result?.kind !== 'folder') return result;
    if (options.summary) result.item.summary = readFolderSummary(poolId, normPath, result.item.id);
    if (options.includeDriveFolders) result.item.driveFolders = readFolderMappings(poolId, normPath);
    return result;
  })();
}

function readCatalogPath(poolId: number, normPath: string): StatCatalogResult | null {
  if (normPath === '/') {
    return {
      kind: 'folder',
      item: {
        id: null,
        poolId,
        virtualPath: '/',
        name: '/',
        parentFolderId: null,
        createdAt: null,
        updatedAt: null,
      },
    };
  }

  const fileRow = sqlite
    .prepare(
      `SELECT
         id,
         pool_id as poolId,
         virtual_path as virtualPath,
         name,
         size_bytes as sizeBytes,
         mime_type as mimeType,
         hash,
         account_id as accountId,
         drive_file_id as driveFileId,
         folder_id as folderId,
         is_trashed as isTrashed,
         trashed_at as trashedAt,
         created_at as createdAt,
         updated_at as updatedAt
       FROM files
       WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0
       LIMIT 1`
    )
    .get(poolId, normPath) as RawFileMetaRow | undefined;

  if (fileRow) {
    return {
      kind: 'file',
      item: {
        ...fileRow,
        isTrashed: Boolean(fileRow.isTrashed),
      },
    };
  }

  const folderRow = sqlite
    .prepare(
      `SELECT
         id,
         pool_id as poolId,
         virtual_path as virtualPath,
         name,
         parent_folder_id as parentFolderId,
         created_at as createdAt,
         updated_at as updatedAt
       FROM folders
       WHERE pool_id = ? AND virtual_path = ?
       LIMIT 1`
    )
    .get(poolId, normPath) as FolderStatRow | undefined;

  if (folderRow) {
    return {
      kind: 'folder',
      item: folderRow,
    };
  }

  return null;
}

export function findCatalogItems(options: FindCatalogOptions): FindCatalogResult {
  const { poolId, q, glob, accountId, normPath, targetFolderId, recursive, afterPath, limit } = options;

  const globRegex = glob ? compileGlobRegex(glob) : null;
  const qLower = q.toLowerCase();

  const matchesFilter = (name: string, virtualPath: string): boolean => {
    if (qLower) {
      if (!name.toLowerCase().includes(qLower) && !virtualPath.toLowerCase().includes(qLower)) {
        return false;
      }
    }
    if (globRegex) {
      if (!globRegex.test(name) && !globRegex.test(virtualPath)) {
        return false;
      }
    }
    return true;
  };

  const hasTextFilter = Boolean(qLower || globRegex);
  const sqlLimit = hasTextFilter ? null : limit + 1;
  const limitClause = sqlLimit !== null ? ' LIMIT ?' : '';

  let folderStmt: ReturnType<typeof sqlite.prepare<unknown[], FolderFindRow>> | null = null;
  let folderParams: unknown[] = [];
  let fileStmt: ReturnType<typeof sqlite.prepare<unknown[], FileFindRow>>;
  let fileParams: unknown[];

  if (!recursive) {
    if (!accountId) {
      folderStmt = sqlite.prepare<unknown[], FolderFindRow>(
        `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, updated_at as updatedAt
         FROM folders
         WHERE pool_id = ? AND ${targetFolderId === null ? 'parent_folder_id IS NULL' : 'parent_folder_id = ?'}
           ${afterPath ? 'AND virtual_path > ?' : ''}
         ORDER BY virtual_path ASC${limitClause}`
      );
      folderParams = [
        poolId,
        ...(targetFolderId !== null ? [targetFolderId] : []),
        ...(afterPath ? [afterPath] : []),
        ...(sqlLimit !== null ? [sqlLimit] : []),
      ];
    }

    // Use files_folder_idx for non-root listings; +pool_id stops SQLite from scanning
    // the entire pool via files_pool_trashed_path_idx to avoid a small sort.
    fileStmt = sqlite.prepare<unknown[], FileFindRow>(
      targetFolderId !== null
        ? `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType, hash, account_id as accountId, updated_at as updatedAt
           FROM files
           WHERE folder_id = ? AND +pool_id = ? AND is_trashed = 0
             ${accountId ? 'AND account_id = ?' : ''}
             ${afterPath ? 'AND virtual_path > ?' : ''}
           ORDER BY virtual_path ASC${limitClause}`
        : `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType, hash, account_id as accountId, updated_at as updatedAt
           FROM files
           WHERE pool_id = ? AND is_trashed = 0 AND folder_id IS NULL
             ${accountId ? 'AND account_id = ?' : ''}
             ${afterPath ? 'AND virtual_path > ?' : ''}
           ORDER BY virtual_path ASC${limitClause}`
    );
    fileParams =
      targetFolderId !== null
        ? [
            targetFolderId,
            poolId,
            ...(accountId ? [accountId] : []),
            ...(afterPath ? [afterPath] : []),
            ...(sqlLimit !== null ? [sqlLimit] : []),
          ]
        : [
            poolId,
            ...(accountId ? [accountId] : []),
            ...(afterPath ? [afterPath] : []),
            ...(sqlLimit !== null ? [sqlLimit] : []),
          ];
  } else if (normPath !== '/') {
    const { lower, upper } = buildDirectoryPrefixBounds(normPath);
    const effectiveLower = afterPath && afterPath > lower ? afterPath : lower;
    const cmp = afterPath && afterPath >= lower ? '>' : '>=';

    if (!accountId) {
      folderStmt = sqlite.prepare<unknown[], FolderFindRow>(
        `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, updated_at as updatedAt
         FROM folders
         WHERE pool_id = ? AND virtual_path ${cmp} ? AND virtual_path < ?
         ORDER BY virtual_path ASC${limitClause}`
      );
      folderParams = [poolId, effectiveLower, upper, ...(sqlLimit !== null ? [sqlLimit] : [])];
    }

    fileStmt = sqlite.prepare<unknown[], FileFindRow>(
      `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType, hash, account_id as accountId, updated_at as updatedAt
       FROM files
       WHERE pool_id = ? AND is_trashed = 0 ${accountId ? 'AND account_id = ?' : ''} AND virtual_path ${cmp} ? AND virtual_path < ?
       ORDER BY virtual_path ASC${limitClause}`
    );
    fileParams = [
      poolId,
      ...(accountId ? [accountId] : []),
      effectiveLower,
      upper,
      ...(sqlLimit !== null ? [sqlLimit] : []),
    ];
  } else {
    if (!accountId) {
      folderStmt = sqlite.prepare<unknown[], FolderFindRow>(
        `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, updated_at as updatedAt
         FROM folders
         WHERE pool_id = ? ${afterPath ? 'AND virtual_path > ?' : ''}
         ORDER BY virtual_path ASC${limitClause}`
      );
      folderParams = [poolId, ...(afterPath ? [afterPath] : []), ...(sqlLimit !== null ? [sqlLimit] : [])];
    }

    fileStmt = sqlite.prepare<unknown[], FileFindRow>(
      `SELECT id, pool_id as poolId, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType, hash, account_id as accountId, updated_at as updatedAt
       FROM files
       WHERE pool_id = ? AND is_trashed = 0 ${accountId ? 'AND account_id = ?' : ''} ${afterPath ? 'AND virtual_path > ?' : ''}
       ORDER BY virtual_path ASC${limitClause}`
    );
    fileParams = [
      poolId,
      ...(accountId ? [accountId] : []),
      ...(afterPath ? [afterPath] : []),
      ...(sqlLimit !== null ? [sqlLimit] : []),
    ];
  }

  const merged: FindCatalogItem[] = [];
  const maxCollect = limit + 1;

  if (folderStmt) {
    let folderMatches = 0;
    for (const raw of folderStmt.iterate(...folderParams)) {
      const f = raw as FolderFindRow;
      if (matchesFilter(f.name, f.virtualPath)) {
        merged.push({
          kind: 'folder',
          id: f.id,
          poolId: f.poolId,
          virtualPath: f.virtualPath,
          name: f.name,
          sizeBytes: null,
          mimeType: null,
          hash: null,
          accountId: null,
          updatedAt: f.updatedAt,
        });
        folderMatches += 1;
        if (folderMatches >= maxCollect) break;
      }
    }
  }

  let fileMatches = 0;
  for (const raw of fileStmt.iterate(...fileParams)) {
    const f = raw as FileFindRow;
    if (matchesFilter(f.name, f.virtualPath)) {
      merged.push({
        kind: 'file',
        id: f.id,
        poolId: f.poolId,
        virtualPath: f.virtualPath,
        name: f.name,
        sizeBytes: f.sizeBytes,
        mimeType: f.mimeType,
        hash: f.hash,
        accountId: f.accountId,
        updatedAt: f.updatedAt,
      });
      fileMatches += 1;
      if (fileMatches >= maxCollect) break;
    }
  }

  merged.sort((a, b) => {
    if (a.virtualPath < b.virtualPath) return -1;
    if (a.virtualPath > b.virtualPath) return 1;
    return a.kind === b.kind ? 0 : a.kind === 'folder' ? -1 : 1;
  });

  const hasMore = merged.length > limit;
  const items = hasMore ? merged.slice(0, limit) : merged;
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].virtualPath : null;

  return {
    poolId,
    path: normPath,
    ...(accountId ? { accountId } : {}),
    items,
    nextCursor,
    hasMore,
  };
}

export function createLocalFolderIfAbsent(
  poolId: number,
  normalizedPath: string,
  ensureFolderPath: (virtualPath: string, poolId: number) => void
): 'created' | 'folder_exists' | 'file_exists' {
  return sqlite
    .transaction(() => {
      const existing = sqlite
        .prepare('SELECT id FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1')
        .get(poolId, normalizedPath) as { id: string } | undefined;
      if (existing) {
        return 'folder_exists' as const;
      }
      const collidingFile = sqlite
        .prepare('SELECT id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1')
        .get(poolId, normalizedPath) as { id: string } | undefined;
      if (collidingFile) {
        return 'file_exists' as const;
      }
      ensureFolderPath(normalizedPath, poolId);
      return 'created' as const;
    })
    .immediate();
}

export function getFilePoolId(fileId: string): number | undefined {
  const row = sqlite.prepare('SELECT pool_id as poolId FROM files WHERE id = ? LIMIT 1').get(fileId) as
    | { poolId: number }
    | undefined;
  return row?.poolId;
}

export function hasSharePoolFile(fileIds: readonly string[]): boolean {
  for (const idChunk of chunkArray(fileIds, 400)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const shareRow = sqlite
      .prepare(
        `SELECT 1 FROM files f INNER JOIN pools p ON p.id = f.pool_id WHERE f.id IN (${placeholders}) AND p.is_share_pool = 1 LIMIT 1`
      )
      .get(...idChunk);
    if (shareRow) {
      return true;
    }
  }
  return false;
}

export function getAccountPoolId(accountId: string): number | undefined {
  const acc = sqlite.prepare('SELECT pool_id as poolId FROM accounts WHERE id = ? LIMIT 1').get(accountId) as
    | { poolId: number }
    | undefined;
  return acc?.poolId;
}

export function getAccountQuotaRow(accountId: string): AccountQuotaRow | undefined {
  return sqlite
    .prepare(
      `SELECT id, email, pool_id as poolId, quota_limit_bytes as quotaLimitBytes, quota_used_bytes as quotaUsedBytes, sync_state as syncState
       FROM accounts WHERE id = ? LIMIT 1`
    )
    .get(accountId) as AccountQuotaRow | undefined;
}

export function accountExists(accountId: string): boolean {
  return Boolean(sqlite.prepare('SELECT 1 FROM accounts WHERE id = ? LIMIT 1').get(accountId));
}
