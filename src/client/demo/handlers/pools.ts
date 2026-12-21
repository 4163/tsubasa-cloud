import {
  deriveUniquePoolSlug,
  SHARE_POOL_RESERVE_ID,
  validatePoolName,
  validatePoolSlug,
} from '../../../shared/poolSlug.js';
import type { PoolSummary } from '../../types.js';
import type { DemoPoolRecord } from '../schema.js';
import {
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import { DemoHttpError } from './shared.js';

export async function handleListPools(): Promise<{ pools: Array<PoolSummary & { slug: string; sortOrder: number }> }> {
  const state = await loadDemoState();

  const accCountByPool = new Map<number, number>();
  for (const acc of state.accounts) {
    accCountByPool.set(acc.poolId, (accCountByPool.get(acc.poolId) ?? 0) + 1);
  }

  const fileStatsByPool = new Map<number, { count: number; bytes: number }>();
  for (const file of state.files) {
    if (file.isTrashed) continue;
    const cur = fileStatsByPool.get(file.poolId) ?? { count: 0, bytes: 0 };
    cur.count += 1;
    cur.bytes += file.sizeBytes;
    fileStatsByPool.set(file.poolId, cur);
  }

  const sorted = [...state.pools].sort((a, b) => {
    if (a.isSharePool !== b.isSharePool) return a.isSharePool ? 1 : -1;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.id - b.id;
  });

  return {
    pools: sorted.map((pool) => {
      const fileStats = fileStatsByPool.get(pool.id) ?? { count: 0, bytes: 0 };
      return {
        id: pool.id,
        name: pool.name,
        slug: pool.slug,
        sortOrder: pool.sortOrder,
        driveFolderName: pool.driveFolderName,
        isSharePool: pool.isSharePool,
        accountCount: accCountByPool.get(pool.id) ?? 0,
        fileCount: fileStats.count,
        totalBytes: fileStats.bytes,
      };
    }),
  };
}

export async function handleCreatePool(input: { name?: string; slug?: unknown }) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const existingIds = new Set(state.pools.map((p) => p.id));
    const existingSlugs = new Set(state.pools.map((p) => p.slug));

    let requestedSlug: string | undefined;
    if (input.slug !== undefined) {
      const validated = validatePoolSlug(input.slug);
      if (!validated.ok) {
        throw new DemoHttpError(400, validated.error, validated.code);
      }
      if (existingSlugs.has(validated.slug)) {
        throw new DemoHttpError(409, `Pool slug '${validated.slug}' is already in use`, 'ITEM_EXISTS');
      }
      requestedSlug = validated.slug;
    }

    const maxStandardId = state.pools
      .filter((p) => !p.isSharePool)
      .reduce((max, p) => Math.max(max, p.id), 0);
    let nextId = Math.max(state.meta.nextPoolId, maxStandardId + 1);
    while (existingIds.has(nextId) || nextId === SHARE_POOL_RESERVE_ID) {
      nextId += 1;
    }

    let explicitName: string | undefined;
    if (input.name !== undefined) {
      if (typeof input.name === 'string' && !input.name.trim()) {
        explicitName = undefined;
      } else {
        const validatedName = validatePoolName(input.name);
        if (!validatedName.ok) {
          throw new DemoHttpError(400, validatedName.error, validatedName.code);
        }
        explicitName = validatedName.name;
      }
    }

    const poolName = explicitName ?? `Pool ${nextId}`;
    const resolvedSlug = requestedSlug ?? deriveUniquePoolSlug(poolName, existingSlugs, nextId);
    const maxSort = state.pools
      .filter((p) => !p.isSharePool)
      .reduce((max, p) => Math.max(max, p.sortOrder), 0);
    const sortOrder = maxSort + 1;
    const driveFolderName = `_Tsubasa~ Pool ${nextId}`;
    const nowIso = new Date().toISOString();

    const poolRecord: DemoPoolRecord = {
      id: nextId,
      name: poolName,
      slug: resolvedSlug,
      sortOrder,
      driveFolderName,
      isSharePool: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const nextMeta = {
      ...state.meta,
      nextPoolId: nextId + 1,
    };

    await runStoreMutation(['pools', 'meta'], (tx) => {
      tx.objectStore('pools').put(poolRecord);
      tx.objectStore('meta').put(nextMeta);
    });

    return {
      id: poolRecord.id,
      name: poolRecord.name,
      slug: poolRecord.slug,
      sortOrder: poolRecord.sortOrder,
      driveFolderName: poolRecord.driveFolderName,
      isSharePool: false,
      accountCount: 0,
      fileCount: 0,
      totalBytes: 0,
    };
  });
}

