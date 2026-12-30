import type { drive_v3 } from 'googleapis';
import type { ExpectedConflictTarget } from '../../../shared/discrepancyConflict.js';
import {
  claimInlineOutboxEntries,
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
} from '../outbox/queue.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { db, sqlite } from '../../db/index.js';
import { accounts, files, type Account, type FileRecord } from '../../db/schema.js';
import { eq, and } from 'drizzle-orm';
import {
  getDriveClient,
  refreshAccountLiveQuota,
} from '../core/client.js';
import { getClearedAppPropertiesRequest } from '../core/appProperties.js';
import { resolveRemoteParentPath } from '../core/remoteTree.js';
import {
  evaluateLiveDriveContentMatch,
  isDriveNotFoundError,
  ItemConflictError,
  withDriveRetry,
  runBoundedConcurrency,
} from '../core/errors.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { FileExceedsCeilingError, MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { allocateUniqueVirtualPath } from '../operations/db.js';
import {
  bumpScanGeneration,
  collectCachedDiscrepancyPaths,
  findCachedConflictItem,
  findCachedSiblingAtPath,
  getCachedDiscrepancyReport,
  hasOtherCachedConflictAtPath,
  invalidateDiscrepancyCache,
  removeDriveIdFromCachedReport,
} from './cache.js';
import {
  acquireKeptLock,
  acquireMutationLock,
  clearPendingDriveSync,
  releaseKeptLock,
  releaseMutationLock,
  upsertIndexedFileInCurrentTx,
  performEjectFileToDriveRoot,
  DRIVE_BATCH_CONCURRENCY,
} from './indexing.js';
import { scanAccountDiscrepancies } from './scan.js';
import { applyCommittedPatch, captureCommitSnapshot, persistCommittedPatch, type CommitRollbackSnapshot } from './provisional.js';

export type ConflictResolutionAction = 'keep_both' | 'deduplicate' | 'replace_existing' | 'eject';

export interface PreScannedBatchItem {
  driveFileId: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType?: string;
  hash?: string | null;
}

export interface BatchConflictItemInput {
  driveFileId: string;
  targetVirtualPath?: string;
  expectedTarget?: ExpectedConflictTarget;
}

export interface BatchConflictResolutionItemResult {
  driveFileId: string;
  success: boolean;
  virtualPath?: string;
  error?: string;
  code?: 'ITEM_EXISTS';
}

const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DEDUPLICATE_DRIVE_FIELDS = 'id, name, size, mimeType, md5Checksum, sha256Checksum, parents, trashed';
const KEEP_BOTH_DRIVE_FIELDS = 'id, name, size, mimeType, md5Checksum, sha256Checksum, parents, trashed, appProperties';

function assertNoQueuedConflictWrite(accountId: string, driveFileId: string, queuedDriveIds = getPendingOutboxDriveIds(accountId)): void {
  if (queuedDriveIds.has(driveFileId)) {
    throw new ItemConflictError('This file has pending Drive changes. Retry after they finish.');
  }
}

function buildOccupiedPathsForKeepBoth(
  poolId: number,
  extraOccupiedPaths?: Iterable<string>
): Set<string> {
  const activeRows = sqlite
    .prepare('SELECT virtual_path FROM files WHERE pool_id = ? AND is_trashed = 0')
    .all(poolId) as Array<{ virtual_path: string }>;
  const folderRows = sqlite
    .prepare('SELECT virtual_path FROM folders WHERE pool_id = ?')
    .all(poolId) as Array<{ virtual_path: string }>;
  const occupiedPaths = new Set(activeRows.map((r) => r.virtual_path));
  for (const folder of folderRows) {
    occupiedPaths.add(normalizeVirtualPath(folder.virtual_path));
  }
  if (extraOccupiedPaths) {
    for (const extraPath of extraOccupiedPaths) {
      occupiedPaths.add(extraPath);
    }
  }
  return occupiedPaths;
}

async function listActiveParentSiblingPaths(
  drive: drive_v3.Drive,
  parentId: string,
  parentDir: string,
  excludeDriveFileId?: string
): Promise<Set<string>> {
  const paths = new Set<string>();
  let pageToken: string | undefined = undefined;
  do {
    const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
      drive.files.list({
        q: `'${parentId}' in parents and trashed = false`,
        fields: 'nextPageToken, incompleteSearch, files(id, name, parents)',
        pageSize: 1000,
        pageToken,
        spaces: 'drive',
        supportsAllDrives: false,
      })
    );
    if (res.data.incompleteSearch === true) {
      throw new ItemConflictError(
        `Google Drive returned incomplete sibling results for "${parentDir}". Scan again before renaming.`
      );
    }
    for (const sibling of res.data.files || []) {
      if (!sibling.id || !sibling.name) continue;
      if (excludeDriveFileId && sibling.id === excludeDriveFileId) continue;
      if (sibling.parents?.length && !sibling.parents.includes(parentId)) continue;
      const rawSiblingPath = parentDir === '/' ? `/${sibling.name}` : `${parentDir}/${sibling.name}`;
      paths.add(normalizeVirtualPath(rawSiblingPath));
    }
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken);
  return paths;
}

interface DeduplicateRevalidationContext {
  poolId: number;
  account: Account;
  accountCache: Map<string, Account | null>;
  parentCachesByAccount: Map<string, Map<string, string | null>>;
  keptRemoteCache: Map<string, drive_v3.Schema$File | null>;
  queuedOutboxByAccount: Map<string, Set<string>>;
  pendingDeleteOutboxByAccount: Map<string, Set<string>>;
}

function createDeduplicateRevalidationContext(account: Account, poolId: number): DeduplicateRevalidationContext {
  return {
    poolId,
    account,
    accountCache: new Map([[account.id, account]]),
    parentCachesByAccount: new Map(),
    keptRemoteCache: new Map(),
    queuedOutboxByAccount: new Map(),
    pendingDeleteOutboxByAccount: new Map(),
  };
}

function getContextParentCache(ctx: DeduplicateRevalidationContext, accId: string): Map<string, string | null> {
  let cache = ctx.parentCachesByAccount.get(accId);
  if (!cache) {
    cache = new Map<string, string | null>();
    ctx.parentCachesByAccount.set(accId, cache);
  }
  return cache;
}

