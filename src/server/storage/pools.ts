import { randomUUID } from 'node:crypto';
import { deriveUniquePoolSlug } from '../../shared/poolSlug.js';
import { sqlite } from '../db/index.js';

export interface PoolListItem {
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

interface RawPoolListRow extends Omit<PoolListItem, 'isSharePool'> {
  isSharePool: number;
}

export type CreatePoolResult =
  | { conflict: true }
  | {
      conflict: false;
      id: number;
      name: string;
      slug: string;
      sortOrder: number;
      driveFolderName: string;
    };

export type UpdatePoolResult =
  | { status: 'not_found' }
  | { status: 'share_protected' }
  | { status: 'slug_conflict' }
  | {
      status: 'ok';
      id: number;
      name: string;
      slug: string;
      sortOrder: number;
      driveFolderName: string;
      isSharePool: boolean;
    };

export type DeletePoolResult =
  | { status: 'not_found' }
  | { status: 'share_protected' }
  | { status: 'last_pool' }
  | { status: 'has_accounts' }
  | { status: 'has_files' }
  | { status: 'deleted'; name: string };

export type ReorderPoolsResult =
  | { status: 'not_found'; error: string }
  | { status: 'share_protected'; error: string }
  | { status: 'validation'; error: string }
  | { status: 'ok'; pools: PoolListItem[] };

const LIST_POOLS_SQL = `SELECT
  p.id,
  p.name,
  p.slug,
  p.sort_order as sortOrder,
  p.drive_folder_name as driveFolderName,
  p.is_share_pool as isSharePool,
  COALESCE(acc.cnt, 0) as accountCount,
  COALESCE(fil.cnt, 0) as fileCount,
  COALESCE(fil.total_bytes, 0) as totalBytes
FROM pools p
LEFT JOIN (SELECT pool_id, COUNT(*) as cnt FROM accounts GROUP BY pool_id) acc ON acc.pool_id = p.id
LEFT JOIN (SELECT pool_id, COUNT(*) as cnt, SUM(size_bytes) as total_bytes FROM files WHERE is_trashed = 0 GROUP BY pool_id) fil ON fil.pool_id = p.id
ORDER BY p.is_share_pool ASC, p.sort_order ASC, p.id ASC`;

export function listPools(): PoolListItem[] {
  const rows = sqlite.prepare(LIST_POOLS_SQL).all() as RawPoolListRow[];
  return rows.map((row) => ({
    ...row,
    isSharePool: Boolean(row.isSharePool),
  }));
}

export function createPool(input: {
  name?: string;
  slug?: string;
  formatDriveFolderName: (poolId: number) => string;
}): CreatePoolResult {
  const { name, slug, formatDriveFolderName } = input;
  return sqlite
    .transaction(() => {
      if (slug !== undefined) {
        const existingSlug = sqlite
          .prepare('SELECT id FROM pools WHERE slug = ? LIMIT 1')
          .get(slug) as { id: number } | undefined;
        if (existingSlug) {
          return { conflict: true as const };
        }
      }

      const maxRow = sqlite
        .prepare('SELECT MAX(id) as maxId FROM pools WHERE is_share_pool = 0')
        .get() as { maxId: number | null } | undefined;
      let nextId = (maxRow?.maxId ?? 0) + 1;
      while (sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(nextId)) {
        nextId += 1;
      }
      const poolName = name || `Pool ${nextId}`;
      const driveFolderName = formatDriveFolderName(nextId);

      const resolvedSlug =
        slug ??
        deriveUniquePoolSlug(
          poolName,
          (
            sqlite
              .prepare('SELECT slug FROM pools WHERE slug IS NOT NULL')
              .all() as Array<{ slug: string }>
          ).map((row) => row.slug),
          nextId
        );

      const maxSortRow = sqlite
        .prepare('SELECT MAX(sort_order) as maxSort FROM pools WHERE is_share_pool = 0')
        .get() as { maxSort: number | null } | undefined;
      const sortOrder = (maxSortRow?.maxSort ?? 0) + 1;
      const hasExplicitMetadata = name !== undefined || slug !== undefined;
      const poolUid = hasExplicitMetadata ? randomUUID() : null;
      const metaUpdatedAt = hasExplicitMetadata ? Math.max(Date.now(), 1) : 0;

      sqlite
        .prepare(
          'INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, pool_uid, meta_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(nextId, poolName, resolvedSlug, sortOrder, driveFolderName, poolUid, metaUpdatedAt);

      return {
        conflict: false as const,
        id: nextId,
        name: poolName,
        slug: resolvedSlug,
        sortOrder,
        driveFolderName,
      };
    })
    .immediate();
}

export function updatePool(
  poolId: number,
  input: { name: string; slug?: string }
): UpdatePoolResult {
  const { name, slug } = input;
  return sqlite
    .transaction(() => {
      const existing = sqlite
        .prepare(
          'SELECT id, name, slug, sort_order as sortOrder, drive_folder_name as driveFolderName, is_share_pool as isSharePool, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = ?'
        )
        .get(poolId) as
        | {
            id: number;
            name: string;
            slug: string;
            sortOrder: number;
            driveFolderName: string;
            isSharePool: number;
            poolUid: string | null;
            metaUpdatedAt: number;
          }
        | undefined;

      if (!existing) {
        return { status: 'not_found' as const };
      }
      if (Boolean(existing.isSharePool)) {
        return { status: 'share_protected' as const };
      }

      const nextSlug = slug ?? existing.slug;
      const nextPoolUid = existing.poolUid ?? randomUUID();
      const nextMetaUpdatedAt = Math.max(Date.now(), existing.metaUpdatedAt + 1);
      if (slug !== undefined && slug !== existing.slug) {
        const conflict = sqlite
          .prepare('SELECT id FROM pools WHERE slug = ? AND id != ? LIMIT 1')
          .get(slug, poolId) as { id: number } | undefined;
        if (conflict) {
          return { status: 'slug_conflict' as const };
        }
        sqlite
          .prepare(
            'UPDATE pools SET name = ?, slug = ?, pool_uid = ?, meta_updated_at = ?, updated_at = unixepoch() WHERE id = ?'
          )
          .run(name, nextSlug, nextPoolUid, nextMetaUpdatedAt, poolId);
      } else {
        sqlite
          .prepare(
            'UPDATE pools SET name = ?, pool_uid = ?, meta_updated_at = ?, updated_at = unixepoch() WHERE id = ?'
          )
          .run(name, nextPoolUid, nextMetaUpdatedAt, poolId);
      }

      return {
        status: 'ok' as const,
        id: poolId,
        name,
        slug: nextSlug,
        sortOrder: existing.sortOrder,
        driveFolderName: existing.driveFolderName,
        isSharePool: Boolean(existing.isSharePool),
      };
    })
    .immediate();
}

export function deletePool(poolId: number): DeletePoolResult {
  return sqlite
    .transaction(() => {
      const existing = sqlite
        .prepare(
          'SELECT id, name, drive_folder_name as driveFolderName, is_share_pool as isSharePool FROM pools WHERE id = ?'
        )
        .get(poolId) as
        | { id: number; name: string; driveFolderName: string; isSharePool: number }
        | undefined;
      if (!existing) {
        return { status: 'not_found' as const };
      }

      if (Boolean(existing.isSharePool)) {
        return { status: 'share_protected' as const };
      }

      const totalPoolsRow = sqlite
        .prepare('SELECT count(*) as count FROM pools WHERE is_share_pool = 0')
        .get() as { count: number } | undefined;
      if ((totalPoolsRow?.count ?? 0) <= 1) {
        return { status: 'last_pool' as const };
      }

      const accCountRow = sqlite
        .prepare('SELECT count(*) as count FROM accounts WHERE pool_id = ?')
        .get(poolId) as { count: number } | undefined;
      if ((accCountRow?.count ?? 0) > 0) {
        return { status: 'has_accounts' as const };
      }

      const fileCountRow = sqlite
        .prepare('SELECT count(*) as count FROM files WHERE pool_id = ?')
        .get(poolId) as { count: number } | undefined;
      if ((fileCountRow?.count ?? 0) > 0) {
        return { status: 'has_files' as const };
      }

      sqlite.prepare('DELETE FROM folders WHERE pool_id = ?').run(poolId);
      sqlite.prepare('DELETE FROM pools WHERE id = ?').run(poolId);

      return { status: 'deleted' as const, name: existing.name };
    })
    .immediate();
}

export function reorderPools(order: ReadonlyArray<string | number>): ReorderPoolsResult {
  return sqlite
    .transaction(() => {
      const allRows = sqlite
        .prepare('SELECT id, slug, is_share_pool as isSharePool FROM pools')
        .all() as Array<{ id: number; slug: string; isSharePool: number }>;

      const standardPools = allRows.filter((row) => !Boolean(row.isSharePool));
      const byId = new Map<number, { id: number; slug: string; isSharePool: number }>();
      const bySlug = new Map<string, { id: number; slug: string; isSharePool: number }>();
      for (const row of allRows) {
        byId.set(row.id, row);
        bySlug.set(row.slug.toLowerCase(), row);
      }

      const resolvedIds: number[] = [];
      const seenIds = new Set<number>();

      for (const selector of order) {
        let matched: { id: number; slug: string; isSharePool: number } | undefined;
        if (typeof selector === 'number') {
          matched = byId.get(selector);
        } else if (/^\d+$/.test(selector)) {
          matched = byId.get(Number(selector));
        } else {
          matched = bySlug.get(selector.toLowerCase());
        }

        if (!matched) {
          return {
            status: 'not_found' as const,
            error: `Pool '${selector}' not found`,
          };
        }
        if (Boolean(matched.isSharePool)) {
          return {
            status: 'share_protected' as const,
            error: 'Share Pool cannot be reordered',
          };
        }
        if (seenIds.has(matched.id)) {
          return {
            status: 'validation' as const,
            error: `Duplicate pool '${selector}' in reorder list`,
          };
        }

        seenIds.add(matched.id);
        resolvedIds.push(matched.id);
      }

      if (resolvedIds.length !== standardPools.length) {
        const missing = standardPools
          .filter((p) => !seenIds.has(p.id))
          .map((p) => p.slug);
        return {
          status: 'validation' as const,
          error: `Reorder list must include every standard pool. Missing: ${missing.join(', ')}`,
        };
      }

      const updateStmt = sqlite.prepare(
        'UPDATE pools SET sort_order = ?, updated_at = unixepoch() WHERE id = ?'
      );
      for (let idx = 0; idx < resolvedIds.length; idx += 1) {
        updateStmt.run(idx + 1, resolvedIds[idx]);
      }

      return {
        status: 'ok' as const,
        pools: listPools(),
      };
    })
    .immediate();
}

export function getPoolSummaryById(
  poolId: number
): { id: number; isSharePool: boolean } | undefined {
  const row = sqlite
    .prepare('SELECT id, is_share_pool as isSharePool FROM pools WHERE id = ? LIMIT 1')
    .get(poolId) as { id: number; isSharePool: number } | undefined;
  if (!row) {
    return undefined;
  }
  return {
    id: row.id,
    isSharePool: Boolean(row.isSharePool),
  };
}

export function listPoolAccountIds(
  poolId: number,
  accountId?: string
): Array<{ id: string }> {
  return (
    accountId
      ? sqlite
          .prepare('SELECT id FROM accounts WHERE pool_id = ? AND id = ? LIMIT 1')
          .all(poolId, accountId)
      : sqlite
          .prepare('SELECT id FROM accounts WHERE pool_id = ? ORDER BY id ASC')
          .all(poolId)
  ) as Array<{ id: string }>;
}
