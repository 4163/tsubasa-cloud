import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { bumpPoolRevision, buildDirectoryPrefixBounds, sqlite } from '../db/index.js';
import {
  getEligibleAccounts,
  InsufficientStorageError,
  invalidatePooledStorageOverview,
  planBatchPlacement,
  recordTransferSync,
  simulateBatchPlacement,
  validateAndReserveTargetPlacement,
} from '../storage/index.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import {
  buildTsubasaAppProperties,
  type VirtualPathLimitViolation,
} from './appProperties.js';
import { getDriveClient } from './client.js';
import { invalidateDiscrepancyCache } from './discrepancyCache.js';
import {
  ItemConflictError,
  ItemNotFoundError,
  MoveConflictError,
  runBoundedConcurrency,
  type MoveConflictItem,
} from './errors.js';
import {
  completeCommittedSourceDelete,
  copyDriveFileWithAclRetry,
  copyInternalFileWithFallbackAndVerify,
  deleteDriveFileWithOutboxFallback,
  ensureFolderShareForJob,
  findOrVerifyExistingRemoteCopy,
  incrementTransferJobProgress,
  normalizeMd5,
  reconcileTransferJobCounters,
  revokeJobShares,
} from './jobHelpers.js';
import { ensureRemoteFolderHierarchy } from './mirror.js';
import {
  allocateUniqueVirtualPath,
  displaceTrashedFileAtPath,
  enqueuePoolAccountOutbox,
  getRelevantPoolAccountIds,
} from './operationsDb.js';
import type { MoveConflictMode } from './operationsMovePlan.js';
import { enqueueDriveOutbox } from './outbox.js';
import {
  insertOutboxEntries,
  type FolderPruneAccountOutboxPayload,
} from './outboxQueue.js';
import { isSharePoolId } from './poolRegistry.js';
import { getAccountRootFolderId } from './remoteTree.js';
import { UploadJobStateError } from './resumableUpload.js';
import { ensureLocalParentFolders, formatFolderId } from './sync.js';
import { SharePoolReadOnlyError, UploadValidationError } from './transfer.js';

export { copyDriveFileWithAclRetry, ensureFolderShareForJob, revokeJobShares };

const COPY_CONCURRENCY = 4;

const activeCrossPoolMoveJobs = new Map<string, Promise<CrossPoolMoveResult>>();
const cancelledCrossPoolMoveJobs = new Set<string>();

export function getCrossPoolMoveDebugSnapshot(): {
  activeJobIds: string[];
  cancelledJobIds: string[];
} {
  return {
    activeJobIds: Array.from(activeCrossPoolMoveJobs.keys()),
    cancelledJobIds: Array.from(cancelledCrossPoolMoveJobs),
  };
}

export function resetCrossPoolMoveStateForTests(): void {
  activeCrossPoolMoveJobs.clear();
  cancelledCrossPoolMoveJobs.clear();
}

export interface CrossPoolMoveTarget {
  kind?: 'file' | 'folder';
  id?: string;
  path?: string;
}

export interface CrossPoolMoveOptions {
  sourcePoolId: number;
  destPoolId: number;
  items: CrossPoolMoveTarget[];
  destDir?: string;
  destPath?: string;
  conflictMode?: MoveConflictMode;
  wait?: boolean;
}

export interface TransferJobTargetAccountSummary {
  accountId: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  pendingItems: number;
  totalBytes: number;
  transferredBytes: number;
}

export interface TransferJobFailedItemSummary {
  id: string;
  virtualPath: string;
  fileName: string;
  sourceAccountId: string | null;
  targetAccountId: string | null;
  sizeBytes: number;
  lastError: string | null;
}

export interface TransferJobDiagnostics {
  targetAccountSummary: TransferJobTargetAccountSummary[];
  failedItems: TransferJobFailedItemSummary[];
  failedItemsTotal: number;
}