function assertNoDeduplicateOutboxConflict(
  ctx: DeduplicateRevalidationContext,
  accId: string,
  driveFileId: string,
  message: string
): void {
  let queued = ctx.queuedOutboxByAccount.get(accId);
  if (!queued) {
    queued = getPendingOutboxDriveIds(accId);
    ctx.queuedOutboxByAccount.set(accId, queued);
  }
  let pendingDeletes = ctx.pendingDeleteOutboxByAccount.get(accId);
  if (!pendingDeletes) {
    pendingDeletes = getPendingOutboxDeleteDriveIds(accId);
    ctx.pendingDeleteOutboxByAccount.set(accId, pendingDeletes);
  }
  if (queued.has(driveFileId) || pendingDeletes.has(driveFileId)) {
    throw new ItemConflictError(message);
  }
}

async function getContextAccount(
  ctx: DeduplicateRevalidationContext,
  accId: string
): Promise<Account | null> {
  if (ctx.accountCache.has(accId)) {
    return ctx.accountCache.get(accId) ?? null;
  }
  const found = (await db.query.accounts.findFirst({ where: eq(accounts.id, accId) })) ?? null;
  ctx.accountCache.set(accId, found);
  return found;
}

async function resolveFreshRemoteFilePath(
  drive: drive_v3.Drive,
  rootFolderId: string,
  remote: drive_v3.Schema$File,
  parentCache: Map<string, string | null>
): Promise<{ virtualPath: string; parentId: string } | null> {
  if (
    !remote.id ||
    !remote.name ||
    remote.trashed !== false ||
    remote.mimeType === GOOGLE_FOLDER_MIME ||
    !remote.parents?.length
  ) {
    return null;
  }
  for (const parentId of remote.parents) {
    const parentRes = await resolveRemoteParentPath(drive, rootFolderId, parentId, parentCache, {
      bypassGlobalCache: true,
    });
    if (parentRes.isInsidePool) {
      const rawPath = parentRes.path === '/' ? `/${remote.name}` : `${parentRes.path}/${remote.name}`;
      return { virtualPath: normalizeVirtualPath(rawPath), parentId };
    }
  }
  return null;
}

async function fetchLiveDriveFileForDeduplicate(
  drive: drive_v3.Drive,
  driveFileId: string
): Promise<drive_v3.Schema$File | null> {
  try {
    const res = await withDriveRetry(() =>
      drive.files.get({
        fileId: driveFileId,
        fields: DEDUPLICATE_DRIVE_FIELDS,
        supportsAllDrives: false,
      })
    );
    return res.data.id === driveFileId ? res.data : null;
  } catch (err) {
    if (isDriveNotFoundError(err)) {
      return null;
    }
    throw err;
  }
}

function validateDeduplicateExpectedTargetInDb(
  poolId: number,
  accountId: string,
  incomingDriveFileId: string,
  liveDupPath: string,
  expected: ExpectedConflictTarget,
  activeAtPath: { id: string; account_id: string; drive_file_id: string } | undefined
): { keptAccountId: string; keptDriveFileId: string } {
  const targetChanged = (): never => {
    throw new ItemConflictError(
      `The kept copy at "${liveDupPath}" changed. Scan again before removing this duplicate.`
    );
  };

  if (expected.driveFileId === incomingDriveFileId) {
    targetChanged();
  }

  if (expected.source === 'indexed') {
    if (
      !activeAtPath ||
      activeAtPath.id !== expected.fileId ||
      activeAtPath.account_id !== expected.accountId ||
      activeAtPath.drive_file_id !== expected.driveFileId
    ) {
      targetChanged();
    }
    return { keptAccountId: expected.accountId, keptDriveFileId: expected.driveFileId };
  }

  if (expected.accountId !== accountId) {
    targetChanged();
  }
  if (expected.fileId) {
    const activeById = sqlite
      .prepare('SELECT id, account_id, drive_file_id FROM files WHERE id = ? AND pool_id = ? AND is_trashed = 0 LIMIT 1')
      .get(expected.fileId, poolId) as { id: string; account_id: string; drive_file_id: string } | undefined;
    if (
      !activeById ||
      activeById.account_id !== expected.accountId ||
      activeById.drive_file_id !== expected.driveFileId
    ) {
      targetChanged();
    }
    if (
      activeAtPath &&
      (activeAtPath.id !== expected.fileId ||
        activeAtPath.account_id !== expected.accountId ||
        activeAtPath.drive_file_id !== expected.driveFileId)
    ) {
      targetChanged();
    }
  } else {
    if (activeAtPath) {
      targetChanged();
    }
    const indexedOnAccount = sqlite
      .prepare('SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1')
      .get(accountId, expected.driveFileId);
    if (indexedOnAccount) {
      targetChanged();
    }
  }

  return { keptAccountId: expected.accountId, keptDriveFileId: expected.driveFileId };
}

async function findFallbackUnindexedSibling(
  drive: drive_v3.Drive,
  accountId: string,
  parentId: string,
  incoming: drive_v3.Schema$File,
  requireExactMatch: boolean
): Promise<drive_v3.Schema$File | null> {
  if (!incoming.id || !incoming.name) return null;
  const escapedName = incoming.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  let pageToken: string | undefined = undefined;
  let fallbackCandidate: drive_v3.Schema$File | null = null;
  do {
    const res: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
      drive.files.list({
        q: `'${parentId}' in parents and name = '${escapedName}' and mimeType != '${GOOGLE_FOLDER_MIME}' and trashed = false`,
        fields: `nextPageToken, incompleteSearch, files(${DEDUPLICATE_DRIVE_FIELDS})`,
        pageSize: 100,
        pageToken,
        spaces: 'drive',
        supportsAllDrives: false,
      })
    );
    if (res.data.incompleteSearch === true) {
      throw new ItemConflictError(
        `Google Drive returned incomplete sibling results for "${incoming.name}". Scan again before removing duplicates.`
      );
    }
    for (const candidate of res.data.files || []) {
      if (!candidate.id || candidate.id === incoming.id) continue;
      if (candidate.trashed !== false || candidate.name !== incoming.name) continue;
      if (candidate.parents?.length && !candidate.parents.includes(parentId)) continue;
      if (requireExactMatch) {
        if (evaluateLiveDriveContentMatch(incoming, candidate) === 'identical') {
          return candidate;
        }
      } else if (!fallbackCandidate) {
        fallbackCandidate = candidate;
      }
    }
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken);
  return fallbackCandidate;
}

interface VerifiedDeduplicateTarget {
  driveFileId: string;
  keptAccountId: string;
  keptDriveFileId: string;
  liveDupPath: string;
  resolvedExpectedTarget: ExpectedConflictTarget;
}

