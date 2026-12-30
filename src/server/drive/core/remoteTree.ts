import type { drive_v3 } from 'googleapis';
import { eq } from 'drizzle-orm';
import { db, sqlite } from '../../db/index.js';
import { accounts } from '../../db/schema.js';
import { getDriveClient } from './client.js';
import {
  buildPoolMetaAppProperties,
  getClearedPoolMetaAppPropertiesRequest,
} from './appProperties.js';
import {
  ensurePoolExistsInDb,
  ensureSharePoolExistsInDb,
  getPoolMetaSnapshot,
  parsePoolFolderDescriptor,
  reconcilePoolMetaFromRemote,
  resolvePoolDriveFolderName,
  SHARE_POOL_RESERVE_ID,
  type PoolMetaReconcileOutcome,
} from './poolRegistry.js';
import { isDriveNotFoundError, runBoundedConcurrency, withDriveRetry } from './errors.js';
import {
  clearRemoteFolderCache,
  getCachedVirtualPathByDriveId,
  getRemoteFolderCacheGeneration,
  setCachedRemoteFolder,
} from './mirror.js';
import { normalizeFolderPath } from './pathHelpers.js';

export interface RemoteFolderItem {
  id: string;
  virtualPath: string;
  name: string;
  parentId: string | null;
  isManaged: boolean;
}

export interface RemoteFolderTree {
  folderIds: Set<string>;
  folderPathById: Map<string, string>;
  folderIdByPath: Map<string, string>;
  folderIdsByPath: Map<string, string[]>;
  folders: RemoteFolderItem[];
}