export function readTransferJobDiagnostics(jobId: string, failedLimit = 50): TransferJobDiagnostics {
  const accountRows = sqlite
    .prepare(
      `SELECT target_account_id as accountId,
              COUNT(*) as totalItems,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completedItems,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failedItems,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) as skippedItems,
              SUM(CASE WHEN status IN ('pending', 'running', 'paused') THEN 1 ELSE 0 END) as pendingItems,
              COALESCE(SUM(size_bytes), 0) as totalBytes,
              COALESCE(SUM(transferred_bytes), 0) as transferredBytes
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY target_account_id
       ORDER BY totalBytes DESC, accountId ASC`
    )
    .all(jobId) as Array<{
    accountId: string | null;
    totalItems: number;
    completedItems: number;
    failedItems: number;
    skippedItems: number;
    pendingItems: number;
    totalBytes: number;
    transferredBytes: number;
  }>;

  const targetAccountSummary: TransferJobTargetAccountSummary[] = accountRows.map((r) => ({
    accountId: r.accountId ?? null,
    totalItems: Number(r.totalItems ?? 0),
    completedItems: Number(r.completedItems ?? 0),
    failedItems: Number(r.failedItems ?? 0),
    skippedItems: Number(r.skippedItems ?? 0),
    pendingItems: Number(r.pendingItems ?? 0),
    totalBytes: Number(r.totalBytes ?? 0),
    transferredBytes: Number(r.transferredBytes ?? 0),
  }));

  const failedCountRow = sqlite
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM transfer_job_items
       WHERE job_id = ? AND status = 'failed'`
    )
    .get(jobId) as { cnt: number } | undefined;
  const failedItemsTotal = Number(failedCountRow?.cnt ?? 0);

  const failedItems =
    failedItemsTotal > 0
      ? (sqlite
          .prepare(
            `SELECT id, virtual_path as virtualPath, file_name as fileName,
                    source_account_id as sourceAccountId, target_account_id as targetAccountId,
                    size_bytes as sizeBytes, last_error as lastError
             FROM transfer_job_items
             WHERE job_id = ? AND status = 'failed'
             ORDER BY updated_at DESC, rowid ASC
             LIMIT ?`
          )
          .all(jobId, failedLimit) as TransferJobFailedItemSummary[])
      : [];

  return {
    targetAccountSummary,
    failedItems,
    failedItemsTotal,
  };
}

export interface CrossPoolMovePlanConflict {
  sourcePath: string;
  destPath: string;
  existingKind: 'file' | 'folder';
}

export interface SelfNestingWarning {
  sourcePath: string;
  destPath: string;
  message: string;
}

export interface CrossPoolMovePlanAccountSummary {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

export interface CrossPoolMovePlanResolvedItem {
  sourcePath: string;
  destPath: string;
  sizeBytes: number;
  action: 'move' | 'skip' | 'conflict' | 'keep_both' | 'overwrite';
  targetAccountId: string | null;
}

export interface CrossPoolMovePlanResult {
  canProceed: boolean;
  blockedReason: string | null;
  sourcePoolId: number;
  destPoolId: number;
  conflictMode: MoveConflictMode;
  totalFiles: number;
  totalFolders: number;
  totalBytes: number;
  skippedFiles: number;
  conflicts: CrossPoolMovePlanConflict[];
  selfNestingWarnings: SelfNestingWarning[];
  pathLimitViolations: VirtualPathLimitViolation[];
  targetAccountSummary: CrossPoolMovePlanAccountSummary[];
  availablePoolHeadroomBytes: number;
  availableDailyBudgetBytes: number;
  hasSufficientHeadroom: boolean;
  dailyCapPauseExpected: boolean;
  resolvedItems: CrossPoolMovePlanResolvedItem[];
  resolvedItemsTruncated: boolean;
}

export interface CrossPoolMoveResult {
  jobId: string;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  sourcePoolId: number;
  destPoolId: number;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  totalBytes: number;
  transferredBytes: number;
  queued: boolean;
  lastError?: string | null;
  targetAccountSummary?: TransferJobTargetAccountSummary[];
  failedItemDetails?: TransferJobFailedItemSummary[];
  failedItemsTotal?: number;
}

interface ResolvedSourceFile {
  id: string;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  driveFileId: string;
  destVirtualPath: string;
}

interface CrossPoolMoveJobMeta {
  sourceFolderPaths: string[];
  destFolderPaths: string[];
  conflictMode: MoveConflictMode;
}

function allocateCrossPoolKeepBothPath(
  destPoolId: number,
  basePath: string,
  reservedPaths: Set<string>
): string {
  const checkActiveStmt = sqlite.prepare(
    'SELECT 1 FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkFolderStmt = sqlite.prepare(
    'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );
  const allocated = allocateUniqueVirtualPath({
    targetDir: path.posix.dirname(basePath),
    baseName: path.posix.basename(basePath),
    kind: 'file',
    style: 'numbered',
    startCounter: 1,
    isTaken: (candidate) =>
      reservedPaths.has(candidate) ||
      Boolean(checkActiveStmt.get(destPoolId, candidate)) ||
      Boolean(checkFolderStmt.get(destPoolId, candidate)),
  });
  reservedPaths.add(allocated);
  return allocated;
}

function resolveCrossPoolSourceItems(options: CrossPoolMoveOptions): {
  filesToMove: ResolvedSourceFile[];
  sourceFolderPaths: string[];
  destFolderPaths: string[];
  selfNestingWarnings: SelfNestingWarning[];
} {
  const { sourcePoolId, items } = options;
  const destDir = normalizeVirtualPath(options.destDir || '/');
  const explicitDestPath = options.destPath ? normalizeVirtualPath(options.destPath) : null;

  if (explicitDestPath && items.length > 1) {
    throw new UploadValidationError('destPath can only be specified when moving a single item');
  }

  const filesById = new Map<string, ResolvedSourceFile>();
  const sourceFolderPaths = new Set<string>();
  const destFolderPaths = new Set<string>();
  const selfNestingWarnings: SelfNestingWarning[] = [];

  const getFileById = sqlite.prepare(
    `SELECT id, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType,
            hash, account_id as accountId, drive_file_id as driveFileId
     FROM files WHERE id = ? AND pool_id = ? AND is_trashed = 0 LIMIT 1`
  );
  const getFileByPath = sqlite.prepare(
    `SELECT id, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType,
            hash, account_id as accountId, drive_file_id as driveFileId
     FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1`
  );
  const getFolderById = sqlite.prepare(
    `SELECT id, virtual_path as virtualPath, name FROM folders WHERE id = ? AND pool_id = ? LIMIT 1`
  );
  const getFolderByPath = sqlite.prepare(
    `SELECT id, virtual_path as virtualPath, name FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1`
  );

  for (const target of items) {
    let fileRow:
      | {
          id: string;
          virtualPath: string;
          name: string;
          sizeBytes: number;
          mimeType: string;
          hash: string | null;
          accountId: string;
          driveFileId: string;
        }
      | undefined;
    let folderRow: { id: string; virtualPath: string; name: string } | undefined;

    if (target.id) {
      if (target.kind !== 'folder') {
        fileRow = getFileById.get(target.id, sourcePoolId) as typeof fileRow;
      }
      if (!fileRow && target.kind !== 'file') {
        folderRow = getFolderById.get(target.id, sourcePoolId) as typeof folderRow;
      }
    } else if (target.path) {
      const normPath = normalizeVirtualPath(target.path);
      if (normPath === '/') {
        throw new UploadValidationError('Cannot move root directory "/" across pools');
      }
      if (target.kind !== 'folder') {
        fileRow = getFileByPath.get(sourcePoolId, normPath) as typeof fileRow;
      }
      if (!fileRow && target.kind !== 'file') {
        folderRow = getFolderByPath.get(sourcePoolId, normPath) as typeof folderRow;
      }
    } else {
      throw new UploadValidationError('Each cross-pool move item requires id or path');
    }

    if (fileRow) {
      const destVirtualPath = explicitDestPath
        ? explicitDestPath
        : normalizeVirtualPath(path.posix.join(destDir, fileRow.name));
      if (destVirtualPath === '/') {
        throw new UploadValidationError('Destination file path cannot be root "/"');
      }
      filesById.set(fileRow.id, { ...fileRow, destVirtualPath });
      continue;
    }

    if (folderRow) {
      const srcPrefix = normalizeVirtualPath(folderRow.virtualPath);
      const destFolderRoot = explicitDestPath
        ? explicitDestPath
        : normalizeVirtualPath(path.posix.join(destDir, folderRow.name));
      if (destFolderRoot === '/') {
        throw new UploadValidationError('Destination folder path cannot be root "/"');
      }

      if (!explicitDestPath && destDir !== '/' && path.posix.basename(destDir) === folderRow.name) {
        selfNestingWarnings.push({
          sourcePath: srcPrefix,
          destPath: destFolderRoot,
          message: `Destination "${destDir}" already ends with "${folderRow.name}". Moving here nests it at "${destFolderRoot}". Use --merge or target "${path.posix.dirname(destDir)}" to merge contents instead.`,
        });
      }

      sourceFolderPaths.add(srcPrefix);
      destFolderPaths.add(destFolderRoot);

      const { lower, upper } = buildDirectoryPrefixBounds(srcPrefix);
      const descendantFolders = sqlite
        .prepare(
          `SELECT virtual_path as virtualPath FROM folders
           WHERE pool_id = ? AND virtual_path >= ? AND virtual_path < ?`
        )
        .all(sourcePoolId, lower, upper) as Array<{ virtualPath: string }>;

      for (const df of descendantFolders) {
        sourceFolderPaths.add(df.virtualPath);
        const rel = df.virtualPath.slice(srcPrefix.length);
        destFolderPaths.add(normalizeVirtualPath(`${destFolderRoot}${rel}`));
      }

      const descendantFiles = sqlite
        .prepare(
          `SELECT id, virtual_path as virtualPath, name, size_bytes as sizeBytes, mime_type as mimeType,
                  hash, account_id as accountId, drive_file_id as driveFileId
           FROM files
           WHERE pool_id = ? AND is_trashed = 0 AND virtual_path >= ? AND virtual_path < ?
           ORDER BY virtual_path ASC`
        )
        .all(sourcePoolId, lower, upper) as Array<{
        id: string;
        virtualPath: string;
        name: string;
        sizeBytes: number;
        mimeType: string;
        hash: string | null;
        accountId: string;
        driveFileId: string;
      }>;

      for (const df of descendantFiles) {
        const rel = df.virtualPath.slice(srcPrefix.length);
        const mappedDest = normalizeVirtualPath(`${destFolderRoot}${rel}`);
        filesById.set(df.id, { ...df, destVirtualPath: mappedDest });
      }
      continue;
    }

    throw new ItemNotFoundError(
      `Item '${target.id ?? target.path}' not found in pool ${sourcePoolId}`
    );
  }

  return {
    filesToMove: Array.from(filesById.values()),
    sourceFolderPaths: Array.from(sourceFolderPaths),
    destFolderPaths: Array.from(destFolderPaths),
    selfNestingWarnings,
  };
}

function readCrossPoolMoveResult(jobId: string, queued = false): CrossPoolMoveResult {
  const row = sqlite
    .prepare(
      `SELECT id, status, source_pool_id as sourcePoolId, pool_id as destPoolId,
              total_items as totalItems, completed_items as completedItems,
              failed_items as failedItems, skipped_items as skippedItems,
              total_bytes as totalBytes, transferred_bytes as transferredBytes,
              last_error as lastError
       FROM transfer_jobs
       WHERE id = ? AND kind = 'cross_pool_move'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: CrossPoolMoveResult['status'];
        sourcePoolId: number | null;
        destPoolId: number | null;
        totalItems: number;
        completedItems: number;
        failedItems: number;
        skippedItems: number;
        totalBytes: number;
        transferredBytes: number;
        lastError: string | null;
      }
    | undefined;

  if (!row) {
    throw new ItemNotFoundError(`Cross-pool move job '${jobId}' not found`);
  }

  const diagnostics = !queued ? readTransferJobDiagnostics(jobId) : null;

  return {
    jobId: row.id,
    status: row.status,
    sourcePoolId: row.sourcePoolId ?? 1,
    destPoolId: row.destPoolId ?? 1,
    totalItems: row.totalItems,
    completedItems: row.completedItems,
    failedItems: row.failedItems,
    skippedItems: row.skippedItems,
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    queued,
    lastError: row.lastError,
    ...(diagnostics
      ? {
          targetAccountSummary: diagnostics.targetAccountSummary,
          failedItemDetails: diagnostics.failedItems,
          failedItemsTotal: diagnostics.failedItemsTotal,
        }
      : {}),
  };
}