function assertDeduplicateLocalInvariants(
  poolId: number,
  accountId: string,
  verified: VerifiedDeduplicateTarget
): void {
  if (
    getPendingOutboxDriveIds(accountId).has(verified.driveFileId) ||
    getPendingOutboxDeleteDriveIds(accountId).has(verified.driveFileId)
  ) {
    throw new ItemConflictError('This file has pending Drive changes. Retry after they finish.');
  }
  if (
    getPendingOutboxDriveIds(verified.keptAccountId).has(verified.keptDriveFileId) ||
    getPendingOutboxDeleteDriveIds(verified.keptAccountId).has(verified.keptDriveFileId)
  ) {
    throw new ItemConflictError('The kept copy has pending Drive changes. Retry after they finish.');
  }
  const activeAtPath = sqlite
    .prepare('SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1')
    .get(poolId, verified.liveDupPath) as { id: string; account_id: string; drive_file_id: string } | undefined;
  validateDeduplicateExpectedTargetInDb(
    poolId,
    accountId,
    verified.driveFileId,
    verified.liveDupPath,
    verified.resolvedExpectedTarget,
    activeAtPath
  );
}

async function revalidateDeduplicateCandidate(
  ctx: DeduplicateRevalidationContext,
  params: {
    driveFileId: string;
    targetVirtualPath?: string;
    expectedTarget?: ExpectedConflictTarget;
    requireExactMatch: boolean;
    onKeptResolved?: (keptAccountId: string, keptDriveFileId: string) => void;
  }
): Promise<VerifiedDeduplicateTarget> {
  const { driveFileId, targetVirtualPath, expectedTarget, requireExactMatch, onKeptResolved } = params;
  const accountId = ctx.account.id;

  assertNoDeduplicateOutboxConflict(
    ctx,
    accountId,
    driveFileId,
    'This file has pending Drive changes. Retry after they finish.'
  );

  if (!ctx.account.rootFolderId) {
    throw new ItemConflictError('Account root folder is not registered. Scan again before removing duplicates.');
  }

  const drive = getDriveClient(accountId);
  const incoming = await fetchLiveDriveFileForDeduplicate(drive, driveFileId);
  if (!incoming) {
    throw new ItemConflictError('This file is no longer in Google Drive. Scan again before removing duplicates.');
  }

  const incomingResolved = await resolveFreshRemoteFilePath(
    drive,
    ctx.account.rootFolderId,
    incoming,
    getContextParentCache(ctx, accountId)
  );
  if (!incomingResolved) {
    throw new ItemConflictError('This file moved or is trashed in Google Drive. Scan again before removing duplicates.');
  }

  const { virtualPath: liveDupPath, parentId: incomingParentId } = incomingResolved;
  if (targetVirtualPath && normalizeVirtualPath(targetVirtualPath) !== liveDupPath) {
    throw new ItemConflictError(
      `The file path at "${normalizeVirtualPath(targetVirtualPath)}" changed in Google Drive. Scan again before removing duplicates.`
    );
  }

  const activeAtPath = sqlite
    .prepare('SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1')
    .get(ctx.poolId, liveDupPath) as { id: string; account_id: string; drive_file_id: string } | undefined;

  let keptAccountId: string;
  let keptDriveFileId: string;
  let resolvedExpectedTarget: ExpectedConflictTarget;

  if (expectedTarget) {
    ({ keptAccountId, keptDriveFileId } = validateDeduplicateExpectedTargetInDb(
      ctx.poolId,
      accountId,
      driveFileId,
      liveDupPath,
      expectedTarget,
      activeAtPath
    ));
    resolvedExpectedTarget = expectedTarget;
  } else {
    const cachedConflict = findCachedConflictItem(accountId, driveFileId);
    if (
      cachedConflict &&
      normalizeVirtualPath(cachedConflict.virtualPath) === liveDupPath &&
      cachedConflict.existingFile.driveFileId &&
      cachedConflict.existingFile.driveFileId !== driveFileId
    ) {
      const candidateExpected: ExpectedConflictTarget = {
        source: cachedConflict.conflictSource,
        fileId: cachedConflict.existingFile.fileId,
        accountId: cachedConflict.existingFile.accountId,
        driveFileId: cachedConflict.existingFile.driveFileId,
      };
      ({ keptAccountId, keptDriveFileId } = validateDeduplicateExpectedTargetInDb(
        ctx.poolId,
        accountId,
        driveFileId,
        liveDupPath,
        candidateExpected,
        activeAtPath
      ));
      resolvedExpectedTarget = candidateExpected;
    } else if (activeAtPath && activeAtPath.drive_file_id !== driveFileId) {
      keptAccountId = activeAtPath.account_id;
      keptDriveFileId = activeAtPath.drive_file_id;
      resolvedExpectedTarget = {
        source: 'indexed',
        fileId: activeAtPath.id,
        accountId: activeAtPath.account_id,
        driveFileId: activeAtPath.drive_file_id,
      };
    } else {
      const sibling = await findFallbackUnindexedSibling(
        drive,
        accountId,
        incomingParentId,
        incoming,
        requireExactMatch
      );
      if (!sibling?.id) {
        throw new ItemConflictError(
          `The kept copy at "${liveDupPath}" is no longer present in Google Drive. Scan again before removing duplicates.`
        );
      }
      keptAccountId = accountId;
      keptDriveFileId = sibling.id;
      const existingModified = sqlite
        .prepare('SELECT id FROM files WHERE pool_id = ? AND account_id = ? AND drive_file_id = ? AND is_trashed = 0 LIMIT 1')
        .get(ctx.poolId, accountId, sibling.id) as { id: string } | undefined;
      resolvedExpectedTarget = {
        source: 'unindexed',
        fileId: existingModified?.id ?? '',
        accountId,
        driveFileId: sibling.id,
      };
    }
  }

  if (keptDriveFileId === driveFileId) {
    throw new ItemConflictError(
      `The kept copy at "${liveDupPath}" resolves to the same Drive file. Scan again before removing duplicates.`
    );
  }

  onKeptResolved?.(keptAccountId, keptDriveFileId);

  assertNoDeduplicateOutboxConflict(
    ctx,
    keptAccountId,
    keptDriveFileId,
    'The kept copy has pending Drive changes. Retry after they finish.'
  );

  const keptAccount = await getContextAccount(ctx, keptAccountId);
  if (!keptAccount || (keptAccount.poolId ?? 1) !== ctx.poolId || !keptAccount.rootFolderId) {
    throw new ItemConflictError(
      `The kept copy at "${liveDupPath}" is no longer in this pool. Scan again before removing duplicates.`
    );
  }

  const keptDrive = getDriveClient(keptAccountId);
  const keptCacheKey = `${keptAccountId}:${keptDriveFileId}`;
  let keptRemote: drive_v3.Schema$File | null;
  if (ctx.keptRemoteCache.has(keptCacheKey)) {
    keptRemote = ctx.keptRemoteCache.get(keptCacheKey) ?? null;
  } else {
    keptRemote = await fetchLiveDriveFileForDeduplicate(keptDrive, keptDriveFileId);
    ctx.keptRemoteCache.set(keptCacheKey, keptRemote);
  }

  if (!keptRemote) {
    throw new ItemConflictError(
      `The kept copy at "${liveDupPath}" is missing in Google Drive. Scan again before removing duplicates.`
    );
  }

  const keptResolved = await resolveFreshRemoteFilePath(
    keptDrive,
    keptAccount.rootFolderId,
    keptRemote,
    getContextParentCache(ctx, keptAccountId)
  );
  if (!keptResolved || keptResolved.virtualPath !== liveDupPath) {
    throw new ItemConflictError(
      `The kept copy at "${liveDupPath}" moved or was trashed in Google Drive. Scan again before removing duplicates.`
    );
  }

  if (requireExactMatch) {
    const match = evaluateLiveDriveContentMatch(incoming, keptRemote);
    if (match !== 'identical') {
      throw new ItemConflictError(
        `The duplicate at "${liveDupPath}" no longer matches the kept copy in Google Drive. Scan again before removing duplicates.`
      );
    }
  }

  return { driveFileId, keptAccountId, keptDriveFileId, liveDupPath, resolvedExpectedTarget };
}