export async function resolveRemoteFolderTree(
  drive: drive_v3.Drive,
  rootFolderId: string
): Promise<RemoteFolderTree> {
  const cacheGeneration = getRemoteFolderCacheGeneration(rootFolderId);
  const folderPathById = new Map<string, string>([[rootFolderId, '/']]);
  const folderIdByPath = new Map<string, string>([['/', rootFolderId]]);
  const folderIdsByPath = new Map<string, string[]>([['/', [rootFolderId]]]);
  const folderIds = new Set<string>([rootFolderId]);
  const folders: RemoteFolderItem[] = [];

  let frontier: string[] = [rootFolderId];

  while (frontier.length > 0) {
    const chunks: string[][] = [];
    for (let i = 0; i < frontier.length; i += 20) {
      chunks.push(frontier.slice(i, i + 20));
    }

    const nextFrontier: string[] = [];

    await runBoundedConcurrency(chunks, 5, async (chunk) => {
      const parentQuery = chunk.map((id) => `'${id}' in parents`).join(' or ');
      const query = `(${parentQuery}) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
      let pageToken: string | undefined = undefined;

      do {
        const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
          drive.files.list({
            q: query,
            fields: 'nextPageToken, files(id, name, parents, appProperties)',
            pageSize: 1000,
            pageToken,
            spaces: 'drive',
            supportsAllDrives: false,
          })
        );

        for (const child of res.data.files || []) {
          if (!child.id || !child.name || folderIds.has(child.id)) {
            continue;
          }

          const parentId = (child.parents || []).find((pid: string) => folderPathById.has(pid));
          if (!parentId) {
            continue;
          }

          folderIds.add(child.id);
          const parentVirtualPath = folderPathById.get(parentId)!;
          const virtualPath = normalizeFolderPath(
            parentVirtualPath === '/' ? `/${child.name}` : `${parentVirtualPath}/${child.name}`
          );

          folderPathById.set(child.id, virtualPath);
          folderIdByPath.set(virtualPath, child.id);
          const existingIds = folderIdsByPath.get(virtualPath);
          if (existingIds) {
            existingIds.push(child.id);
          } else {
            folderIdsByPath.set(virtualPath, [child.id]);
          }
          setCachedRemoteFolder(rootFolderId, virtualPath, child.id, cacheGeneration);

          folders.push({
            id: child.id,
            virtualPath,
            name: child.name,
            parentId: parentVirtualPath === '/' ? null : parentVirtualPath,
            isManaged: child.appProperties?.tsubasa_managed === 'true',
          });
          nextFrontier.push(child.id);
        }

        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);
    });

    frontier = nextFrontier;
  }

  return {
    folderIds,
    folderPathById,
    folderIdByPath,
    folderIdsByPath,
    folders,
  };
}

const COLD_SCAN_FOLDER_CHUNK_SIZE = 20;
const COLD_SCAN_CHUNK_CONCURRENCY = 5;

export function scanMirroredFiles(
  drive: drive_v3.Drive,
  folderIds: Set<string>,
  visit: (item: drive_v3.Schema$File, chunkIndex: number) => void
): Promise<void> {
  const folderIdList = Array.from(folderIds);
  const folderChunks: Array<{ chunk: string[]; index: number }> = [];
  for (let i = 0; i < folderIdList.length; i += COLD_SCAN_FOLDER_CHUNK_SIZE) {
    folderChunks.push({
      chunk: folderIdList.slice(i, i + COLD_SCAN_FOLDER_CHUNK_SIZE),
      index: folderChunks.length,
    });
  }

  return runBoundedConcurrency(
    folderChunks,
    COLD_SCAN_CHUNK_CONCURRENCY,
    async ({ chunk, index }) => {
      const parentQuery = chunk.map((id) => `'${id}' in parents`).join(' or ');
      const query = `(${parentQuery}) and mimeType != 'application/vnd.google-apps.folder'`;
      let pageToken: string | undefined = undefined;

      do {
        const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
          drive.files.list({
            q: query,
            fields:
              'nextPageToken, files(id, name, size, mimeType, md5Checksum, sha256Checksum, trashed, parents, appProperties)',
            pageSize: 1000,
            pageToken,
            spaces: 'drive',
            supportsAllDrives: false,
          })
        );

        for (const item of res.data.files || []) {
          visit(item, index);
        }

        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);
    }
  );
}

export async function resolveRemoteParentPath(
  drive: drive_v3.Drive,
  rootFolderId: string,
  parentFolderId: string,
  cache: Map<string, string | null>,
  options?: {
    visiting?: Set<string>;
    cacheGeneration?: number;
    bypassGlobalCache?: boolean;
  }
): Promise<{ isInsidePool: boolean; path: string }> {
  if (parentFolderId === rootFolderId) {
    return { isInsidePool: true, path: '/' };
  }

  if (cache.has(parentFolderId)) {
    const cached = cache.get(parentFolderId);
    return cached ? { isInsidePool: true, path: cached } : { isInsidePool: false, path: '/' };
  }

  if (!options?.bypassGlobalCache) {
    const cachedByDriveId = getCachedVirtualPathByDriveId(rootFolderId, parentFolderId);
    if (cachedByDriveId) {
      cache.set(parentFolderId, cachedByDriveId);
      return { isInsidePool: true, path: cachedByDriveId };
    }
  }

  const visiting = options?.visiting ?? new Set<string>();
  if (visiting.has(parentFolderId)) {
    return { isInsidePool: false, path: '/' };
  }

  const cacheGeneration = options?.cacheGeneration ?? getRemoteFolderCacheGeneration(rootFolderId);

  visiting.add(parentFolderId);
  try {
    const res = await withDriveRetry(() =>
      drive.files.get({
        fileId: parentFolderId,
        fields: 'id, name, parents, trashed',
        supportsAllDrives: false,
      })
    );

    const folder = res.data;
    const isTrashed = options?.bypassGlobalCache ? folder.trashed !== false : Boolean(folder.trashed);
    if (!folder.id || !folder.name || isTrashed || !folder.parents?.length) {
      cache.set(parentFolderId, null);
      return { isInsidePool: false, path: '/' };
    }

    const parentResult = await resolveRemoteParentPath(
      drive,
      rootFolderId,
      folder.parents[0],
      cache,
      { visiting, cacheGeneration, bypassGlobalCache: options?.bypassGlobalCache }
    );

    if (!parentResult.isInsidePool) {
      cache.set(parentFolderId, null);
      return { isInsidePool: false, path: '/' };
    }

    const computedPath = normalizeFolderPath(
      parentResult.path === '/' ? `/${folder.name}` : `${parentResult.path}/${folder.name}`
    );

    if (!options?.bypassGlobalCache) {
      setCachedRemoteFolder(rootFolderId, computedPath, parentFolderId, cacheGeneration);
    }
    cache.set(parentFolderId, computedPath);

    return { isInsidePool: true, path: computedPath };
  } catch (err) {
    if (isDriveNotFoundError(err)) {
      cache.set(parentFolderId, null);
      return { isInsidePool: false, path: '/' };
    }
    throw err;
  } finally {
    visiting.delete(parentFolderId);
  }
}

export async function checkRemoteRootFolderEmpty(
  drive: drive_v3.Drive,
  rootFolderId: string | null
): Promise<{ empty: true } | { empty: false; reason: 'managed' | 'folder_files' }> {
  const managedCheck = await withDriveRetry(() =>
    drive.files.list({
      q: "appProperties has { key='tsubasa_managed' and value='true' } and mimeType != 'application/vnd.google-apps.folder'",
      pageSize: 1,
      fields: 'files(id, name)',
      spaces: 'drive',
      supportsAllDrives: false,
    })
  );

  if ((managedCheck.data.files || []).length > 0) {
    return { empty: false, reason: 'managed' };
  }

  if (rootFolderId) {
    const tree = await resolveRemoteFolderTree(drive, rootFolderId);
    const folderIdArray = Array.from(tree.folderIds);
    for (let i = 0; i < folderIdArray.length; i += 20) {
      const chunk = folderIdArray.slice(i, i + 20);
      const parentQuery = chunk.map((fid) => `'${fid}' in parents`).join(' or ');
      const checkRes = await withDriveRetry(() =>
        drive.files.list({
          q: `(${parentQuery}) and mimeType != 'application/vnd.google-apps.folder'`,
          pageSize: 1,
          fields: 'files(id, name)',
          spaces: 'drive',
          supportsAllDrives: false,
        })
      );

      if ((checkRes.data.files || []).length > 0) {
        return { empty: false, reason: 'folder_files' };
      }
    }
  }

  return { empty: true };
}

export async function retargetRemoteRootFolder(
  drive: drive_v3.Drive,
  rootFolderId: string,
  targetPoolId: number
): Promise<void> {
  const childFolders: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined = undefined;
  do {
    const childFoldersRes: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
      drive.files.list({
        q: `'${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'nextPageToken, files(id, name)',
        pageSize: 100,
        pageToken,
        spaces: 'drive',
        supportsAllDrives: false,
      })
    );
    childFolders.push(...(childFoldersRes.data.files || []));
    pageToken = childFoldersRes.data.nextPageToken || undefined;
  } while (pageToken);

  for (const folder of childFolders) {
    if (folder.id) {
      try {
        await withDriveRetry(() =>
          drive.files.update({
            fileId: folder.id!,
            requestBody: { trashed: true },
            supportsAllDrives: false,
          })
        );
      } catch (delErr) {
        console.warn(`Failed to clean empty subfolder ${folder.id} during pool switch:`, delErr);
      }
    }
  }

  await renamePoolRootFolder(drive, rootFolderId, targetPoolId);
}

