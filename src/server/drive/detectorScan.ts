import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { drive_v3 } from 'googleapis';
import { db, sqlite } from '../db/index.js';
import { accounts, files, type Account, type FileRecord } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';
import { getDriveClient } from './client.js';
import { scaleDriveDelayMs } from './endpoint.js';
import { resolvePoolDriveFolderName } from './poolRegistry.js';
import { CLEARED_TSUBASA_APP_PROPERTIES, buildTsubasaAppProperties } from './appProperties.js';
import { resolveRemoteFolderTree, resolveRemoteParentPath } from './remoteTree.js';
import {
  evaluateFileContentMatch,
  formatDriveErrorMessage,
  isDriveNotFoundError,
  ItemConflictError,
  withDriveRetry,
  runBoundedConcurrency,
} from './errors.js';
import { displaceTrashedFileAtPath } from './operationsDb.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { MAX_SINGLE_FILE_BYTES } from '../storage/index.js';
import {
  ensureLocalParentFolders,
  insertFolderRecord,
  formatFolderId,
  extractFolderPaths,
  upsertFileStmt,
  pendingAppPropertyDriveIds,
} from './sync.js';
import { enqueueDriveOutbox, scheduleOutboxDrain } from './outbox.js';
import {
  getPendingDriveSyncDriveIds,
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
} from './outboxQueue.js';
import { getTransferInFlightUploadPathsSnapshot } from './transfer.js';
import { getResumableUploadDebugSnapshot } from './resumableUpload.js';
import {
  DISCREPANCY_CACHE_TTL_MS,
  discrepancyCache,
  inFlightScans,
  scanGenerationByAccount,
  driveFileParentsCache,
  bumpScanGeneration,
  getCachedDiscrepancyReport,
  removeDriveIdFromCachedReport,
} from './discrepancyCache.js';

// Google Drive clears appProperties keys when set to null, but googleapis types values as string.
export function getClearedAppPropertiesRequest(): Record<string, string> {
  return CLEARED_TSUBASA_APP_PROPERTIES as unknown as Record<string, string>;
}

export interface ExternalFileDiscrepancy {
  driveFileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  discrepancyType: 'unindexed' | 'modified' | 'over_ceiling';
}

export type ConflictSource = 'indexed' | 'unindexed';

export interface PathConflictDiscrepancy {
  driveFileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  modifiedTime: string | null;
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  discrepancyType: 'conflict';
  conflictSource: ConflictSource;
  isExactDuplicate: boolean;
  existingFile: {
    fileId: string;
    driveFileId: string;
    accountId: string;
    accountEmail: string;
    accountDisplayName: string;
    sizeBytes: number;
    hash: string | null;
    updatedAt: string | null;
  };
}

export interface MissingFileDiscrepancy {
  fileId: string;
  driveFileId: string;
  virtualPath: string;
  accountId: string;
}

export interface DiscrepancyReport {
  accountId: string;
  poolFolderName: string;
  scannedFiles: number;
  conflicts: PathConflictDiscrepancy[];
  unindexed: ExternalFileDiscrepancy[];
  modified: ExternalFileDiscrepancy[];
  overCeiling: ExternalFileDiscrepancy[];
  missingRemote: MissingFileDiscrepancy[];
}

export interface PreScannedExternalFile {
  name?: string;
  sizeBytes?: number;
  mimeType?: string;
  hash?: string | null;
}

export interface AppPropertyStamp {
  driveFileId: string;
  fileId: string;
}

export interface CommitIndexedFileParams {
  poolId: number;
  accountId: string;
  driveFileId: string;
  virtualPath: string;
  fileName?: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  preferredFileId?: string;
  resolvedFileId?: string;
  trashSuffix?: string;
  ensuredFolders?: Set<string>;
  markPendingDriveSync?: boolean;
  replacedActiveFile?: { id: string; accountId: string; driveFileId: string; virtualPath?: string } | null;
  enqueueTrashForReplaced?: boolean;
}

const SCAN_CHUNK_CONCURRENCY = 5;
export const DRIVE_BATCH_CONCURRENCY = 10;
const PENDING_SYNC_RETRY_DELAY_MS = 60_000;
const PENDING_SYNC_GRACE_WINDOW_MS = 30_000;

type SqliteStmt = Database.Statement<unknown[], unknown>;