async function executeCrossPoolMoveJobInternal(jobId: string): Promise<CrossPoolMoveResult> {
  const job = sqlite
    .prepare(
      `SELECT id, status, source_pool_id as sourcePoolId, pool_id as destPoolId,
              conflict_policy as conflictPolicy, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE id = ? AND kind = 'cross_pool_move'
       LIMIT 1`
    )
    .get(jobId) as
    | {
        id: string;
        status: string;
        sourcePoolId: number;
        destPoolId: number;
        conflictPolicy: MoveConflictMode;
        metadataJson: string | null;
      }
    | undefined;

  if (!job) {
    throw new ItemNotFoundError(`Cross-pool move job '${jobId}' not found`);
  }

  const meta: CrossPoolMoveJobMeta = job.metadataJson
    ? (JSON.parse(job.metadataJson) as CrossPoolMoveJobMeta)
    : { sourceFolderPaths: [], destFolderPaths: [], conflictMode: job.conflictPolicy };

  const pendingItems = sqlite
    .prepare(
      `SELECT id, source_account_id as sourceAccountId, target_account_id as targetAccountId,
              source_file_id as sourceFileId, source_drive_file_id as sourceDriveFileId,
              dest_drive_file_id as destDriveFileId, attempts,
              virtual_path as destVirtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, expected_hash as expectedHash
       FROM transfer_job_items
       WHERE job_id = ? AND status IN ('pending', 'running')
       ORDER BY virtual_path ASC`
    )
    .all(jobId) as Array<{
    id: string;
    sourceAccountId: string;
    targetAccountId: string;
    sourceFileId: string;
    sourceDriveFileId: string;
    destDriveFileId: string | null;
    attempts: number;
    destVirtualPath: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    expectedHash: string | null;
  }>;

  const touchedAccounts = new Set<string>();
  const accountEmailMap = new Map<string, string>();
  const accountRows = sqlite
    .prepare('SELECT id, email FROM accounts')
    .all() as Array<{ id: string; email: string }>;
  for (const a of accountRows) {
    accountEmailMap.set(a.id, a.email);
  }

  const shareSetupPairs = new Set<string>();
  let fatalError: string | null = null;

  // Crash recovery: revoke any orphaned unrevoked shares from an interrupted previous run before starting.
  await revokeJobShares(jobId);

  try {
    // Establish folder-level temporary reader shares once per (sourceAccountId, targetAccountId) pair.
    for (const item of pendingItems) {
      if (cancelledCrossPoolMoveJobs.has(jobId)) {
        break;
      }
      if (item.sourceAccountId === item.targetAccountId) {
        continue;
      }
      const pairKey = `${item.sourceAccountId}::${item.targetAccountId}`;
      if (shareSetupPairs.has(pairKey)) {
        continue;
      }
      shareSetupPairs.add(pairKey);

      const targetEmail = accountEmailMap.get(item.targetAccountId);
      if (!targetEmail) {
        continue;
      }
      try {
        const sourceRootFolderId = await getAccountRootFolderId(item.sourceAccountId);
        await ensureFolderShareForJob({
          jobId,
          sourceAccountId: item.sourceAccountId,
          sourceFolderId: sourceRootFolderId,
          targetAccountId: item.targetAccountId,
          targetAccountEmail: targetEmail,
        });
      } catch (shareErr) {
        console.warn(
          `Folder-level temp share setup failed for ${pairKey} in job ${jobId}; will fall back to per-file copy if needed:`,
          shareErr
        );
      }
    }

    await runBoundedConcurrency(pendingItems, COPY_CONCURRENCY, async (item) => {
      if (cancelledCrossPoolMoveJobs.has(jobId)) {
        return;
      }

      sqlite
        .prepare(`UPDATE transfer_job_items SET status = 'running', attempts = attempts + 1, updated_at = unixepoch() WHERE id = ?`)
        .run(item.id);

      let releaseCapacity: () => void = () => {};

      try {
        const currentSource = sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, account_id as accountId,
                    drive_file_id as driveFileId, size_bytes as sizeBytes, hash
             FROM files
             WHERE id = ? AND is_trashed = 0
             LIMIT 1`
          )
          .get(item.sourceFileId) as
          | {
              id: string;
              poolId: number;
              virtualPath: string;
              accountId: string;
              driveFileId: string;
              sizeBytes: number;
              hash: string | null;
            }
          | undefined;

        if (!currentSource) {
          throw new ItemNotFoundError(`Source file '${item.sourceFileId}' no longer exists`);
        }

        // Idempotent resume check: if already moved to destPoolId, mark completed.
        if (currentSource.poolId === job.destPoolId) {
          sqlite.transaction(() => {
            sqlite
              .prepare(
                `UPDATE transfer_job_items
                 SET status = 'completed', dest_drive_file_id = ?, transferred_bytes = ?, updated_at = unixepoch()
                 WHERE id = ?`
              )
              .run(currentSource.driveFileId, currentSource.sizeBytes, item.id);
            incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: currentSource.sizeBytes });
          }).immediate();
          return;
        }

        // Atomically verify live headroom (512 MB reserve), 24h cap, and disabled status right before copy,
        // and hold an in-flight capacity reservation until commit completes.
        const reserved = validateAndReserveTargetPlacement(
          item.targetAccountId,
          currentSource.sizeBytes,
          Date.now(),
          job.destPoolId
        );
        releaseCapacity = reserved.release;

        const driveSource = getDriveClient(item.sourceAccountId);
        const driveTarget = getDriveClient(item.targetAccountId);
        const targetRootFolderId = await getAccountRootFolderId(item.targetAccountId);
        const destParentDir = path.posix.dirname(item.destVirtualPath);
        const destFileName = path.posix.basename(item.destVirtualPath);
        const targetRemoteFolderId = await ensureRemoteFolderHierarchy(
          driveTarget,
          targetRootFolderId,
          destParentDir
        );

        const expectedMd5 = normalizeMd5(currentSource.hash ?? item.expectedHash);
        const existingCopy = await findOrVerifyExistingRemoteCopy({
          driveTarget,
          targetAccountId: item.targetAccountId,
          targetPoolId: job.destPoolId,
          targetRemoteFolderId,
          virtualId: item.sourceFileId,
          existingDestDriveFileId: item.destDriveFileId,
          previousAttempts: item.attempts,
          expectedSizeBytes: currentSource.sizeBytes,
          expectedHash: currentSource.hash ?? item.expectedHash,
          expectedTrashed: false,
          contextLabel: 'Cross-pool copy',
        });

        let copied = existingCopy;
        if (!copied) {
          const appProperties = buildTsubasaAppProperties({
            virtualId: item.sourceFileId,
            checksum: currentSource.hash ?? item.expectedHash ?? undefined,
            includeChecksum: true,
          });

          copied = await copyInternalFileWithFallbackAndVerify({
            sourceAccountId: item.sourceAccountId,
            sourceDriveFileId: currentSource.driveFileId,
            sourceFileId: item.sourceFileId,
            expectedSizeBytes: currentSource.sizeBytes,
            expectedHash: currentSource.hash ?? item.expectedHash,
            targetAccountId: item.targetAccountId,
            targetAccountEmail: accountEmailMap.get(item.targetAccountId),
            targetPoolId: job.destPoolId,
            targetRemoteFolderId,
            destFileName,
            destVirtualPath: item.destVirtualPath,
            appProperties,
            contextLabel: 'Cross-pool copy',
            jobId,
          });
        }

        // Persist the copied target Drive file ID before SQLite commit so a pre-commit crash resumes without duplicating.
        sqlite
          .prepare(
            `UPDATE transfer_job_items
             SET dest_drive_file_id = ?, verified_hash = ?, updated_at = unixepoch()
             WHERE id = ?`
          )
          .run(copied.id, copied.md5Checksum ?? expectedMd5, item.id);

        type CrossPoolCommitOutcome =
          | { kind: 'committed'; sourceDeleteOutboxId: string }
          | { kind: 'skipped' }
          | { kind: 'conflict_error'; message: string };

        const commitOutcome = sqlite.transaction((): CrossPoolCommitOutcome => {
          let finalDestPath = item.destVirtualPath;
          let finalDestFileName = destFileName;

          const existingFolder = sqlite
            .prepare('SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1')
            .get(job.destPoolId, finalDestPath);
          if (existingFolder) {
            return {
              kind: 'conflict_error',
              message: `Destination folder already exists at "${finalDestPath}"`,
            };
          }

          const existingDest = sqlite
            .prepare(
              `SELECT id, account_id as accountId, drive_file_id as driveFileId, size_bytes as sizeBytes
               FROM files
               WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 AND id != ?
               LIMIT 1`
            )
            .get(job.destPoolId, finalDestPath, item.sourceFileId) as
            | { id: string; accountId: string; driveFileId: string; sizeBytes: number }
            | undefined;

          if (existingDest) {
            if (meta.conflictMode === 'reject') {
              return {
                kind: 'conflict_error',
                message: `Destination path already exists: ${finalDestPath}`,
              };
            }
            if (meta.conflictMode === 'skip') {
              sqlite
                .prepare(
                  `UPDATE transfer_job_items
                   SET status = 'skipped',
                       dest_drive_file_id = NULL,
                       skip_reason = 'conflict_skip',
                       last_error = NULL,
                       updated_at = unixepoch()
                   WHERE id = ?`
                )
                .run(item.id);
              incrementTransferJobProgress(jobId, { skippedDelta: 1 });
              return { kind: 'skipped' };
            }
            if (meta.conflictMode === 'keep_both') {
              finalDestPath = allocateCrossPoolKeepBothPath(job.destPoolId, finalDestPath, new Set());
              finalDestFileName = path.posix.basename(finalDestPath);
              enqueueDriveOutbox([
                {
                  accountId: item.targetAccountId,
                  poolId: job.destPoolId,
                  opType: 'file_rename',
                  driveFileId: copied.id,
                  payload: {
                    fileId: item.sourceFileId,
                    driveFileId: copied.id,
                    newName: finalDestFileName,
                    newVirtualPath: finalDestPath,
                  },
                },
              ]);
            } else {
              // overwrite
              enqueueDriveOutbox([
                {
                  accountId: existingDest.accountId,
                  poolId: job.destPoolId,
                  opType: 'file_delete',
                  driveFileId: existingDest.driveFileId,
                  payload: { fileId: existingDest.id, driveFileId: existingDest.driveFileId },
                },
              ]);
              sqlite.prepare('DELETE FROM files WHERE id = ?').run(existingDest.id);
              sqlite
                .prepare(
                  'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
                )
                .run(existingDest.sizeBytes, existingDest.accountId);
            }
          }

          const finalParentDir = path.posix.dirname(finalDestPath);
          const destFolderId =
            finalParentDir === '/' || finalParentDir === '.' ? null : formatFolderId(job.destPoolId, finalParentDir);
          ensureLocalParentFolders(finalDestPath, job.destPoolId);
          displaceTrashedFileAtPath(job.destPoolId, finalDestPath, { appendShortId: true });

          sqlite
            .prepare(
              `UPDATE files
               SET pool_id = ?,
                   virtual_path = ?,
                   name = ?,
                   account_id = ?,
                   drive_file_id = ?,
                   folder_id = ?,
                   hash = COALESCE(?, hash),
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(
              job.destPoolId,
              finalDestPath,
              finalDestFileName,
              item.targetAccountId,
              copied.id,
              destFolderId,
              copied.md5Checksum,
              item.sourceFileId
            );

          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = MAX(0, quota_used_bytes - ?), updated_at = unixepoch() WHERE id = ?'
            )
            .run(currentSource.sizeBytes, item.sourceAccountId);
          sqlite
            .prepare(
              'UPDATE accounts SET quota_used_bytes = quota_used_bytes + ?, updated_at = unixepoch() WHERE id = ?'
            )
            .run(currentSource.sizeBytes, item.targetAccountId);

          recordTransferSync(item.targetAccountId, 'upload', currentSource.sizeBytes, Date.now(), job.destPoolId);

          const [outboxId] = insertOutboxEntries([
            {
              accountId: item.sourceAccountId,
              poolId: job.sourcePoolId,
              opType: 'file_delete',
              driveFileId: currentSource.driveFileId,
              payload: {
                fileId: item.sourceFileId,
                driveFileId: currentSource.driveFileId,
                virtualPath: currentSource.virtualPath,
              },
            },
          ]);

          sqlite
            .prepare(
              `UPDATE transfer_job_items
               SET status = 'completed',
                   virtual_path = ?,
                   file_name = ?,
                   dest_drive_file_id = ?,
                   verified_hash = ?,
                   transferred_bytes = ?,
                   last_error = NULL,
                   updated_at = unixepoch()
               WHERE id = ?`
            )
            .run(
              finalDestPath,
              finalDestFileName,
              copied.id,
              copied.md5Checksum ?? expectedMd5,
              currentSource.sizeBytes,
              item.id
            );

          incrementTransferJobProgress(jobId, { completedDelta: 1, bytesDelta: currentSource.sizeBytes });
          return { kind: 'committed', sourceDeleteOutboxId: outboxId };
        }).immediate();

        if (commitOutcome.kind === 'skipped') {
          await deleteDriveFileWithOutboxFallback(driveTarget, {
            accountId: item.targetAccountId,
            poolId: job.destPoolId,
            fileId: item.sourceFileId,
            driveFileId: copied.id,
            contextLabel: 'cross-pool skip conflict cleanup',
          });
          return;
        }

        if (commitOutcome.kind === 'conflict_error') {
          await deleteDriveFileWithOutboxFallback(driveTarget, {
            accountId: item.targetAccountId,
            poolId: job.destPoolId,
            fileId: item.sourceFileId,
            driveFileId: copied.id,
            contextLabel: 'cross-pool reject conflict cleanup',
          });
          sqlite
            .prepare(`UPDATE transfer_job_items SET dest_drive_file_id = NULL, updated_at = unixepoch() WHERE id = ?`)
            .run(item.id);
          throw new ItemConflictError(commitOutcome.message);
        }

        touchedAccounts.add(item.sourceAccountId);
        touchedAccounts.add(item.targetAccountId);

        await completeCommittedSourceDelete(driveSource, {
          outboxId: commitOutcome.sourceDeleteOutboxId,
          accountId: item.sourceAccountId,
          driveFileId: currentSource.driveFileId,
          contextLabel: 'cross-pool move source cleanup',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        fatalError = fatalError ?? msg;
        sqlite.transaction(() => {
          sqlite
            .prepare(`UPDATE transfer_job_items SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
            .run(msg, item.id);
          incrementTransferJobProgress(jobId, { failedDelta: 1 });
        }).immediate();
      } finally {
        releaseCapacity();
      }
    });

    // Ensure destination folders exist (including empty subfolders) and prune empty source folders.
    if (!cancelledCrossPoolMoveJobs.has(jobId)) {
      for (const destFolder of meta.destFolderPaths) {
        if (destFolder !== '/') {
          ensureLocalParentFolders(`${destFolder}/__placeholder__`, job.destPoolId);
        }
      }

      const sortedSourceFolders = [...meta.sourceFolderPaths]
        .map((folderPath) => normalizeVirtualPath(folderPath))
        .filter((folderPath) => folderPath !== '/')
        .sort((a, b) => b.length - a.length);

      if (sortedSourceFolders.length > 0) {
        const remainingFileStmt = sqlite.prepare(
          `SELECT 1 FROM files
           WHERE pool_id = ? AND ((virtual_path >= ? AND virtual_path < ?) OR folder_id = ?)
           LIMIT 1`
        );
        const remainingSubfolderStmt = sqlite.prepare(
          `SELECT 1 FROM folders
           WHERE pool_id = ? AND virtual_path >= ? AND virtual_path < ?
           LIMIT 1`
        );
        const deleteSourceFolderStmt = sqlite.prepare(
          `DELETE FROM folders WHERE pool_id = ? AND virtual_path = ?`
        );

        let prunedSourcePaths: string[] = [];
        sqlite.transaction(() => {
          const pruned: string[] = [];
          const seen = new Set<string>();
          for (const srcFolder of sortedSourceFolders) {
            if (seen.has(srcFolder)) {
              continue;
            }
            seen.add(srcFolder);

            const { lower, upper } = buildDirectoryPrefixBounds(srcFolder);
            const folderId = formatFolderId(job.sourcePoolId, srcFolder);
            const hasRemainingFile = Boolean(remainingFileStmt.get(job.sourcePoolId, lower, upper, folderId));
            const hasRemainingSubfolder = Boolean(remainingSubfolderStmt.get(job.sourcePoolId, lower, upper));
            if (hasRemainingFile || hasRemainingSubfolder) {
              continue;
            }

            deleteSourceFolderStmt.run(job.sourcePoolId, srcFolder);
            pruned.push(srcFolder);
          }

          if (pruned.length > 0) {
            enqueuePoolAccountOutbox(
              job.sourcePoolId,
              'folder_prune_account',
              new Map<string, never[]>(),
              (): FolderPruneAccountOutboxPayload => ({
                sourceFolderPathsToPrune: pruned,
              })
            );
          }
          prunedSourcePaths = pruned;
        }).immediate();

        if (prunedSourcePaths.length > 0) {
          for (const accountId of getRelevantPoolAccountIds(job.sourcePoolId, touchedAccounts)) {
            touchedAccounts.add(accountId);
          }
        }
      }
    }
  } finally {
    await revokeJobShares(jobId);

    bumpPoolRevision(job.sourcePoolId);
    bumpPoolRevision(job.destPoolId);
    invalidatePooledStorageOverview(job.sourcePoolId);
    invalidatePooledStorageOverview(job.destPoolId);
    for (const accId of touchedAccounts) {
      invalidateDiscrepancyCache(accId);
    }
  }

  const finalCounts = reconcileTransferJobCounters(jobId);

  if (cancelledCrossPoolMoveJobs.has(jobId)) {
    cancelledCrossPoolMoveJobs.delete(jobId);
    sqlite.transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status IN ('pending', 'running')`
        )
        .run(jobId);
      sqlite
        .prepare(`UPDATE transfer_jobs SET status = 'cancelled', updated_at = unixepoch() WHERE id = ?`)
        .run(jobId);
    }).immediate();
  } else if (finalCounts.failed > 0) {
    sqlite
      .prepare(`UPDATE transfer_jobs SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE id = ?`)
      .run(fatalError ?? `${finalCounts.failed} item(s) failed`, jobId);
  } else {
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET status = 'completed', last_error = NULL, completed_at = unixepoch(), updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(jobId);
  }

  return readCrossPoolMoveResult(jobId, false);
}

const MAX_PLAN_RESOLVED_ITEMS = 200;

export async function planCrossPoolMove(options: CrossPoolMoveOptions): Promise<CrossPoolMovePlanResult> {
  const { sourcePoolId, destPoolId, conflictMode = 'reject' } = options;

  if (isSharePoolId(sourcePoolId) || isSharePoolId(destPoolId)) {
    throw new SharePoolReadOnlyError('Cross-pool move cannot target or leave Share Pool');
  }
  if (sourcePoolId === destPoolId) {
    throw new UploadValidationError('Source and destination pools must be different for cross-pool move');
  }
  if (!Array.isArray(options.items) || options.items.length === 0) {
    throw new UploadValidationError('At least one item is required for cross-pool move');
  }

  const sourcePoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(sourcePoolId);
  if (!sourcePoolExists) {
    throw new ItemNotFoundError(`Source pool ${sourcePoolId} not found`);
  }
  const destPoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(destPoolId);
  if (!destPoolExists) {
    throw new ItemNotFoundError(`Destination pool ${destPoolId} not found`);
  }

  const { filesToMove, sourceFolderPaths, selfNestingWarnings } = resolveCrossPoolSourceItems(options);

  const checkDestFileStmt = sqlite.prepare(
    'SELECT 1 FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkDestFolderStmt = sqlite.prepare(
    'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );

  const conflicts: CrossPoolMovePlanConflict[] = [];
  const reservedDestPaths = new Set<string>();
  const plannedEntries: Array<{
    file: ResolvedSourceFile;
    finalDestPath: string;
    action: CrossPoolMovePlanResolvedItem['action'];
  }> = [];

  for (const file of filesToMove) {
    const existingFile = Boolean(checkDestFileStmt.get(destPoolId, file.destVirtualPath));
    const existingFolder = Boolean(checkDestFolderStmt.get(destPoolId, file.destVirtualPath));

    if (existingFolder) {
      conflicts.push({
        sourcePath: file.virtualPath,
        destPath: file.destVirtualPath,
        existingKind: 'folder',
      });
      plannedEntries.push({ file, finalDestPath: file.destVirtualPath, action: 'conflict' });
      continue;
    }

    const isBatchCollision = reservedDestPaths.has(file.destVirtualPath);
    if (existingFile || isBatchCollision) {
      if (conflictMode === 'reject') {
        conflicts.push({
          sourcePath: file.virtualPath,
          destPath: file.destVirtualPath,
          existingKind: 'file',
        });
        plannedEntries.push({ file, finalDestPath: file.destVirtualPath, action: 'conflict' });
        continue;
      }
      if (conflictMode === 'skip') {
        plannedEntries.push({ file, finalDestPath: file.destVirtualPath, action: 'skip' });
        continue;
      }
      if (conflictMode === 'keep_both' || isBatchCollision) {
        const allocated = allocateCrossPoolKeepBothPath(destPoolId, file.destVirtualPath, reservedDestPaths);
        plannedEntries.push({ file, finalDestPath: allocated, action: 'keep_both' });
        continue;
      }
      reservedDestPaths.add(file.destVirtualPath);
      plannedEntries.push({ file, finalDestPath: file.destVirtualPath, action: 'overwrite' });
      continue;
    }

    reservedDestPaths.add(file.destVirtualPath);
    plannedEntries.push({ file, finalDestPath: file.destVirtualPath, action: 'move' });
  }

  const activeEntries = plannedEntries.filter((e) => e.action !== 'skip' && e.action !== 'conflict');
  const skippedFiles = plannedEntries.filter((e) => e.action === 'skip').length;
  const totalBytes = activeEntries.reduce((sum, e) => sum + e.file.sizeBytes, 0);
  const pathLimitViolations: VirtualPathLimitViolation[] = [];

  const candidates = await getEligibleAccounts(destPoolId, Date.now());
  const availablePoolHeadroomBytes = candidates.reduce((sum, c) => sum + c.headroomBytes, 0);
  const availableDailyBudgetBytes = candidates.reduce((sum, c) => sum + c.transferStats.remainingUploadBytes24h, 0);
  const dailyCapPauseExpected = totalBytes > availableDailyBudgetBytes;

  const placementByPath = new Map<string, string>();
  const targetAccountSummary: CrossPoolMovePlanAccountSummary[] = [];
  let hasSufficientHeadroom = activeEntries.length === 0 || availablePoolHeadroomBytes >= totalBytes;
  let placementError: string | null = null;

  if (activeEntries.length > 0) {
    try {
      const batchPlan = await simulateBatchPlacement(
        activeEntries.map((e) => ({ virtualPath: e.finalDestPath, sizeBytes: e.file.sizeBytes })),
        candidates,
        destPoolId
      );
      const candidateById = new Map(candidates.map((c) => [c.id, c]));
      const allocMap = new Map<string, { filesCount: number; bytesAllocated: number }>();

      for (const decision of batchPlan.decisions) {
        placementByPath.set(decision.virtualPath, decision.accountId);
        const cur = allocMap.get(decision.accountId) ?? { filesCount: 0, bytesAllocated: 0 };
        cur.filesCount += 1;
        cur.bytesAllocated += decision.sizeBytes;
        allocMap.set(decision.accountId, cur);
      }

      for (const [accountId, alloc] of allocMap.entries()) {
        const cand = candidateById.get(accountId);
        const headroomBeforeBytes = cand?.headroomBytes ?? 0;
        targetAccountSummary.push({
          accountId,
          filesCount: alloc.filesCount,
          bytesAllocated: alloc.bytesAllocated,
          headroomBeforeBytes,
          headroomAfterBytes: Math.max(0, headroomBeforeBytes - alloc.bytesAllocated),
        });
      }
      targetAccountSummary.sort((a, b) => b.bytesAllocated - a.bytesAllocated || a.accountId.localeCompare(b.accountId));
      hasSufficientHeadroom = true;
    } catch (err) {
      if (err instanceof InsufficientStorageError) {
        hasSufficientHeadroom = false;
        placementError = err.message;
      } else {
        throw err;
      }
    }
  }

  let blockedReason: string | null = null;
  if (conflicts.length > 0) {
    blockedReason = `${conflicts.length} destination conflict(s) found under conflictMode="${conflictMode}".`;
  } else if (placementError) {
    blockedReason = placementError;
  }

  const resolvedItemsTruncated = plannedEntries.length > MAX_PLAN_RESOLVED_ITEMS;
  const resolvedItems: CrossPoolMovePlanResolvedItem[] = plannedEntries
    .slice(0, MAX_PLAN_RESOLVED_ITEMS)
    .map((entry) => ({
      sourcePath: entry.file.virtualPath,
      destPath: entry.finalDestPath,
      sizeBytes: entry.file.sizeBytes,
      action: entry.action,
      targetAccountId:
        entry.action === 'skip' || entry.action === 'conflict'
          ? null
          : (placementByPath.get(entry.finalDestPath) ?? null),
    }));

  return {
    canProceed: blockedReason === null,
    blockedReason,
    sourcePoolId,
    destPoolId,
    conflictMode,
    totalFiles: plannedEntries.length,
    totalFolders: sourceFolderPaths.length,
    totalBytes,
    skippedFiles,
    conflicts,
    selfNestingWarnings,
    pathLimitViolations,
    targetAccountSummary,
    availablePoolHeadroomBytes,
    availableDailyBudgetBytes,
    hasSufficientHeadroom,
    dailyCapPauseExpected,
    resolvedItems,
    resolvedItemsTruncated,
  };
}

export async function startCrossPoolMove(options: CrossPoolMoveOptions): Promise<CrossPoolMoveResult> {
  const { sourcePoolId, destPoolId, conflictMode = 'reject' } = options;

  if (isSharePoolId(sourcePoolId) || isSharePoolId(destPoolId)) {
    throw new SharePoolReadOnlyError('Cross-pool move cannot target or leave Share Pool');
  }
  if (sourcePoolId === destPoolId) {
    throw new UploadValidationError('Source and destination pools must be different for cross-pool move');
  }
  if (!Array.isArray(options.items) || options.items.length === 0) {
    throw new UploadValidationError('At least one item is required for cross-pool move');
  }

  const sourcePoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(sourcePoolId);
  if (!sourcePoolExists) {
    throw new ItemNotFoundError(`Source pool ${sourcePoolId} not found`);
  }
  const destPoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(destPoolId);
  if (!destPoolExists) {
    throw new ItemNotFoundError(`Destination pool ${destPoolId} not found`);
  }

  const { filesToMove, sourceFolderPaths, destFolderPaths } = resolveCrossPoolSourceItems(options);

  const checkDestFileStmt = sqlite.prepare(
    'SELECT id, virtual_path as virtualPath, size_bytes as sizeBytes, updated_at as updatedAt FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const checkDestFolderStmt = sqlite.prepare(
    'SELECT id, virtual_path as virtualPath, updated_at as updatedAt FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );

  const conflicts: MoveConflictItem[] = [];
  const reservedDestPaths = new Set<string>();
  const plannedEntries: Array<{
    file: ResolvedSourceFile;
    finalDestPath: string;
    skipped: boolean;
  }> = [];

  for (const file of filesToMove) {
    const existingFile = checkDestFileStmt.get(destPoolId, file.destVirtualPath) as
      | { id: string; virtualPath: string; sizeBytes: number; updatedAt: number }
      | undefined;
    const existingFolder = checkDestFolderStmt.get(destPoolId, file.destVirtualPath) as
      | { id: string; virtualPath: string; updatedAt: number }
      | undefined;

    if (existingFolder) {
      conflicts.push({
        sourceFileId: file.id,
        sourcePath: file.virtualPath,
        sourceName: file.name,
        sourceSizeBytes: file.sizeBytes,
        sourceUpdatedAt: Date.now(),
        destPath: file.destVirtualPath,
        existingFileId: existingFolder.id,
        existingUpdatedAt: existingFolder.updatedAt * 1000,
        canOverwrite: false,
      });
      continue;
    }

    const isBatchCollision = reservedDestPaths.has(file.destVirtualPath);
    if (existingFile || isBatchCollision) {
      if (conflictMode === 'reject') {
        conflicts.push({
          sourceFileId: file.id,
          sourcePath: file.virtualPath,
          sourceName: file.name,
          sourceSizeBytes: file.sizeBytes,
          sourceUpdatedAt: Date.now(),
          destPath: file.destVirtualPath,
          existingFileId: !isBatchCollision ? existingFile?.id : undefined,
          existingSizeBytes: !isBatchCollision ? existingFile?.sizeBytes : undefined,
          existingUpdatedAt: !isBatchCollision && existingFile ? existingFile.updatedAt * 1000 : undefined,
          canOverwrite: Boolean(!isBatchCollision && existingFile),
        });
        continue;
      }
      if (conflictMode === 'skip') {
        plannedEntries.push({ file, finalDestPath: file.destVirtualPath, skipped: true });
        continue;
      }
      if (conflictMode === 'keep_both' || isBatchCollision) {
        // Avoid duplicate finalDestPath rows in one batch under overwrite by disambiguating intra-batch collisions.
        const allocated = allocateCrossPoolKeepBothPath(destPoolId, file.destVirtualPath, reservedDestPaths);
        plannedEntries.push({ file, finalDestPath: allocated, skipped: false });
        continue;
      }
      // overwrite pre-existing destination file
      reservedDestPaths.add(file.destVirtualPath);
      plannedEntries.push({ file, finalDestPath: file.destVirtualPath, skipped: false });
      continue;
    }

    reservedDestPaths.add(file.destVirtualPath);
    plannedEntries.push({ file, finalDestPath: file.destVirtualPath, skipped: false });
  }

  if (conflicts.length > 0) {
    throw new MoveConflictError(conflicts, plannedEntries.length);
  }

  const activeEntries = plannedEntries.filter((e) => !e.skipped);
  const placementByPath = new Map<string, string>();
  if (activeEntries.length > 0) {
    const batchPlan = await planBatchPlacement(
      activeEntries.map((e) => ({ virtualPath: e.finalDestPath, sizeBytes: e.file.sizeBytes })),
      Date.now(),
      destPoolId
    );
    for (const decision of batchPlan.decisions) {
      placementByPath.set(decision.virtualPath, decision.accountId);
    }
  }

  const jobId = randomUUID();
  const totalBytes = activeEntries.reduce((sum, e) => sum + e.file.sizeBytes, 0);
  const skippedCount = plannedEntries.length - activeEntries.length;
  const meta: CrossPoolMoveJobMeta = {
    sourceFolderPaths,
    destFolderPaths,
    conflictMode,
  };

  sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO transfer_jobs (
          id, kind, status, pool_id, source_pool_id, conflict_policy, mode,
          total_items, completed_items, failed_items, skipped_items,
          total_bytes, transferred_bytes, metadata_json, created_at, updated_at
        ) VALUES (?, 'cross_pool_move', 'running', ?, ?, ?, 'copy', ?, 0, 0, ?, ?, 0, ?, unixepoch(), unixepoch())`
      )
      .run(
        jobId,
        destPoolId,
        sourcePoolId,
        conflictMode,
        plannedEntries.length,
        skippedCount,
        totalBytes,
        JSON.stringify(meta)
      );

    const insertItemStmt = sqlite.prepare(
      `INSERT INTO transfer_job_items (
        id, job_id, status, source_account_id, target_account_id,
        source_file_id, source_drive_file_id, virtual_path, file_name,
        mime_type, size_bytes, transferred_bytes, expected_hash, transfer_mode, skip_reason,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'copy', ?, unixepoch(), unixepoch())`
    );

    for (const entry of plannedEntries) {
      const targetAccountId = entry.skipped ? null : (placementByPath.get(entry.finalDestPath) ?? null);
      if (!entry.skipped && !targetAccountId) {
        throw new InsufficientStorageError(
          `No target account allocated in pool ${destPoolId} for ${entry.finalDestPath}`
        );
      }
      insertItemStmt.run(
        randomUUID(),
        jobId,
        entry.skipped ? 'skipped' : 'pending',
        entry.file.accountId,
        targetAccountId,
        entry.file.id,
        entry.file.driveFileId,
        entry.finalDestPath,
        path.posix.basename(entry.finalDestPath),
        entry.file.mimeType,
        entry.file.sizeBytes,
        entry.file.hash,
        entry.skipped ? 'conflict_skip' : null
      );
    }
  }).immediate();

  const shouldWait = options.wait ?? activeEntries.length <= 1;
  const runPromise = executeCrossPoolMoveJobInternal(jobId).finally(() => {
    activeCrossPoolMoveJobs.delete(jobId);
  });
  activeCrossPoolMoveJobs.set(jobId, runPromise);

  if (shouldWait) {
    return runPromise;
  }

  void runPromise.catch((err) => {
    console.error(`Cross-pool move job ${jobId} failed:`, err);
  });

  return readCrossPoolMoveResult(jobId, true);
}

export async function resumeCrossPoolMoveJob(jobId: string, wait = false): Promise<CrossPoolMoveResult> {
  const existingPromise = activeCrossPoolMoveJobs.get(jobId);
  if (existingPromise) {
    return wait ? existingPromise : readCrossPoolMoveResult(jobId, true);
  }

  const job = sqlite
    .prepare(`SELECT id, status FROM transfer_jobs WHERE id = ? AND kind = 'cross_pool_move' LIMIT 1`)
    .get(jobId) as { id: string; status: string } | undefined;
  if (!job) {
    throw new ItemNotFoundError(`Cross-pool move job '${jobId}' not found`);
  }
  if (job.status === 'cancelled') {
    throw new UploadJobStateError(`Cross-pool move job '${jobId}' was cancelled and cannot be resumed`);
  }
  if (job.status === 'completed') {
    return readCrossPoolMoveResult(jobId, false);
  }

  cancelledCrossPoolMoveJobs.delete(jobId);
  sqlite.transaction(() => {
    sqlite
      .prepare(
        `UPDATE transfer_job_items SET status = 'pending', last_error = NULL, updated_at = unixepoch()
         WHERE job_id = ? AND status IN ('failed', 'paused', 'running')`
      )
      .run(jobId);
    reconcileTransferJobCounters(jobId);
    sqlite
      .prepare(`UPDATE transfer_jobs SET status = 'running', pause_reason = NULL, last_error = NULL, updated_at = unixepoch() WHERE id = ?`)
      .run(jobId);
  }).immediate();

  const runPromise = executeCrossPoolMoveJobInternal(jobId).finally(() => {
    activeCrossPoolMoveJobs.delete(jobId);
  });
  activeCrossPoolMoveJobs.set(jobId, runPromise);

  if (wait) {
    return runPromise;
  }
  void runPromise.catch((err) => {
    console.error(`Resumed cross-pool move job ${jobId} failed:`, err);
  });
  return readCrossPoolMoveResult(jobId, true);
}

export async function cancelCrossPoolMoveJob(jobId: string): Promise<CrossPoolMoveResult> {
  const job = sqlite
    .prepare(`SELECT id, status FROM transfer_jobs WHERE id = ? AND kind = 'cross_pool_move' LIMIT 1`)
    .get(jobId) as { id: string; status: string } | undefined;
  if (!job) {
    throw new ItemNotFoundError(`Cross-pool move job '${jobId}' not found`);
  }

  cancelledCrossPoolMoveJobs.add(jobId);

  // Only revoke folder shares immediately when no in-process runner is active;
  // an active worker revokes shares in its finally block after in-flight copies finish.
  if (!activeCrossPoolMoveJobs.has(jobId)) {
    await revokeJobShares(jobId);
    if (job.status !== 'completed') {
      sqlite.transaction(() => {
        sqlite
          .prepare(
            `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
             WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
          )
          .run(jobId);
        sqlite
          .prepare(`UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch() WHERE id = ?`)
          .run(jobId);
      }).immediate();
    }
  }

  return readCrossPoolMoveResult(jobId, false);
}