export async function renamePoolRootFolder(
  drive: drive_v3.Drive,
  rootFolderId: string,
  targetPoolId: number
): Promise<void> {
  const targetPoolMeta = getPoolMetaSnapshot(targetPoolId);
  const metaAppProperties =
    targetPoolMeta && !targetPoolMeta.isSharePool && targetPoolMeta.metaUpdatedAt > 0
      ? buildPoolMetaAppProperties(targetPoolMeta)
      : {};

  await withDriveRetry(() =>
    drive.files.update({
      fileId: rootFolderId,
      requestBody: {
        name: resolvePoolDriveFolderName(targetPoolId),
        appProperties: {
          ...getClearedPoolMetaAppPropertiesRequest(),
          ...metaAppProperties,
          tsubasa_root: 'true',
          tsubasa_pool_id: String(targetPoolId),
        },
      },
      supportsAllDrives: false,
    })
  );

  clearRemoteFolderCache(rootFolderId);
}

let ensureRootFolderQueues = new WeakMap<drive_v3.Drive, Promise<unknown>>();

export interface EnsureRootFolderResult {
  rootFolderId: string;
  poolId: number;
  metaSyncOutcome?: PoolMetaReconcileOutcome;
}

export function ensureRootFolder(
  drive: drive_v3.Drive,
  preferredPoolId = 1,
  preferTargetWhenEmpty = false
): Promise<EnsureRootFolderResult> {
  const prev = ensureRootFolderQueues.get(drive) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => ensureRootFolderInternal(drive, preferredPoolId, preferTargetWhenEmpty));
  ensureRootFolderQueues.set(drive, next);
  return next;
}

export async function listPoolRootFolders(drive: drive_v3.Drive) {
  const query = `mimeType = 'application/vnd.google-apps.folder' and name contains '_Tsubasa~ Pool ' and 'root' in parents and trashed = false`;
  const listedFiles: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined = undefined;
  do {
    const searchRes: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
      drive.files.list({
        q: query,
        spaces: 'drive',
        fields: 'nextPageToken, files(id, name, appProperties)',
        pageSize: 100,
        pageToken,
        supportsAllDrives: false,
      })
    );
    listedFiles.push(...(searchRes.data.files || []));
    pageToken = searchRes.data.nextPageToken || undefined;
  } while (pageToken);

  const matchingFolders: Array<{
    id: string;
    name: string;
    poolId: number | null;
    isSharePool: boolean;
    appProperties: Record<string, string> | null;
  }> = [];

  for (const f of listedFiles) {
    if (f.id && f.name) {
      const descriptor = parsePoolFolderDescriptor(f.name);
      if (!descriptor) continue;
      if (descriptor.kind === 'share') {
        matchingFolders.push({
          id: f.id,
          name: f.name,
          poolId: null,
          isSharePool: true,
          appProperties: f.appProperties ?? null,
        });
      } else if (descriptor.poolNumber !== null && descriptor.poolNumber > 0) {
        matchingFolders.push({
          id: f.id,
          name: f.name,
          poolId: descriptor.poolNumber,
          isSharePool: false,
          appProperties: f.appProperties ?? null,
        });
      }
    }
  }

  return matchingFolders;
}