let _upsertPendingDriveSyncStmt: SqliteStmt | null = null;
function getUpsertPendingDriveSyncStmt(): SqliteStmt {
  if (!_upsertPendingDriveSyncStmt) {
    _upsertPendingDriveSyncStmt = sqlite.prepare(`
      INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at)
      VALUES (?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(account_id, drive_file_id) DO UPDATE SET
        virtual_path = excluded.virtual_path,
        file_id = excluded.file_id,
        attempts = 0,
        last_error = NULL,
        next_retry_at = excluded.next_retry_at
    `);
  }
  return _upsertPendingDriveSyncStmt;
}

let _deletePendingDriveSyncStmt: SqliteStmt | null = null;
function getDeletePendingDriveSyncStmt(): SqliteStmt {
  if (!_deletePendingDriveSyncStmt) {
    _deletePendingDriveSyncStmt = sqlite.prepare(
      'DELETE FROM pending_drive_sync WHERE account_id = ? AND drive_file_id = ?'
    );
  }
  return _deletePendingDriveSyncStmt;
}

let _markPendingDriveSyncFailedStmt: SqliteStmt | null = null;
function getMarkPendingDriveSyncFailedStmt(): SqliteStmt {
  if (!_markPendingDriveSyncFailedStmt) {
    _markPendingDriveSyncFailedStmt = sqlite.prepare(`
      UPDATE pending_drive_sync
      SET attempts = attempts + 1, last_error = ?, next_retry_at = ?
      WHERE account_id = ? AND drive_file_id = ?
    `);
  }
  return _markPendingDriveSyncFailedStmt;
}

let _selectActiveByPathStmt: SqliteStmt | null = null;
function getSelectActiveByPathStmt(): SqliteStmt {
  if (!_selectActiveByPathStmt) {
    _selectActiveByPathStmt = sqlite.prepare(
      'SELECT id, account_id, drive_file_id FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
    );
  }
  return _selectActiveByPathStmt;
}

let _selectIdByDriveIdStmt: SqliteStmt | null = null;
function getSelectIdByDriveIdStmt(): SqliteStmt {
  if (!_selectIdByDriveIdStmt) {
    _selectIdByDriveIdStmt = sqlite.prepare(
      'SELECT id FROM files WHERE drive_file_id = ? AND account_id = ? LIMIT 1'
    );
  }
  return _selectIdByDriveIdStmt;
}

let _deleteByDriveIdStmt: SqliteStmt | null = null;
function getDeleteByDriveIdStmt(): SqliteStmt {
  if (!_deleteByDriveIdStmt) {
    _deleteByDriveIdStmt = sqlite.prepare('DELETE FROM files WHERE drive_file_id = ? AND account_id = ?');
  }
  return _deleteByDriveIdStmt;
}

let _deleteByIdStmt: SqliteStmt | null = null;
function getDeleteByIdStmt(): SqliteStmt {
  if (!_deleteByIdStmt) {
    _deleteByIdStmt = sqlite.prepare('DELETE FROM files WHERE id = ?');
  }
  return _deleteByIdStmt;
}

let _selectIdOwnerStmt: SqliteStmt | null = null;
function getSelectIdOwnerStmt(): SqliteStmt {
  if (!_selectIdOwnerStmt) {
    _selectIdOwnerStmt = sqlite.prepare('SELECT id, drive_file_id, account_id FROM files WHERE id = ? LIMIT 1');
  }
  return _selectIdOwnerStmt;
}

let _selectActiveAccountFilesStmt: SqliteStmt | null = null;
function getSelectActiveAccountFilesStmt(): SqliteStmt {
  if (!_selectActiveAccountFilesStmt) {
    _selectActiveAccountFilesStmt = sqlite.prepare(
      'SELECT id, drive_file_id, virtual_path FROM files WHERE pool_id = ? AND account_id = ? AND is_trashed = 0'
    );
  }
  return _selectActiveAccountFilesStmt;
}

export function clearPendingDriveSync(accountId: string, driveFileId: string): void {
  pendingAppPropertyDriveIds.delete(driveFileId);
  if (sqlite.open) {
    getDeletePendingDriveSyncStmt().run(accountId, driveFileId);
  }
}

export function resetDetectorScanStmtsForTests(): void {
  _upsertPendingDriveSyncStmt = null;
  _deletePendingDriveSyncStmt = null;
  _markPendingDriveSyncFailedStmt = null;
  _selectActiveByPathStmt = null;
  _selectIdByDriveIdStmt = null;
  _deleteByDriveIdStmt = null;
  _deleteByIdStmt = null;
  _selectIdOwnerStmt = null;
  _selectActiveAccountFilesStmt = null;
}