async function executeVerifiedDeduplicateTrash(
  account: Account,
  poolId: number,
  drive: drive_v3.Drive,
  verified: VerifiedDeduplicateTarget,
  requireExactMatch: boolean
): Promise<void> {
  let attempt = 0;
  await withDriveRetry(async () => {
    if (attempt > 0) {
      await revalidateDeduplicateCandidate(createDeduplicateRevalidationContext(account, poolId), {
        driveFileId: verified.driveFileId,
        targetVirtualPath: verified.liveDupPath,
        expectedTarget: verified.resolvedExpectedTarget,
        requireExactMatch,
      });
    }
    attempt += 1;
    assertDeduplicateLocalInvariants(poolId, account.id, verified);
    return drive.files.update(
      {
        fileId: verified.driveFileId,
        requestBody: {
          trashed: true,
          appProperties: getClearedAppPropertiesRequest(),
        },
        supportsAllDrives: false,
      },
      { retry: false }
    );
  });
}

function reserveAvailableCopyPath(targetDir: string, baseName: string, occupiedPaths: Set<string>): string {
  const candidatePath = allocateUniqueVirtualPath({
    targetDir,
    baseName,
    kind: 'file',
    style: 'copy',
    startCounter: 1,
    skipBase: true,
    isTaken: (pathCandidate) => occupiedPaths.has(pathCandidate),
  });
  occupiedPaths.add(candidatePath);
  return candidatePath;
}

