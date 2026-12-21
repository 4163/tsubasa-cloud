import { bumpPoolRevision, sqlite } from '../../db/index.js';
import {
  SHARE_POOL_FOLDER_NAME,
  SHARE_POOL_RESERVE_ID,
  SHARE_POOL_SLUG,
  SHARE_POOL_SORT_ORDER,
  deduplicatePoolSlug,
  deriveUniquePoolSlug,
  slugifyPoolName,
} from '../../../shared/poolSlug.js';
import { parsePoolMetaAppProperties } from './appProperties.js';

export { SHARE_POOL_FOLDER_NAME, SHARE_POOL_RESERVE_ID };

export interface PoolFolderDescriptor {
  kind: 'share' | 'standard';
  poolNumber: number | null;
}

export interface PoolMetaSnapshot {
  id: number;
  name: string;
  slug: string;
  isSharePool: boolean;
  poolUid: string | null;
  metaUpdatedAt: number;
}

export type PoolMetaReconcileOutcome = 'adopted' | 'stale_remote' | 'unchanged';

export function getPoolMetaSnapshot(poolId: number): PoolMetaSnapshot | undefined {
  const row = sqlite
    .prepare(
      `SELECT id, name, slug, is_share_pool as isSharePool, pool_uid as poolUid, meta_updated_at as metaUpdatedAt
       FROM pools
       WHERE id = ?
       LIMIT 1`
    )
    .get(poolId) as
    | {
        id: number;
        name: string;
        slug: string;
        isSharePool: number;
        poolUid: string | null;
        metaUpdatedAt: number;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    isSharePool: Boolean(row.isSharePool),
    poolUid: row.poolUid ?? null,
    metaUpdatedAt: Number(row.metaUpdatedAt ?? 0),
  };
}

export function reconcilePoolMetaFromRemote(
  poolId: number,
  remoteAppProperties?: Record<string, string> | null
): PoolMetaReconcileOutcome {
  if (poolId === SHARE_POOL_RESERVE_ID) {
    return 'unchanged';
  }
  const remote = parsePoolMetaAppProperties(remoteAppProperties);
  const outcome = sqlite
    .transaction((): PoolMetaReconcileOutcome => {
      const local = getPoolMetaSnapshot(poolId);
      if (!local || local.isSharePool) {
        return 'unchanged';
      }

      if (!remote) {
        return local.metaUpdatedAt > 0 ? 'stale_remote' : 'unchanged';
      }

      if (local.metaUpdatedAt > 0) {
        if (!local.poolUid || remote.poolUid !== local.poolUid) {
          return 'stale_remote';
        }
        if (remote.metaUpdatedAt < local.metaUpdatedAt) {
          return 'stale_remote';
        }
        if (remote.metaUpdatedAt === local.metaUpdatedAt) {
          return 'unchanged';
        }
      }

      const otherSlugs = (
        sqlite
          .prepare('SELECT slug FROM pools WHERE id != ? AND slug IS NOT NULL')
          .all(poolId) as Array<{ slug: string }>
      ).map((row) => row.slug);
      const preferredSlug = remote.slug ?? slugifyPoolName(remote.name, poolId);
      const nextSlug = deduplicatePoolSlug(preferredSlug, otherSlugs);

      sqlite
        .prepare(
          `UPDATE pools
           SET name = ?, slug = ?, pool_uid = ?, meta_updated_at = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(remote.name, nextSlug, remote.poolUid ?? local.poolUid, remote.metaUpdatedAt, poolId);

      return 'adopted';
    })
    .immediate();

  if (outcome === 'adopted') {
    bumpPoolRevision(poolId);
  }
  return outcome;
}

export function getPoolDriveFolderName(poolId: number): string {
  return `_Tsubasa~ Pool ${poolId}`;
}

export function resolvePoolDriveFolderName(poolId: number): string {
  const row = sqlite
    .prepare('SELECT drive_folder_name FROM pools WHERE id = ?')
    .get(poolId) as { drive_folder_name: string } | undefined;
  return row?.drive_folder_name || getPoolDriveFolderName(poolId);
}

export function parsePoolFolderDescriptor(name: string): PoolFolderDescriptor | null {
  const trimmed = name.trim();
  if (trimmed === SHARE_POOL_FOLDER_NAME) {
    return { kind: 'share', poolNumber: null };
  }

  const match = /^_Tsubasa~ Pool ([1-9]\d*)$/.exec(trimmed);
  if (!match) return null;
  return { kind: 'standard', poolNumber: Number(match[1]) };
}

export function ensurePoolExistsInDb(poolId: number): void {
  if (poolId === SHARE_POOL_RESERVE_ID) {
    ensureSharePoolExistsInDb();
    return;
  }
  sqlite.transaction(() => {
    const existing = sqlite
      .prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1')
      .get(poolId);
    if (existing) {
      return;
    }

    const poolName = `Pool ${poolId}`;
    const folderName = getPoolDriveFolderName(poolId);
    const existingSlugs = (
      sqlite.prepare('SELECT slug FROM pools WHERE slug IS NOT NULL').all() as Array<{ slug: string }>
    ).map((row) => row.slug);
    const slug = deriveUniquePoolSlug(poolName, existingSlugs, poolId);

    const maxSortRow = sqlite
      .prepare('SELECT MAX(sort_order) as maxSort FROM pools WHERE is_share_pool = 0')
      .get() as { maxSort: number | null } | undefined;
    const sortOrder = (maxSortRow?.maxSort ?? 0) + 1;

    sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
      )
      .run(poolId, poolName, slug, sortOrder, folderName);
  })();
}

export function isSharePoolId(poolId: number): boolean {
  if (poolId === SHARE_POOL_RESERVE_ID) {
    return true;
  }
  const row = sqlite
    .prepare('SELECT is_share_pool as isSharePool FROM pools WHERE id = ? LIMIT 1')
    .get(poolId) as { isSharePool: number } | undefined;
  return Boolean(row?.isSharePool);
}

export function ensureSharePoolExistsInDb(): number {
  return sqlite.transaction(() => {
    const existing = sqlite
      .prepare('SELECT id FROM pools WHERE is_share_pool = 1 OR drive_folder_name = ? LIMIT 1')
      .get(SHARE_POOL_FOLDER_NAME) as { id: number } | undefined;
    if (existing) {
      return existing.id;
    }

    const maxRow = sqlite
      .prepare('SELECT MAX(id) as maxId FROM pools')
      .get() as { maxId: number | null } | undefined;
    const nextId = Math.max(SHARE_POOL_RESERVE_ID, (maxRow?.maxId ?? 0) + 1);

    sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool) VALUES (?, ?, ?, ?, ?, 1)`
      )
      .run(nextId, 'Share Pool', SHARE_POOL_SLUG, SHARE_POOL_SORT_ORDER, SHARE_POOL_FOLDER_NAME);

    return nextId;
  })();
}