export function upsertIndexedFileInCurrentTx(params: CommitIndexedFileParams): string {
  const {
    poolId,
    accountId,
    driveFileId,
    virtualPath,
    fileName,
    sizeBytes,
    mimeType,
    hash,
    preferredFileId,
    resolvedFileId,
    trashSuffix,
    ensuredFolders,
    markPendingDriveSync,
    replacedActiveFile,
    enqueueTrashForReplaced,
  } = params;

  if (replacedActiveFile && replacedActiveFile.driveFileId !== driveFileId) {
    if (replacedActiveFile.id) {
      getDeleteByIdStmt().run(replacedActiveFile.id);
    }
    if (enqueueTrashForReplaced) {
      enqueueDriveOutbox([
        {
          accountId: replacedActiveFile.accountId,
          poolId,
          opType: 'file_trash',
          driveFileId: replacedActiveFile.driveFileId,
          payload: {
            fileId: replacedActiveFile.id || replacedActiveFile.driveFileId,
            driveFileId: replacedActiveFile.driveFileId,
            clearAppProperties: true,
            virtualPath: replacedActiveFile.virtualPath ?? virtualPath,
          },
        },
      ]);
    }
  }

  const activeOccupant = getSelectActiveByPathStmt().get(poolId, virtualPath) as
    | { id: string; account_id: string; drive_file_id: string }
    | undefined;
  if (
    activeOccupant &&
    (activeOccupant.account_id !== accountId || activeOccupant.drive_file_id !== driveFileId)
  ) {
    throw new ItemConflictError(`An active file already exists at "${virtualPath}"`);
  }

  const existingByDrive = resolvedFileId
    ? undefined
    : (getSelectIdByDriveIdStmt().get(driveFileId, accountId) as { id: string } | undefined);

  getDeleteByDriveIdStmt().run(driveFileId, accountId);
  displaceTrashedFileAtPath(poolId, virtualPath, { suffix: trashSuffix });

  if (ensuredFolders) {
    const folderPaths = extractFolderPaths(virtualPath);
    for (let i = folderPaths.length - 1; i >= 0; i--) {
      if (ensuredFolders.has(folderPaths[i])) continue;
      insertFolderRecord(folderPaths[i], poolId);
      ensuredFolders.add(folderPaths[i]);
    }
  } else {
    ensureLocalParentFolders(virtualPath, poolId);
  }

  let fileId = resolvedFileId;
  if (!fileId) {
    const candidateId = preferredFileId || existingByDrive?.id || driveFileId;
    const idCollision = getSelectIdOwnerStmt().get(candidateId) as
      | { id: string; drive_file_id: string; account_id: string }
      | undefined;
    fileId =
      idCollision && (idCollision.drive_file_id !== driveFileId || idCollision.account_id !== accountId)
        ? randomUUID()
        : candidateId;
  }

  const parentDir = path.posix.dirname(virtualPath);
  const folderId = parentDir === '/' || parentDir === '.' ? null : formatFolderId(poolId, parentDir);

  upsertFileStmt.run(
    fileId,
    poolId,
    virtualPath,
    fileName ?? path.posix.basename(virtualPath),
    sizeBytes,
    mimeType,
    hash,
    accountId,
    driveFileId,
    folderId,
    0
  );

  if (markPendingDriveSync) {
    // Grace window avoids racing the immediate background stampAcceptedAppProperties call.
    getUpsertPendingDriveSyncStmt().run(
      accountId,
      driveFileId,
      virtualPath,
      fileId,
      Date.now() + scaleDriveDelayMs(PENDING_SYNC_GRACE_WINDOW_MS)
    );
  }

  return fileId;
}

export function commitIndexedFileTx(params: CommitIndexedFileParams): string {
  return sqlite.transaction(() => upsertIndexedFileInCurrentTx(params))();
}