export async function resolvePathConflict(
  accountId: string,
  driveFileId: string,
  resolution: ConflictResolutionAction,
  targetVirtualPath?: string,
  replacedDriveFileId?: string,
  expectedTarget?: ExpectedConflictTarget,
  requireExactMatch = true
): Promise<{
  resolution: ConflictResolutionAction;
  accountId: string;
  driveFileId: string;
  virtualPath?: string;
  file?: FileRecord;
  replacedDriveFileId?: string;
}> {
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!account) {
    throw new Error(`Account ${accountId} not registered`);
  }
  const poolId = account.poolId ?? 1;

  if (resolution === 'eject') {
    await performEjectFileToDriveRoot(accountId, driveFileId);
    return { resolution: 'eject', accountId, driveFileId };
  }

  if (resolution === 'deduplicate') {
    let incomingLockKey: string | null = null;
    let keptLockKey: string | null = null;
    try {
      incomingLockKey = acquireMutationLock(accountId, driveFileId);
      const ctx = createDeduplicateRevalidationContext(account, poolId);
      const verified = await revalidateDeduplicateCandidate(ctx, {
        driveFileId,
        targetVirtualPath,
        expectedTarget,
        requireExactMatch,
        onKeptResolved: (keptAccountId, keptDriveFileId) => {
          keptLockKey = acquireKeptLock(keptAccountId, keptDriveFileId);
        },
      });

      const drive = getDriveClient(accountId);
      await executeVerifiedDeduplicateTrash(account, poolId, drive, verified, requireExactMatch);
      await db.delete(files).where(and(eq(files.driveFileId, driveFileId), eq(files.accountId, accountId)));
      clearPendingDriveSync(accountId, driveFileId);
      await refreshAccountLiveQuota(accountId).catch(() => {});
      removeDriveIdFromCachedReport(accountId, driveFileId);
      bumpScanGeneration(accountId);
      return { resolution: 'deduplicate', accountId, driveFileId };
    } catch (err) {
      if (err instanceof ItemConflictError) {
        invalidateDiscrepancyCache(accountId);
      }
      throw err;
    } finally {
      releaseKeptLock(keptLockKey);
      releaseMutationLock(incomingLockKey);
    }
  }

  let incomingLockKey: string | null = null;
  let targetLockKey: string | null = null;

  try {
    incomingLockKey = acquireMutationLock(accountId, driveFileId);

    let validatedTarget = expectedTarget;
    if (resolution === 'replace_existing' && !validatedTarget && targetVirtualPath) {
      const initial = sqlite.prepare(
        'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
      ).get(poolId, normalizeVirtualPath(targetVirtualPath)) as { id: string; account_id: string; drive_file_id: string } | undefined;
      if (initial && initial.drive_file_id !== driveFileId) {
        validatedTarget = { source: 'indexed', fileId: initial.id, accountId: initial.account_id, driveFileId: initial.drive_file_id };
      }
    }

    const actionLabel = resolution === 'keep_both' ? 'keeping both' : 'replacing';
    const drive = getDriveClient(accountId);
    let fileRes: { data: drive_v3.Schema$File };
    try {
      fileRes = await withDriveRetry(() =>
        drive.files.get({
          fileId: driveFileId,
          fields: KEEP_BOTH_DRIVE_FIELDS,
          supportsAllDrives: false,
        })
      );
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        throw new ItemConflictError(`This file is no longer in Google Drive. Scan again before ${actionLabel}.`);
      }
      throw err;
    }

    const remote = fileRes.data;
    if (!remote.id || remote.id !== driveFileId || !remote.name) {
      throw new ItemConflictError(`This file is no longer in Google Drive. Scan again before ${actionLabel}.`);
    }
    const remoteId = remote.id;

    const sizeBytes = Number(remote.size || 0);
    if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
      throw new FileExceedsCeilingError(sizeBytes);
    }
    const checksum = remote.appProperties?.tsubasa_checksum || remote.md5Checksum || remote.sha256Checksum || null;
    const mimeType = remote.mimeType || 'application/octet-stream';

    if (!account.rootFolderId) {
      throw new ItemConflictError(`Account root folder is not registered. Scan again before ${actionLabel}.`);
    }
    const resolvedIncoming = await resolveFreshRemoteFilePath(drive, account.rootFolderId, remote, new Map());
    if (!resolvedIncoming) {
      throw new ItemConflictError(
        `This file moved, has no pool parent, or was trashed in Google Drive. Scan again before ${actionLabel}.`
      );
    }
    if (targetVirtualPath && normalizeVirtualPath(targetVirtualPath) !== resolvedIncoming.virtualPath) {
      throw new ItemConflictError(
        `The file path at "${normalizeVirtualPath(targetVirtualPath)}" changed in Google Drive. Scan again before ${actionLabel}.`
      );
    }

    const resolveNonCollidingFileId = (): string => {
      const candidateId = remote.appProperties?.tsubasa_virtual_id;
      if (!candidateId) return randomUUID();
      const idCollision = sqlite
        .prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1')
        .get(candidateId) as { id: string; drive_file_id: string; account_id: string } | undefined;
      if (!idCollision || (idCollision.drive_file_id === remoteId && idCollision.account_id === accountId)) {
        return candidateId;
      }
      return randomUUID();
    };

    const baseVirtualPath = resolvedIncoming.virtualPath;

    if (resolution === 'keep_both') {
      const parentDir = path.posix.dirname(baseVirtualPath);
      const baseName = path.posix.basename(baseVirtualPath);
      const warmCachedPaths = getCachedDiscrepancyReport(accountId)
        ? collectCachedDiscrepancyPaths(accountId, remoteId)
        : null;
      const extraOccupiedPaths =
        warmCachedPaths ??
        (await listActiveParentSiblingPaths(drive, resolvedIncoming.parentId, parentDir, remoteId));
      let newVirtualPath = '';
      let newFileName = '';
      let fileId = '';
      let snapshot: CommitRollbackSnapshot | null = null;

      sqlite
        .transaction(() => {
          assertNoQueuedConflictWrite(accountId, remoteId);
          const occupiedPaths = buildOccupiedPathsForKeepBoth(poolId, extraOccupiedPaths);
          newVirtualPath = reserveAvailableCopyPath(parentDir, baseName, occupiedPaths);
          newFileName = path.posix.basename(newVirtualPath);
          fileId = resolveNonCollidingFileId();
          snapshot = captureCommitSnapshot(poolId, accountId, remoteId, newVirtualPath, null);
          upsertIndexedFileInCurrentTx({
            poolId,
            accountId,
            driveFileId: remoteId,
            virtualPath: newVirtualPath,
            fileName: newFileName,
            sizeBytes,
            mimeType,
            hash: checksum,
            resolvedFileId: fileId,
          });
          persistCommittedPatch(snapshot, poolId, {
            fileId, driveFileId: remoteId, newName: newFileName, newVirtualPath, checksum,
          });
        })
        .immediate();

      if (snapshot) await applyCommittedPatch(snapshot);

      removeDriveIdFromCachedReport(accountId, driveFileId);
      bumpScanGeneration(accountId);
      const inserted = await db.query.files.findFirst({ where: eq(files.id, fileId) });
      return {
        resolution: 'keep_both',
        accountId,
        driveFileId,
        virtualPath: newVirtualPath,
        file: inserted,
      };
    }

    const existingActive = sqlite.prepare(
      'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0'
    ).get(poolId, baseVirtualPath) as { id: string; account_id: string; drive_file_id: string } | undefined;
    const targetChanged: () => never = () => {
      throw new ItemConflictError(`The conflict target at "${baseVirtualPath}" changed. Scan again before replacing it.`);
    };
    if (validatedTarget?.driveFileId === remoteId && validatedTarget.accountId === accountId) targetChanged();
    if (validatedTarget?.source === 'indexed' && (
      !existingActive || existingActive.id !== validatedTarget.fileId ||
      existingActive.account_id !== validatedTarget.accountId || existingActive.drive_file_id !== validatedTarget.driveFileId
    )) targetChanged();
    if (validatedTarget?.source === 'unindexed' && existingActive) targetChanged();
    let replacedTarget: {
      id: string; accountId: string; driveFileId: string; virtualPath: string;
      expectedName?: string; expectedParents?: string[];
    } | null = null;
    if (existingActive && (existingActive.drive_file_id !== remoteId || existingActive.account_id !== accountId)) {
      if (replacedDriveFileId && replacedDriveFileId !== existingActive.drive_file_id) targetChanged();
      replacedTarget = {
        id: existingActive.id, accountId: existingActive.account_id,
        driveFileId: existingActive.drive_file_id, virtualPath: baseVirtualPath,
      };
    } else if (!existingActive) {
      let candidateSiblingDriveId = validatedTarget?.driveFileId ?? replacedDriveFileId ??
        findCachedSiblingAtPath(accountId, baseVirtualPath, remoteId)?.driveFileId;
      if (!candidateSiblingDriveId && !getCachedDiscrepancyReport(accountId)) {
        await scanAccountDiscrepancies(accountId, true);
        candidateSiblingDriveId = findCachedSiblingAtPath(accountId, baseVirtualPath, remoteId)?.driveFileId;
      }
      if (candidateSiblingDriveId && candidateSiblingDriveId !== remoteId) {
        if (validatedTarget && validatedTarget.accountId !== accountId) targetChanged();
        const indexedSibling = sqlite.prepare('SELECT id FROM files WHERE drive_file_id = ? AND account_id = ? LIMIT 1')
          .get(candidateSiblingDriveId, accountId);
        if (indexedSibling) targetChanged();
        let sibling: drive_v3.Schema$File;
        try {
          sibling = (await withDriveRetry(() => drive.files.get({
            fileId: candidateSiblingDriveId, fields: 'id, name, mimeType, parents, trashed', supportsAllDrives: false,
          }))).data;
        } catch {
          targetChanged();
        }
        if (sibling.id !== candidateSiblingDriveId || !sibling.name) targetChanged();
        const resolvedSibling = await resolveFreshRemoteFilePath(drive, account.rootFolderId, sibling, new Map());
        if (!resolvedSibling || resolvedSibling.virtualPath !== baseVirtualPath) targetChanged();
        replacedTarget = {
          id: '', accountId, driveFileId: candidateSiblingDriveId, virtualPath: baseVirtualPath,
          expectedName: sibling.name, expectedParents: sibling.parents ?? [],
        };
      } else if (validatedTarget) targetChanged();
    }

    if (replacedTarget) {
      targetLockKey = acquireMutationLock(replacedTarget.accountId, replacedTarget.driveFileId);
    }

    const hadSiblingConflicts = hasOtherCachedConflictAtPath(accountId, baseVirtualPath, remoteId);
    const fileName = path.posix.basename(baseVirtualPath);
    let fileId = '';
    let snapshot: CommitRollbackSnapshot | null = null;

    sqlite
      .transaction(() => {
        const currentActive = sqlite
          .prepare(
            'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
          )
          .get(poolId, baseVirtualPath) as { id: string; account_id: string; drive_file_id: string } | undefined;

        if (replacedTarget?.id) {
          if (!currentActive || currentActive.id !== replacedTarget.id ||
            currentActive.drive_file_id !== replacedTarget.driveFileId || currentActive.account_id !== replacedTarget.accountId) {
            targetChanged();
          }
        } else if (currentActive && (currentActive.drive_file_id !== remoteId || currentActive.account_id !== accountId)) {
          targetChanged();
        }
        if (replacedTarget && !replacedTarget.id && sqlite.prepare(
          'SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1'
        ).get(replacedTarget.accountId, replacedTarget.driveFileId)) targetChanged();
        if (replacedTarget) assertNoQueuedConflictWrite(replacedTarget.accountId, replacedTarget.driveFileId);

        assertNoQueuedConflictWrite(accountId, remoteId);
        fileId = resolveNonCollidingFileId();
        snapshot = captureCommitSnapshot(poolId, accountId, remoteId, baseVirtualPath, replacedTarget?.id || null);
        upsertIndexedFileInCurrentTx({
          poolId,
          accountId,
          driveFileId: remoteId,
          virtualPath: baseVirtualPath,
          fileName,
          sizeBytes,
          mimeType,
          hash: checksum,
          resolvedFileId: fileId,
          replacedActiveFile: replacedTarget,
        });
        persistCommittedPatch(snapshot, poolId, {
          fileId, driveFileId: remoteId, newName: fileName, newVirtualPath: baseVirtualPath, checksum,
          ...(replacedTarget ? { conditionalTrash: { ...replacedTarget, fileId: replacedTarget.id || replacedTarget.driveFileId, poolId } } : {}),
        });
      })
      .immediate();

    if (snapshot) await applyCommittedPatch(snapshot);
    const targetToTrash = replacedTarget as { id: string; accountId: string; driveFileId: string; virtualPath: string } | null;

    removeDriveIdFromCachedReport(accountId, driveFileId);
    if (targetToTrash && targetToTrash.accountId === accountId) {
      removeDriveIdFromCachedReport(accountId, targetToTrash.driveFileId);
    }
    if (hadSiblingConflicts) {
      invalidateDiscrepancyCache(accountId);
    } else {
      bumpScanGeneration(accountId);
    }
    const inserted = await db.query.files.findFirst({ where: eq(files.id, fileId) });
    return {
      resolution: 'replace_existing',
      accountId,
      driveFileId,
      virtualPath: baseVirtualPath,
      file: inserted,
      ...(targetToTrash ? { replacedDriveFileId: targetToTrash.driveFileId } : {}),
    };
  } catch (err) {
    if (err instanceof ItemConflictError) {
      invalidateDiscrepancyCache(accountId);
    }
    throw err;
  } finally {
    releaseMutationLock(targetLockKey);
    releaseMutationLock(incomingLockKey);
  }
}