export async function handleRenamePool(poolId: number, input: { name: string; slug?: unknown }) {
  return withDemoWriteLock(async () => {
    const validatedName = validatePoolName(input.name);
    if (!validatedName.ok) {
      throw new DemoHttpError(400, validatedName.error, validatedName.code);
    }
    const trimmedName = validatedName.name;

    const state = await loadDemoState();
    const existing = state.pools.find((p) => p.id === poolId);
    if (!existing) {
      throw new DemoHttpError(404, `Pool ${poolId} not found`, 'NOT_FOUND');
    }
    if (existing.isSharePool) {
      throw new DemoHttpError(403, 'Share Pool cannot be renamed or modified', 'SHARE_POOL_PROTECTED');
    }

    let nextSlug = existing.slug;
    if (input.slug !== undefined) {
      const validated = validatePoolSlug(input.slug);
      if (!validated.ok) {
        throw new DemoHttpError(400, validated.error, validated.code);
      }
      if (state.pools.some((p) => p.id !== poolId && p.slug === validated.slug)) {
        throw new DemoHttpError(409, `Pool slug '${validated.slug}' is already in use`, 'ITEM_EXISTS');
      }
      nextSlug = validated.slug;
    }

    const updated: DemoPoolRecord = {
      ...existing,
      name: trimmedName,
      slug: nextSlug,
      updatedAt: new Date().toISOString(),
    };

    await runStoreMutation(['pools'], (tx) => {
      tx.objectStore('pools').put(updated);
    });

    return {
      id: updated.id,
      name: updated.name,
      slug: updated.slug,
      sortOrder: updated.sortOrder,
      driveFolderName: updated.driveFolderName,
      isSharePool: updated.isSharePool,
    };
  });
}

export async function handleDeletePool(poolId: number) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const existing = state.pools.find((p) => p.id === poolId);
    if (!existing) {
      throw new DemoHttpError(404, `Pool ${poolId} not found`, 'NOT_FOUND');
    }
    if (existing.isSharePool) {
      throw new DemoHttpError(403, 'Share Pool cannot be deleted', 'SHARE_POOL_PROTECTED');
    }

    const standardPools = state.pools.filter((p) => !p.isSharePool);
    if (standardPools.length <= 1) {
      throw new DemoHttpError(409, 'Cannot delete the only remaining storage pool', 'LAST_POOL');
    }
    if (state.accounts.some((a) => a.poolId === poolId)) {
      throw new DemoHttpError(409, 'Cannot delete pool: pool contains accounts', 'POOL_NOT_EMPTY');
    }
    if (state.files.some((f) => f.poolId === poolId)) {
      throw new DemoHttpError(409, 'Cannot delete pool: pool contains files', 'POOL_NOT_EMPTY');
    }

    const folderIdsToDelete = state.folders.filter((f) => f.poolId === poolId).map((f) => f.id);

    await runStoreMutation(['pools', 'folders'], (tx) => {
      const foldersStore = tx.objectStore('folders');
      for (const id of folderIdsToDelete) {
        foldersStore.delete(id);
      }
      tx.objectStore('pools').delete(poolId);
    });

    return {
      success: true,
      id: poolId,
      name: existing.name,
    };
  });
}