export async function stampAcceptedAppProperties(accountId: string, stamps: AppPropertyStamp[]): Promise<void> {
  let anyFailed = false;
  const retryDelayMs = scaleDriveDelayMs(PENDING_SYNC_RETRY_DELAY_MS);
  try {
    const drive = getDriveClient(accountId);
    await runBoundedConcurrency(stamps, DRIVE_BATCH_CONCURRENCY, async (stamp) => {
      try {
        await withDriveRetry(() =>
          drive.files.update({
            fileId: stamp.driveFileId,
            requestBody: {
              appProperties: buildTsubasaAppProperties({
                virtualId: stamp.fileId,
              }),
            },
            supportsAllDrives: false,
          })
        );
        if (sqlite.open) {
          getDeletePendingDriveSyncStmt().run(accountId, stamp.driveFileId);
        }
      } catch (err) {
        if (isDriveNotFoundError(err)) {
          if (sqlite.open) {
            getDeletePendingDriveSyncStmt().run(accountId, stamp.driveFileId);
          }
          return;
        }
        anyFailed = true;
        const message = formatDriveErrorMessage(err);
        if (sqlite.open) {
          getMarkPendingDriveSyncFailedStmt().run(
            message,
            Date.now() + retryDelayMs,
            accountId,
            stamp.driveFileId
          );
        }
        console.warn(`Failed to stamp appProperties on ${stamp.driveFileId} (${accountId}):`, err);
      } finally {
        pendingAppPropertyDriveIds.delete(stamp.driveFileId);
      }
    });
    if (anyFailed) {
      scheduleOutboxDrain(retryDelayMs);
    }
  } catch (err) {
    const message = formatDriveErrorMessage(err);
    const nextRetryAt = Date.now() + retryDelayMs;
    console.warn(`Failed to initialize Drive client for appProperties stamp (${accountId}):`, err);
    for (const stamp of stamps) {
      if (sqlite.open) {
        getMarkPendingDriveSyncFailedStmt().run(message, nextRetryAt, accountId, stamp.driveFileId);
      }
      pendingAppPropertyDriveIds.delete(stamp.driveFileId);
    }
    if (stamps.length > 0) {
      scheduleOutboxDrain(retryDelayMs);
    }
  }
}

export async function performEjectFileToDriveRoot(accountId: string, driveFileId: string): Promise<void> {
  const account = await db.query.accounts.findFirst({
    where: eq(accounts.id, accountId),
  });

  if (!account || !account.rootFolderId) {
    throw new Error(`Account ${accountId} does not have a registered root folder`);
  }

  const drive = getDriveClient(accountId);
  driveFileParentsCache.delete(`${accountId}:${driveFileId}`);

  // Always read live parents so an external folder move after the last scan cannot leave the file in the pool.
  const fileRes = await withDriveRetry(() =>
    drive.files.get({
      fileId: driveFileId,
      fields: 'parents',
      supportsAllDrives: false,
    })
  );
  const currentParents = fileRes.data.parents || [];
  const removableParents = currentParents.filter((parentId) => parentId !== 'root');
  const removeParents =
    removableParents.length > 0
      ? removableParents.join(',')
      : currentParents.includes('root')
        ? undefined
        : account.rootFolderId;

  await withDriveRetry(() =>
    drive.files.update({
      fileId: driveFileId,
      addParents: 'root',
      ...(removeParents ? { removeParents } : {}),
      requestBody: {
        appProperties: getClearedAppPropertiesRequest(),
      },
      supportsAllDrives: false,
    })
  );

  await db.delete(files).where(and(eq(files.driveFileId, driveFileId), eq(files.accountId, accountId)));
  clearPendingDriveSync(accountId, driveFileId);
  removeDriveIdFromCachedReport(accountId, driveFileId);
  bumpScanGeneration(accountId);
}

interface ScanAcceptableCandidate {
  item: ExternalFileDiscrepancy;
  modifiedTime: string | null;
  rawChecksums: Array<string | null | undefined>;
  existingFileId: string | null;
}

function compareScanCandidates(a: ScanAcceptableCandidate, b: ScanAcceptableCandidate): number {
  const aRank = a.item.discrepancyType === 'modified' ? 0 : 1;
  const bRank = b.item.discrepancyType === 'modified' ? 0 : 1;
  if (aRank !== bRank) return aRank - bRank;

  const aParsed = a.modifiedTime ? Date.parse(a.modifiedTime) : Number.NEGATIVE_INFINITY;
  const bParsed = b.modifiedTime ? Date.parse(b.modifiedTime) : Number.NEGATIVE_INFINITY;
  const aTime = Number.isFinite(aParsed) ? aParsed : Number.NEGATIVE_INFINITY;
  const bTime = Number.isFinite(bParsed) ? bParsed : Number.NEGATIVE_INFINITY;
  if (aTime !== bTime) return bTime - aTime;

  if (a.item.driveFileId < b.item.driveFileId) return -1;
  if (a.item.driveFileId > b.item.driveFileId) return 1;
  return 0;
}

