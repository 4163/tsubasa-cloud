import type Database from 'better-sqlite3';
import type { drive_v3 } from 'googleapis';
import { db, sqlite } from '../../db/index.js';
import { accounts, files, type Account, type FileRecord } from '../../db/schema.js';
import { eq, and } from 'drizzle-orm';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { getDriveClient } from '../core/client.js';
import { resolvePoolDriveFolderName } from '../core/poolRegistry.js';
import { resolveRemoteFolderTree, resolveRemoteParentPath } from '../core/remoteTree.js';
import {
  evaluateFileContentMatch,
  evaluateLiveDriveContentMatch,
  isDriveNotFoundError,
  withDriveRetry,
  runBoundedConcurrency,
  type LiveDriveContentMetadata,
} from '../core/errors.js';
import {
  getInFlightUploadPathsSnapshot,
  pendingAppPropertyDriveIds,
} from '../core/localIndex.js';
import {
  getPendingDriveSyncDriveIds,
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
} from '../outbox/queue.js';
import {
  DISCREPANCY_CACHE_TTL_MS,
  discrepancyCache,
  inFlightScans,
  scanGenerationByAccount,
  bumpScanGeneration,
  getCachedDiscrepancyReport,
} from './cache.js';
import type {
  DiscrepancyReport,
  ExternalFileDiscrepancy,
  MissingFileDiscrepancy,
  PathConflictDiscrepancy,
} from './types.js';

const SCAN_CHUNK_CONCURRENCY = 5;

type SqliteStmt = Database.Statement<unknown[], unknown>;

let _selectActiveAccountFilesStmt: SqliteStmt | null = null;
function getSelectActiveAccountFilesStmt(): SqliteStmt {
  if (!_selectActiveAccountFilesStmt) {
    _selectActiveAccountFilesStmt = sqlite.prepare(
      'SELECT id, drive_file_id, virtual_path FROM files WHERE pool_id = ? AND account_id = ? AND is_trashed = 0'
    );
  }
  return _selectActiveAccountFilesStmt;
}

export function resetDiscrepancyScanStmtsForTests(): void {
  _selectActiveAccountFilesStmt = null;
}

interface ScanAcceptableCandidate {
  item: ExternalFileDiscrepancy;
  modifiedTime: string | null;
  liveContent: LiveDriveContentMetadata;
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
    const inFlightUploadPathsBefore = new Set<string>(getInFlightUploadPathsSnapshot());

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
    const liveRemoteById = new Map<string, { virtualPath: string; content: LiveDriveContentMetadata }>();
    const conflicts: PathConflictDiscrepancy[] = [];
    const indexedConflictEntries: Array<{
      conflict: PathConflictDiscrepancy;
      incomingLiveContent: LiveDriveContentMetadata;
      occupantAccountId: string;
      occupantDriveFileId: string;
    }> = [];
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