async function ensureRootFolderInternal(
  drive: drive_v3.Drive,
  preferredPoolId = 1,
  preferTargetWhenEmpty = false
): Promise<EnsureRootFolderResult> {
  const matchingFolders = await listPoolRootFolders(drive);
  const existingSharePool = sqlite
    .prepare('SELECT id FROM pools WHERE is_share_pool = 1 LIMIT 1')
    .get() as { id: number } | undefined;
  const isPreferredSharePool =
    preferredPoolId === SHARE_POOL_RESERVE_ID || existingSharePool?.id === preferredPoolId;

  if (matchingFolders.length > 0) {
    const exactMatch = matchingFolders.find((f) =>
      f.isSharePool ? isPreferredSharePool : f.poolId === preferredPoolId
    );

    if (!exactMatch && preferTargetWhenEmpty) {
      const emptyCheck = await checkRemoteRootFolderEmpty(drive, matchingFolders[0].id);
      if (emptyCheck.empty) {
        const resolvedPoolId = isPreferredSharePool
          ? ensureSharePoolExistsInDb()
          : (ensurePoolExistsInDb(preferredPoolId), preferredPoolId);
        await retargetRemoteRootFolder(drive, matchingFolders[0].id, resolvedPoolId);
        return { rootFolderId: matchingFolders[0].id, poolId: resolvedPoolId, metaSyncOutcome: 'unchanged' };
      }
    }

    const chosen = exactMatch || matchingFolders[0];

    if (chosen.isSharePool) {
      const sharePoolId = ensureSharePoolExistsInDb();
      return { rootFolderId: chosen.id, poolId: sharePoolId, metaSyncOutcome: 'unchanged' };
    }

    ensurePoolExistsInDb(chosen.poolId!);
    const metaSyncOutcome = reconcilePoolMetaFromRemote(chosen.poolId!, chosen.appProperties);
    return { rootFolderId: chosen.id, poolId: chosen.poolId!, metaSyncOutcome };
  }

  const resolvedPoolId = isPreferredSharePool
    ? ensureSharePoolExistsInDb()
    : (ensurePoolExistsInDb(preferredPoolId), preferredPoolId);
  const folderName = resolvePoolDriveFolderName(resolvedPoolId);
  const poolMeta = getPoolMetaSnapshot(resolvedPoolId);
  const metaAppProperties =
    poolMeta && !poolMeta.isSharePool && poolMeta.metaUpdatedAt > 0
      ? buildPoolMetaAppProperties(poolMeta)
      : {};
  const createRes = await withDriveRetry(() =>
    drive.files.create({
      requestBody: {
        name: folderName,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root'],
        appProperties: {
          ...metaAppProperties,
          tsubasa_root: 'true',
          tsubasa_pool_id: String(resolvedPoolId),
        },
      },
      fields: 'id, name',
      supportsAllDrives: false,
    })
  );

  if (!createRes.data.id) {
    throw new Error(`Failed to create ${folderName} root folder in Google Drive`);
  }

  return { rootFolderId: createRes.data.id, poolId: resolvedPoolId, metaSyncOutcome: 'unchanged' };
}

const inFlightRootFolderIds = new Map<string, Promise<string>>();

export function getInFlightRootFolderAccountsSnapshot(): string[] {
  return Array.from(inFlightRootFolderIds.keys());
}

export function resetRemoteTreeStateForTests(): void {
  inFlightRootFolderIds.clear();
  ensureRootFolderQueues = new WeakMap();
}

export async function getAccountRootFolderId(accountId: string): Promise<string> {
  const existing = inFlightRootFolderIds.get(accountId);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const accountRecord = await db.query.accounts.findFirst({
      where: eq(accounts.id, accountId),
    });

    if (accountRecord?.rootFolderId) {
      return accountRecord.rootFolderId;
    }

    const drive = getDriveClient(accountId);
    const { rootFolderId } = await ensureRootFolder(drive, accountRecord?.poolId ?? 1);

    await db
      .update(accounts)
      .set({ rootFolderId, updatedAt: new Date() })
      .where(eq(accounts.id, accountId));

    return rootFolderId;
  })().finally(() => {
    inFlightRootFolderIds.delete(accountId);
  });

  inFlightRootFolderIds.set(accountId, promise);
  return promise;
}