function compareByPathThenDriveId(
  a: { virtualPath: string; driveFileId: string },
  b: { virtualPath: string; driveFileId: string }
): number {
  if (a.virtualPath !== b.virtualPath) {
    return a.virtualPath < b.virtualPath ? -1 : 1;
  }
  if (a.driveFileId !== b.driveFileId) {
    return a.driveFileId < b.driveFileId ? -1 : 1;
  }
  return 0;
}

function collectInFlightUploadPaths(): Set<string> {
  return new Set<string>([
    ...getTransferInFlightUploadPathsSnapshot(),
    ...getResumableUploadDebugSnapshot().inFlightUploadPaths,
  ]);
}

export async function scanAccountDiscrepancies(
  accountId: string,
  forceRefresh = false
): Promise<DiscrepancyReport> {
  if (!forceRefresh) {
    const cached = getCachedDiscrepancyReport(accountId);
    if (cached) {
      return cached;
    }
    const pending = inFlightScans.get(accountId);
    if (pending) {
      return pending;
    }
  } else {
    bumpScanGeneration(accountId);
  }

  const startGen = scanGenerationByAccount.get(accountId) ?? 0;

  const scanPromise = (async (): Promise<DiscrepancyReport> => {
    const account = await db.query.accounts.findFirst({
      where: eq(accounts.id, accountId),
    });

    if (!account || !account.rootFolderId) {
      throw new Error(`Account ${accountId} not registered or missing root folder`);
    }

    const drive = getDriveClient(accountId);
    const poolId = account.poolId ?? 1;

    // Capture outbox, pending sync, and in-flight upload state before Drive calls so ops finishing mid-scan stay guarded.
    const pendingOutboxIdsBefore = new Set<string>([
      ...getPendingOutboxDeleteDriveIds(accountId),
      ...getPendingOutboxDriveIds(accountId),
    ]);
    const pendingDriveIdsBefore = new Set<string>([
      ...pendingAppPropertyDriveIds,
      ...getPendingDriveSyncDriveIds(accountId),
    ]);
    const inFlightUploadPathsBefore = collectInFlightUploadPaths();

    const [folderTree, poolAccounts, allPoolActiveFiles] = await Promise.all([
      resolveRemoteFolderTree(drive, account.rootFolderId),
      db.query.accounts.findMany({ where: eq(accounts.poolId, poolId) }),
      db.query.files.findMany({
        where: and(eq(files.poolId, poolId), eq(files.isTrashed, false)),
      }),
    ]);

    const validFolderIds = folderTree.folderIds;

    const pendingDriveIdsForAccount = new Set<string>([
      ...pendingDriveIdsBefore,
      ...pendingAppPropertyDriveIds,
      ...getPendingDriveSyncDriveIds(accountId),
    ]);

    const accountMap = new Map<string, Account>(poolAccounts.map((a) => [a.id, a]));

    const knownFiles = allPoolActiveFiles.filter((f) => f.accountId === accountId);
    const knownMapByDriveId = new Map<string, FileRecord>();
    for (const kf of knownFiles) {
      knownMapByDriveId.set(kf.driveFileId, kf);
    }

    const activeFileByPath = new Map<string, FileRecord>();
    for (const pf of allPoolActiveFiles) {
      const existing = activeFileByPath.get(pf.virtualPath);
      if (!existing || (existing.accountId === accountId && pf.accountId !== accountId)) {
        activeFileByPath.set(pf.virtualPath, pf);
      }
    }

    const foundRemoteIds = new Set<string>();
    const conflicts: PathConflictDiscrepancy[] = [];
    const acceptableCandidates: ScanAcceptableCandidate[] = [];
    const overCeiling: ExternalFileDiscrepancy[] = [];

    const folderIdList = Array.from(validFolderIds);
    const CHUNK_SIZE = 20;
    const chunks: string[][] = [];
    for (let i = 0; i < folderIdList.length; i += CHUNK_SIZE) {
      chunks.push(folderIdList.slice(i, i + CHUNK_SIZE));
    }

    let chunkIndex = 0;
    const workerCount = Math.min(SCAN_CHUNK_CONCURRENCY, chunks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (chunkIndex < chunks.length) {
          const chunk = chunks[chunkIndex++];
          const parentQuery = chunk.map((id) => `'${id}' in parents`).join(' or ');
          let pageToken: string | undefined = undefined;

          do {
            const listRes: { data: drive_v3.Schema$FileList } = await withDriveRetry(() =>
              drive.files.list({
                q: `(${parentQuery}) and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
                fields: 'nextPageToken, files(id, name, size, mimeType, md5Checksum, sha256Checksum, modifiedTime, parents, appProperties)',
                pageSize: 1000,
                pageToken,
                spaces: 'drive',
                supportsAllDrives: false,
              })
            );

            for (const remote of listRes.data.files || []) {
              if (!remote.id || !remote.name) continue;
              if (foundRemoteIds.has(remote.id)) continue;
              foundRemoteIds.add(remote.id);

              if (Array.isArray(remote.parents) && remote.parents.length > 0) {
                driveFileParentsCache.set(`${accountId}:${remote.id}`, remote.parents);
              }

              if (pendingOutboxIdsBefore.has(remote.id)) {
                continue;
              }

              const sizeBytes = Number(remote.size || 0);
              const parentFolderPath =
                remote.parents?.map((p: string) => folderTree.folderPathById.get(p)).find(Boolean) || '/';
              const computedPath = parentFolderPath === '/' ? `/${remote.name}` : `${parentFolderPath}/${remote.name}`;
              const virtualPath = normalizeVirtualPath(computedPath);
              const isOverCeiling = sizeBytes > MAX_SINGLE_FILE_BYTES;
              const rawChecksums = [
                remote.appProperties?.tsubasa_checksum,
                remote.md5Checksum,
                remote.sha256Checksum,
              ];
              const remoteHash =
                remote.appProperties?.tsubasa_checksum || remote.md5Checksum || remote.sha256Checksum || null;

              if (isOverCeiling) {
                overCeiling.push({
                  driveFileId: remote.id,
                  name: remote.name,
                  virtualPath,
                  sizeBytes,
                  mimeType: remote.mimeType || 'application/octet-stream',
                  hash: remoteHash,
                  accountId,
                  discrepancyType: 'over_ceiling',
                });
                continue;
              }

              const occupantAtPath = activeFileByPath.get(virtualPath);
              if (
                occupantAtPath &&
                (occupantAtPath.driveFileId !== remote.id || occupantAtPath.accountId !== accountId)
              ) {
                const ownerAcc = accountMap.get(occupantAtPath.accountId);
                const isExactDuplicate =
                  evaluateFileContentMatch(
                    sizeBytes,
                    rawChecksums,
                    occupantAtPath.sizeBytes,
                    occupantAtPath.hash
                  ) === 'identical';

                conflicts.push({
                  driveFileId: remote.id,
                  name: remote.name,
                  virtualPath,
                  sizeBytes,
                  mimeType: remote.mimeType || 'application/octet-stream',
                  hash: remoteHash,
                  modifiedTime: remote.modifiedTime || null,
                  accountId,
                  accountEmail: account.email,
                  accountDisplayName: account.displayName,
                  discrepancyType: 'conflict',
                  conflictSource: 'indexed',
                  isExactDuplicate,
                  existingFile: {
                    fileId: occupantAtPath.id,
                    driveFileId: occupantAtPath.driveFileId,
                    accountId: occupantAtPath.accountId,
                    accountEmail: ownerAcc?.email || occupantAtPath.accountId,
                    accountDisplayName: ownerAcc?.displayName || occupantAtPath.accountId,
                    sizeBytes: occupantAtPath.sizeBytes,
                    hash: occupantAtPath.hash,
                    updatedAt: occupantAtPath.updatedAt ? new Date(occupantAtPath.updatedAt).toISOString() : null,
                  },
                });
                continue;
              }

              const existing = knownMapByDriveId.get(remote.id);
              if (!existing) {
                acceptableCandidates.push({
                  item: {
                    driveFileId: remote.id,
                    name: remote.name,
                    virtualPath,
                    sizeBytes,
                    mimeType: remote.mimeType || 'application/octet-stream',
                    hash: remoteHash,
                    accountId,
                    discrepancyType: 'unindexed',
                  },
                  modifiedTime: remote.modifiedTime || null,
                  rawChecksums,
                  existingFileId: null,
                });
              } else if (
                !pendingDriveIdsForAccount.has(remote.id) &&
                (existing.sizeBytes !== sizeBytes ||
                  existing.virtualPath !== virtualPath ||
                  evaluateFileContentMatch(
                    sizeBytes,
                    rawChecksums,
                    existing.sizeBytes,
                    existing.hash
                  ) === 'different')
              ) {
                acceptableCandidates.push({
                  item: {
                    driveFileId: remote.id,
                    name: remote.name,
                    virtualPath,
                    sizeBytes,
                    mimeType: remote.mimeType || 'application/octet-stream',
                    hash: remoteHash,
                    accountId,
                    discrepancyType: 'modified',
                  },
                  modifiedTime: remote.modifiedTime || null,
                  rawChecksums,
                  existingFileId: existing.id,
                });
              }
            }

            pageToken = listRes.data.nextPageToken || undefined;
          } while (pageToken);
        }
      })
    );

    const pendingOutboxIds = new Set<string>([
      ...pendingOutboxIdsBefore,
      ...getPendingOutboxDeleteDriveIds(accountId),
      ...getPendingOutboxDriveIds(accountId),
    ]);
    const pendingDriveIdsAfter = new Set<string>([
      ...pendingDriveIdsForAccount,
      ...pendingAppPropertyDriveIds,
      ...getPendingDriveSyncDriveIds(accountId),
    ]);
    const inFlightUploadPaths = new Set<string>([
      ...inFlightUploadPathsBefore,
      ...collectInFlightUploadPaths(),
    ]);

    const activeAfterRows = getSelectActiveAccountFilesStmt().all(poolId, accountId) as Array<{
      id: string;
      drive_file_id: string;
      virtual_path: string;
    }>;
    const activeAfterByDriveId = new Map<string, { id: string; virtualPath: string }>();
    const activeAfterById = new Map<string, { driveFileId: string; virtualPath: string }>();
    for (const row of activeAfterRows) {
      activeAfterByDriveId.set(row.drive_file_id, { id: row.id, virtualPath: row.virtual_path });
      activeAfterById.set(row.id, { driveFileId: row.drive_file_id, virtualPath: row.virtual_path });
    }

    const isMidScanCommittedAtPath = (driveFileId: string, virtualPath: string): boolean => {
      if (knownMapByDriveId.has(driveFileId)) {
        return false;
      }
      const committed = activeAfterByDriveId.get(driveFileId);
      return Boolean(committed && normalizeVirtualPath(committed.virtualPath) === virtualPath);
    };

    const filteredConflicts = conflicts.filter(
      (item) =>
        !pendingOutboxIds.has(item.driveFileId) &&
        !inFlightUploadPaths.has(`${poolId}:${item.virtualPath}`) &&
        !isMidScanCommittedAtPath(item.driveFileId, item.virtualPath)
    );
    const filteredOverCeiling = overCeiling.filter(
      (item) =>
        !pendingOutboxIds.has(item.driveFileId) &&
        !inFlightUploadPaths.has(`${poolId}:${item.virtualPath}`)
    );

    // Group non-indexed acceptable files by virtualPath after all chunk workers finish so sibling
    // collisions (duplicate files, duplicate Drive folders, or path normalization collisions) classify deterministically.
    const candidatesByPath = new Map<string, ScanAcceptableCandidate[]>();
    for (const candidate of acceptableCandidates) {
      if (pendingOutboxIds.has(candidate.item.driveFileId)) continue;
      if (inFlightUploadPaths.has(`${poolId}:${candidate.item.virtualPath}`)) continue;
      if (
        candidate.item.discrepancyType === 'unindexed' &&
        isMidScanCommittedAtPath(candidate.item.driveFileId, candidate.item.virtualPath)
      ) {
        continue;
      }
      if (
        candidate.item.discrepancyType === 'modified' &&
        pendingDriveIdsAfter.has(candidate.item.driveFileId)
      ) {
        continue;
      }
      const group = candidatesByPath.get(candidate.item.virtualPath);
      if (group) {
        group.push(candidate);
      } else {
        candidatesByPath.set(candidate.item.virtualPath, [candidate]);
      }
    }

    const filteredUnindexed: ExternalFileDiscrepancy[] = [];
    const filteredModified: ExternalFileDiscrepancy[] = [];

    for (const group of candidatesByPath.values()) {
      if (group.length > 1) {
        group.sort(compareScanCandidates);
      }
      const primary = group[0];
      if (primary.item.discrepancyType === 'modified') {
        filteredModified.push(primary.item);
      } else {
        filteredUnindexed.push(primary.item);
      }

      for (let i = 1; i < group.length; i++) {
        const dup = group[i];
        const isExactDuplicate =
          evaluateFileContentMatch(
            dup.item.sizeBytes,
            dup.rawChecksums,
            primary.item.sizeBytes,
            primary.item.hash
          ) === 'identical';

        filteredConflicts.push({
          driveFileId: dup.item.driveFileId,
          name: dup.item.name,
          virtualPath: dup.item.virtualPath,
          sizeBytes: dup.item.sizeBytes,
          mimeType: dup.item.mimeType,
          hash: dup.item.hash,
          modifiedTime: dup.modifiedTime,
          accountId,
          accountEmail: account.email,
          accountDisplayName: account.displayName,
          discrepancyType: 'conflict',
          conflictSource: 'unindexed',
          isExactDuplicate,
          existingFile: {
            fileId: primary.existingFileId ?? '',
            driveFileId: primary.item.driveFileId,
            accountId,
            accountEmail: account.email,
            accountDisplayName: account.displayName,
            sizeBytes: primary.item.sizeBytes,
            hash: primary.item.hash,
            updatedAt: primary.modifiedTime,
          },
        });
      }
    }

    filteredConflicts.sort(compareByPathThenDriveId);
    filteredUnindexed.sort(compareByPathThenDriveId);
    filteredModified.sort(compareByPathThenDriveId);
    filteredOverCeiling.sort(compareByPathThenDriveId);

    const missingCandidates: FileRecord[] = [];
    for (const kf of knownFiles) {
      if (foundRemoteIds.has(kf.driveFileId)) continue;
      if (pendingOutboxIds.has(kf.driveFileId)) continue;
      if (pendingDriveIdsAfter.has(kf.driveFileId)) continue;
      if (inFlightUploadPaths.has(`${poolId}:${normalizeVirtualPath(kf.virtualPath)}`)) continue;
      const stillActive = activeAfterById.get(kf.id);
      if (!stillActive || stillActive.driveFileId !== kf.driveFileId) continue;
      missingCandidates.push(kf);
    }

    const missingRemote: MissingFileDiscrepancy[] = [];
    if (missingCandidates.length > 0) {
      const verifyParentCache = new Map<string, string | null>();
      for (const [folderId, folderPath] of folderTree.folderPathById.entries()) {
        verifyParentCache.set(folderId, folderPath);
      }
      const rootFolderId = account.rootFolderId;

      await runBoundedConcurrency(missingCandidates, SCAN_CHUNK_CONCURRENCY, async (kf) => {
        try {
          const remoteRes = await withDriveRetry(() =>
            drive.files.get({
              fileId: kf.driveFileId,
              fields: 'id, trashed, parents',
              supportsAllDrives: false,
            })
          );
          const remote = remoteRes.data;
          if (!remote.id || remote.trashed || !remote.parents?.length) {
            missingRemote.push({
              fileId: kf.id,
              driveFileId: kf.driveFileId,
              virtualPath: kf.virtualPath,
              accountId,
            });
            return;
          }

          let insidePool = false;
          for (const parentId of remote.parents) {
            const parentRes = await resolveRemoteParentPath(drive, rootFolderId, parentId, verifyParentCache);
            if (parentRes.isInsidePool) {
              insidePool = true;
              break;
            }
          }
          if (!insidePool) {
            missingRemote.push({
              fileId: kf.id,
              driveFileId: kf.driveFileId,
              virtualPath: kf.virtualPath,
              accountId,
            });
          }
        } catch (err) {
          if (isDriveNotFoundError(err)) {
            missingRemote.push({
              fileId: kf.id,
              driveFileId: kf.driveFileId,
              virtualPath: kf.virtualPath,
              accountId,
            });
            return;
          }
          throw err;
        }
      });

      missingRemote.sort(compareByPathThenDriveId);
    }

    const report: DiscrepancyReport = {
      accountId,
      poolFolderName: resolvePoolDriveFolderName(poolId),
      scannedFiles: foundRemoteIds.size,
      conflicts: filteredConflicts,
      unindexed: filteredUnindexed,
      modified: filteredModified,
      overCeiling: filteredOverCeiling,
      missingRemote,
    };

    if ((scanGenerationByAccount.get(accountId) ?? 0) === startGen) {
      discrepancyCache.set(accountId, {
        report,
        expiresAt: Date.now() + DISCREPANCY_CACHE_TTL_MS,
      });
    }

    return report;
  })();

  inFlightScans.set(accountId, scanPromise);

  try {
    return await scanPromise;
  } finally {
    if (inFlightScans.get(accountId) === scanPromise) {
      inFlightScans.delete(accountId);
    }
  }
}