              const liveContent: LiveDriveContentMetadata = {
                size: remote.size,
                mimeType: remote.mimeType,
                md5Checksum: remote.md5Checksum,
                sha256Checksum: remote.sha256Checksum,
              };
              liveRemoteById.set(remote.id, { virtualPath, content: liveContent });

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
                const conflict: PathConflictDiscrepancy = {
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
                  isExactDuplicate: false,
                  existingFile: {
                    fileId: occupantAtPath.id,
                    driveFileId: occupantAtPath.driveFileId,
                    accountId: occupantAtPath.accountId,
                    accountEmail: ownerAcc?.email || occupantAtPath.accountId,
                    accountDisplayName: ownerAcc?.displayName || occupantAtPath.accountId,
                    sizeBytes: occupantAtPath.sizeBytes,
                    hash: occupantAtPath.hash,
                    updatedAt: occupantAtPath.updatedAt ? new Date(occupantAtPath.updatedAt).toISOString() : null,
                    updatedAtSource: 'index',
                  },
                };
                conflicts.push(conflict);
                indexedConflictEntries.push({
                  conflict,
                  incomingLiveContent: liveContent,
                  occupantAccountId: occupantAtPath.accountId,
                  occupantDriveFileId: occupantAtPath.driveFileId,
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
                  liveContent,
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
                  liveContent,
                  existingFileId: existing.id,
                });
              }
            }

            pageToken = listRes.data.nextPageToken || undefined;
          } while (pageToken);
        }
      })
    );

    const crossAccountTargets = new Map<string, { accountId: string; driveFileId: string }>();
    for (const entry of indexedConflictEntries) {
      if (entry.occupantAccountId === accountId) continue;
      const key = `${entry.occupantAccountId}:${entry.occupantDriveFileId}`;
      if (!crossAccountTargets.has(key)) {
        crossAccountTargets.set(key, {
          accountId: entry.occupantAccountId,
          driveFileId: entry.occupantDriveFileId,
        });
      }
    }

    const crossAccountLiveByKey = new Map<string, { virtualPath: string | null; content: LiveDriveContentMetadata } | null>();
    if (crossAccountTargets.size > 0) {
      const parentCachesByOwner = new Map<string, Map<string, string | null>>();
      await runBoundedConcurrency(
        Array.from(crossAccountTargets.entries()),
        SCAN_CHUNK_CONCURRENCY,
        async ([key, target]) => {
          try {
            const ownerAcc = accountMap.get(target.accountId);
            if (!ownerAcc?.rootFolderId) {
              crossAccountLiveByKey.set(key, null);
              return;
            }
            const ownerDrive = getDriveClient(target.accountId);
            const res = await withDriveRetry(() =>
              ownerDrive.files.get({
                fileId: target.driveFileId,
                fields: 'id, name, size, mimeType, md5Checksum, sha256Checksum, parents, trashed',
                supportsAllDrives: false,
              })
            );
            const remote = res.data;
            if (
              remote.id !== target.driveFileId ||
              !remote.name ||
              remote.trashed !== false ||
              !remote.parents?.length
            ) {
              crossAccountLiveByKey.set(key, null);
              return;
            }
            let ownerParentCache = parentCachesByOwner.get(target.accountId);
            if (!ownerParentCache) {
              ownerParentCache = new Map<string, string | null>();
              parentCachesByOwner.set(target.accountId, ownerParentCache);
            }
            let resolvedPath: string | null = null;
            for (const parentId of remote.parents) {
              const parentRes = await resolveRemoteParentPath(
                ownerDrive,
                ownerAcc.rootFolderId,
                parentId,
                ownerParentCache,
                { bypassGlobalCache: true }
              );
              if (parentRes.isInsidePool) {
                resolvedPath = normalizeVirtualPath(
                  parentRes.path === '/' ? `/${remote.name}` : `${parentRes.path}/${remote.name}`
                );
                break;
              }
            }
            crossAccountLiveByKey.set(key, {
              virtualPath: resolvedPath,
              content: {
                size: remote.size,
                mimeType: remote.mimeType,
                md5Checksum: remote.md5Checksum,
                sha256Checksum: remote.sha256Checksum,
              },
            });
          } catch {
            crossAccountLiveByKey.set(key, null);
          }
        }
      );
    }

    for (const entry of indexedConflictEntries) {
      if (entry.occupantAccountId === accountId) {
        const live = liveRemoteById.get(entry.occupantDriveFileId);
        entry.conflict.isExactDuplicate = Boolean(
          live &&
            live.virtualPath === entry.conflict.virtualPath &&
            evaluateLiveDriveContentMatch(entry.incomingLiveContent, live.content) === 'identical'
        );
      } else {
        const live = crossAccountLiveByKey.get(`${entry.occupantAccountId}:${entry.occupantDriveFileId}`);
        entry.conflict.isExactDuplicate = Boolean(
          live &&
            live.virtualPath === entry.conflict.virtualPath &&
            evaluateLiveDriveContentMatch(entry.incomingLiveContent, live.content) === 'identical'
        );
      }
    }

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
      ...getInFlightUploadPathsSnapshot(),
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
          evaluateLiveDriveContentMatch(dup.liveContent, primary.liveContent) === 'identical';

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
            updatedAtSource: 'drive',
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
      const scannedFolderPaths = new Set<string>();
      for (const folderPath of folderTree.folderPathById.values()) {
        if (folderPath !== '/') {
          scannedFolderPaths.add(normalizeVirtualPath(folderPath));
        }
      }
      discrepancyCache.set(accountId, {
        report,
        folderPaths: scannedFolderPaths,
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