export async function resolvePathConflictsBatch(
  accountId: string,
  items: BatchConflictItemInput[],
  resolution: 'keep_both' | 'deduplicate'
): Promise<{
  resolvedCount: number;
  failedCount: number;
  results: BatchConflictResolutionItemResult[];
}> {
  if (items.length === 0) {
    return { resolvedCount: 0, failedCount: 0, results: [] };
  }

  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  if (!account) {
    throw new Error(`Account ${accountId} not registered`);
  }
  const poolId = account.poolId ?? 1;
  const drive = getDriveClient(accountId);

  const results: BatchConflictResolutionItemResult[] = new Array(items.length);

  if (resolution === 'keep_both') {
    interface ResolvedKeepBothMeta {
      index: number;
      driveFileId: string;
      baseVirtualPath: string;
      parentId: string;
      parentDir: string;
      sizeBytes: number;
      mimeType: string;
      checksum: string | null;
      candidateId?: string;
    }

    const warmReport = getCachedDiscrepancyReport(accountId);
    const warmCachedPaths = warmReport ? collectCachedDiscrepancyPaths(accountId) : null;
    const resolvedMetas: ResolvedKeepBothMeta[] = [];
    let anyConflictFailure = false;

    const lockedFetchEntries: Array<{
      index: number;
      driveFileId: string;
      targetVirtualPath?: string;
      lockKey: string;
    }> = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      try {
        const lockKey = acquireMutationLock(accountId, item.driveFileId);
        lockedFetchEntries.push({
          index,
          driveFileId: item.driveFileId,
          targetVirtualPath: item.targetVirtualPath,
          lockKey,
        });
      } catch (err) {
        anyConflictFailure = true;
        results[index] = {
          driveFileId: item.driveFileId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'ITEM_EXISTS',
        };
      }
    }

    try {
      const parentCache = new Map<string, string | null>();
      await runBoundedConcurrency(lockedFetchEntries, DRIVE_BATCH_CONCURRENCY, async (entry) => {
        try {
          if (!account.rootFolderId) {
            throw new ItemConflictError('Account root folder is not registered. Scan again before keeping both.');
          }
          let fileRes: { data: drive_v3.Schema$File };
          try {
            fileRes = await withDriveRetry(() =>
              drive.files.get({
                fileId: entry.driveFileId,
                fields: KEEP_BOTH_DRIVE_FIELDS,
                supportsAllDrives: false,
              })
            );
          } catch (err) {
            if (isDriveNotFoundError(err)) {
              throw new ItemConflictError('This file is no longer in Google Drive. Scan again before keeping both.');
            }
            throw err;
          }
          const remote = fileRes.data;
          if (!remote.id || remote.id !== entry.driveFileId || !remote.name) {
            throw new ItemConflictError('This file is no longer in Google Drive. Scan again before keeping both.');
          }

          const resolved = await resolveFreshRemoteFilePath(drive, account.rootFolderId, remote, parentCache);
          if (!resolved) {
            throw new ItemConflictError(
              'This file moved, has no pool parent, or was trashed in Google Drive. Scan again before keeping both.'
            );
          }
          if (entry.targetVirtualPath && normalizeVirtualPath(entry.targetVirtualPath) !== resolved.virtualPath) {
            throw new ItemConflictError(
              `The file path at "${normalizeVirtualPath(entry.targetVirtualPath)}" changed in Google Drive. Scan again before keeping both.`
            );
          }

          const remoteSizeBytes = Number(remote.size || 0);
          if (remoteSizeBytes > MAX_SINGLE_FILE_BYTES) {
            throw new FileExceedsCeilingError(remoteSizeBytes);
          }

          resolvedMetas.push({
            index: entry.index,
            driveFileId: remote.id,
            baseVirtualPath: resolved.virtualPath,
            parentId: resolved.parentId,
            parentDir: path.posix.dirname(resolved.virtualPath),
            sizeBytes: remoteSizeBytes,
            mimeType: remote.mimeType || 'application/octet-stream',
            checksum: remote.appProperties?.tsubasa_checksum || remote.md5Checksum || remote.sha256Checksum || null,
            candidateId: remote.appProperties?.tsubasa_virtual_id || undefined,
          });
        } catch (err) {
          if (err instanceof ItemConflictError) {
            anyConflictFailure = true;
            results[entry.index] = {
              driveFileId: entry.driveFileId,
              success: false,
              error: err.message,
              code: 'ITEM_EXISTS',
            };
          } else {
            results[entry.index] = {
              driveFileId: entry.driveFileId,
              success: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      });

      let extraOccupiedPaths: Set<string> | undefined = warmCachedPaths ?? undefined;
      let commitMetas = resolvedMetas;

      if (!warmCachedPaths && resolvedMetas.length > 0) {
        const uniqueParents = new Map<string, { parentId: string; parentDir: string }>();
        for (const meta of resolvedMetas) {
          const key = `${meta.parentId}\0${meta.parentDir}`;
          if (!uniqueParents.has(key)) {
            uniqueParents.set(key, { parentId: meta.parentId, parentDir: meta.parentDir });
          }
        }

        const liveSiblingPaths = new Set<string>();
        const failedParents = new Map<string, { message: string; isConflict: boolean }>();

        if (uniqueParents.size > 0) {
          await runBoundedConcurrency(
            Array.from(uniqueParents.entries()),
            DRIVE_BATCH_CONCURRENCY,
            async ([key, { parentId, parentDir }]) => {
              try {
                const siblingPaths = await listActiveParentSiblingPaths(drive, parentId, parentDir);
                for (const siblingPath of siblingPaths) {
                  liveSiblingPaths.add(siblingPath);
                }
              } catch (err) {
                failedParents.set(key, {
                  message: err instanceof Error ? err.message : String(err),
                  isConflict: err instanceof ItemConflictError,
                });
              }
            }
          );
        }

        extraOccupiedPaths = liveSiblingPaths;
        if (failedParents.size > 0) {
          commitMetas = [];
          for (const meta of resolvedMetas) {
            const key = `${meta.parentId}\0${meta.parentDir}`;
            const failure = failedParents.get(key);
            if (failure) {
              if (failure.isConflict) {
                anyConflictFailure = true;
              }
              results[meta.index] = {
                driveFileId: meta.driveFileId,
                success: false,
                error: failure.message,
                ...(failure.isConflict ? { code: 'ITEM_EXISTS' } : {}),
              };
            } else {
              commitMetas.push(meta);
            }
          }
        }
      }

      interface CommittedKeepBothItem {
        index: number;
        driveFileId: string;
        fileId: string;
        newVirtualPath: string;
        newFileName: string;
        sizeBytes: number;
        mimeType: string;
        checksum: string | null;
        snapshot: CommitRollbackSnapshot;
      }

      commitMetas.sort((a, b) => a.index - b.index);
      const committedItems: CommittedKeepBothItem[] = [];

      if (commitMetas.length > 0) {
        const selectIdCollisionStmt = sqlite.prepare(
          'SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1'
        );
        const ensuredFolders = new Set<string>();
        const trashSuffix = `.trashed-${Date.now()}`;

        sqlite
          .transaction(() => {
            const occupiedPaths = buildOccupiedPathsForKeepBoth(poolId, extraOccupiedPaths);
            const queuedDriveIds = getPendingOutboxDriveIds(accountId);
            const reservedFileIds = new Set<string>();

            for (const meta of commitMetas) {
              const parentDir = meta.parentDir;
              const baseName = path.posix.basename(meta.baseVirtualPath);
              const newVirtualPath = reserveAvailableCopyPath(parentDir, baseName, occupiedPaths);
              const newFileName = path.posix.basename(newVirtualPath);

              let fileId = meta.candidateId || randomUUID();
              if (meta.candidateId) {
                const collision = selectIdCollisionStmt.get(meta.candidateId) as
                  | { id: string; drive_file_id: string; account_id: string }
                  | undefined;
                if (
                  reservedFileIds.has(meta.candidateId) ||
                  (collision && (collision.drive_file_id !== meta.driveFileId || collision.account_id !== accountId))
                ) {
                  fileId = randomUUID();
                }
              }
              reservedFileIds.add(fileId);

              const snapshot = captureCommitSnapshot(poolId, accountId, meta.driveFileId, newVirtualPath, null);
              try {
                assertNoQueuedConflictWrite(accountId, meta.driveFileId, queuedDriveIds);
                upsertIndexedFileInCurrentTx({
                  poolId,
                  accountId,
                  driveFileId: meta.driveFileId,
                  virtualPath: newVirtualPath,
                  fileName: newFileName,
                  sizeBytes: meta.sizeBytes,
                  mimeType: meta.mimeType,
                  hash: meta.checksum,
                  resolvedFileId: fileId,
                  trashSuffix,
                  ensuredFolders,
                });
                persistCommittedPatch(snapshot, poolId, {
                  fileId, driveFileId: meta.driveFileId, newName: newFileName, newVirtualPath, checksum: meta.checksum,
                });
                queuedDriveIds.add(meta.driveFileId);
                committedItems.push({
                  index: meta.index,
                  driveFileId: meta.driveFileId,
                  fileId,
                  newVirtualPath,
                  newFileName,
                  sizeBytes: meta.sizeBytes,
                  mimeType: meta.mimeType,
                  checksum: meta.checksum,
                  snapshot,
                });
              } catch (err) {
                if (err instanceof ItemConflictError) {
                  anyConflictFailure = true;
                  results[meta.index] = {
                    driveFileId: meta.driveFileId,
                    success: false,
                    error: err.message,
                    code: 'ITEM_EXISTS',
                  };
                  continue;
                }
                throw err;
              }
            }
          })
          .immediate();
      }

      claimInlineOutboxEntries(committedItems.map((item) => item.snapshot.outboxId));
      const finalizedItems: CommittedKeepBothItem[] = [];
      await runBoundedConcurrency(committedItems, DRIVE_BATCH_CONCURRENCY, async (item) => {
        try {
          await applyCommittedPatch(item.snapshot);
          finalizedItems.push(item);
          results[item.index] = {
            driveFileId: item.driveFileId,
            success: true,
            virtualPath: item.newVirtualPath,
          };
        } catch (err) {
          results[item.index] = {
            driveFileId: item.driveFileId,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      });

      if (anyConflictFailure) {
        invalidateDiscrepancyCache(accountId);
      } else if (finalizedItems.length > 0) {
        for (const item of finalizedItems) {
          removeDriveIdFromCachedReport(accountId, item.driveFileId);
        }
        bumpScanGeneration(accountId);
      }
    } finally {
      for (const entry of lockedFetchEntries) {
        releaseMutationLock(entry.lockKey);
      }
    }
  } else {
    const idCounts = new Map<string, number>();
    for (const item of items) {
      idCounts.set(item.driveFileId, (idCounts.get(item.driveFileId) ?? 0) + 1);
    }

    const allIncomingIds = new Set(idCounts.keys());
    const mutualBlockedIds = new Set<string>();
    for (const item of items) {
      if (
        item.expectedTarget &&
        item.expectedTarget.accountId === accountId &&
        allIncomingIds.has(item.expectedTarget.driveFileId)
      ) {
        mutualBlockedIds.add(item.driveFileId);
        mutualBlockedIds.add(item.expectedTarget.driveFileId);
      }
    }

    let anyConflictFailure = false;
    const lockedEntries: Array<{ index: number; item: BatchConflictItemInput; lockKey: string }> = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if ((idCounts.get(item.driveFileId) ?? 0) > 1) {
        anyConflictFailure = true;
        results[index] = {
          driveFileId: item.driveFileId,
          success: false,
          error: 'Duplicate file ID in conflict resolution batch',
          code: 'ITEM_EXISTS',
        };
        continue;
      }
      if (mutualBlockedIds.has(item.driveFileId)) {
        anyConflictFailure = true;
        results[index] = {
          driveFileId: item.driveFileId,
          success: false,
          error: 'Cannot trash a file that is the kept copy for another item in this batch.',
          code: 'ITEM_EXISTS',
        };
        continue;
      }
      try {
        const lockKey = acquireMutationLock(accountId, item.driveFileId);
        lockedEntries.push({ index, item, lockKey });
      } catch (err) {
        anyConflictFailure = true;
        results[index] = {
          driveFileId: item.driveFileId,
          success: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'ITEM_EXISTS',
        };
      }
    }

    const succeededDriveIds: string[] = [];

    try {
      await runBoundedConcurrency(lockedEntries, DRIVE_BATCH_CONCURRENCY, async ({ index, item }) => {
        let keptLockKey: string | null = null;
        try {
          const itemCtx = createDeduplicateRevalidationContext(account, poolId);
          const verified = await revalidateDeduplicateCandidate(itemCtx, {
            driveFileId: item.driveFileId,
            targetVirtualPath: item.targetVirtualPath,
            expectedTarget: item.expectedTarget,
            requireExactMatch: true,
            onKeptResolved: (keptAccountId, keptDriveFileId) => {
              if (keptAccountId === accountId && allIncomingIds.has(keptDriveFileId)) {
                throw new ItemConflictError(
                  'Cannot trash a file that is the kept copy for another item in this batch.'
                );
              }
              keptLockKey = acquireKeptLock(keptAccountId, keptDriveFileId);
            },
          });

          await executeVerifiedDeduplicateTrash(account, poolId, drive, verified, true);
          succeededDriveIds.push(item.driveFileId);
          results[index] = { driveFileId: item.driveFileId, success: true };
        } catch (err) {
          if (err instanceof ItemConflictError) {
            anyConflictFailure = true;
            results[index] = {
              driveFileId: item.driveFileId,
              success: false,
              error: err.message,
              code: 'ITEM_EXISTS',
            };
          } else {
            results[index] = {
              driveFileId: item.driveFileId,
              success: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        } finally {
          releaseKeptLock(keptLockKey);
        }
      });
    } finally {
      for (const entry of lockedEntries) {
        releaseMutationLock(entry.lockKey);
      }
    }

    if (succeededDriveIds.length > 0) {
      const deleteByDriveIdStmt = sqlite.prepare('DELETE FROM files WHERE drive_file_id = ? AND account_id = ?');
      sqlite.transaction(() => {
        for (const driveFileId of succeededDriveIds) {
          deleteByDriveIdStmt.run(driveFileId, accountId);
          clearPendingDriveSync(accountId, driveFileId);
        }
      })();
    }

    if (anyConflictFailure) {
      invalidateDiscrepancyCache(accountId);
    } else if (succeededDriveIds.length > 0) {
      for (const driveFileId of succeededDriveIds) {
        removeDriveIdFromCachedReport(accountId, driveFileId);
      }
      bumpScanGeneration(accountId);
    }

    if (succeededDriveIds.length > 0) {
      await refreshAccountLiveQuota(accountId).catch(() => {});
    }
  }

  let resolvedCount = 0;
  let failedCount = 0;
  for (const r of results) {
    if (r.success) resolvedCount++;
    else failedCount++;
  }

  return { resolvedCount, failedCount, results };
}
