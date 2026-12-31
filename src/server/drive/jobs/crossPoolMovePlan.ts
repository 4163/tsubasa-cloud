import path from 'node:path';
import { buildDirectoryPrefixBounds, sqlite } from '../../db/index.js';
import {
  getEligibleAccounts,
  InsufficientStorageError,
  simulateBatchPlacement,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import type { VirtualPathLimitViolation } from '../core/appProperties.js';
import {
  ItemNotFoundError,
  SharePoolReadOnlyError,
  UploadValidationError,
  type MoveConflictMode,
} from '../core/errors.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import { allocateUniqueVirtualPath } from '../operations/db.js';

export type CrossPoolOperation = 'move' | 'copy';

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
  action: CrossPoolOperation | 'skip' | 'conflict' | 'keep_both' | 'overwrite';
  targetAccountId: string | null;
}

export interface CrossPoolMovePlanResult {
  temporaryAccess: {
    role: 'reader';
    scope: 'source_pool_root';
    pairCount: number;
    sourceAccountCount: number;
    targetAccountCount: number;
  };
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

export interface ResolvedSourceFile {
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

export function allocateCrossPoolKeepBothPath(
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

export function resolveCrossPoolDestination(
  destPoolId: number,
  finalDestPath: string,
  reservedPaths: Set<string>,
  existingFile: boolean,
  conflictMode: MoveConflictMode,
  operation: CrossPoolOperation
): { finalDestPath: string; action: CrossPoolMovePlanResolvedItem['action'] } {
  const batchCollision = reservedPaths.has(finalDestPath);
  if (existingFile || batchCollision) {
    if (conflictMode === 'reject') return { finalDestPath, action: 'conflict' };
    if (conflictMode === 'skip') return { finalDestPath, action: 'skip' };
    if (conflictMode === 'keep_both' || batchCollision) {
      return {
        finalDestPath: allocateCrossPoolKeepBothPath(destPoolId, finalDestPath, reservedPaths),
        action: 'keep_both',
      };
    }
  }
  reservedPaths.add(finalDestPath);
  return { finalDestPath, action: existingFile ? 'overwrite' : operation };
}

export function resolveCrossPoolSourceItems(options: CrossPoolMoveOptions, operation: CrossPoolOperation): {
  filesToMove: ResolvedSourceFile[];
  sourceFolderPaths: string[];
  destFolderPaths: string[];
  selfNestingWarnings: SelfNestingWarning[];
} {
  const { sourcePoolId, destPoolId, items } = options;
  if (isSharePoolId(sourcePoolId) || isSharePoolId(destPoolId)) {
    throw new SharePoolReadOnlyError(`Cross-pool ${operation} cannot target or leave Share Pool`);
  }
  if (sourcePoolId === destPoolId) {
    throw new UploadValidationError(`Source and destination pools must be different for cross-pool ${operation}`);
  }
  if (!Array.isArray(options.items) || options.items.length === 0) {
    throw new UploadValidationError(`At least one item is required for cross-pool ${operation}`);
  }

  const sourcePoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(sourcePoolId);
  if (!sourcePoolExists) {
    throw new ItemNotFoundError(`Source pool ${sourcePoolId} not found`);
  }
  const destPoolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(destPoolId);
  if (!destPoolExists) {
    throw new ItemNotFoundError(`Destination pool ${destPoolId} not found`);
  }
  const destDir = normalizeVirtualPath(options.destDir || '/');
  const explicitDestPath = options.destPath ? normalizeVirtualPath(options.destPath) : null;

  if (explicitDestPath && items.length > 1) {
    throw new UploadValidationError('destPath can only be specified for a single item');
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
        throw new UploadValidationError(`Cannot ${operation} root directory "/" across pools`);
      }
      if (target.kind !== 'folder') {
        fileRow = getFileByPath.get(sourcePoolId, normPath) as typeof fileRow;
      }
      if (!fileRow && target.kind !== 'file') {
        folderRow = getFolderByPath.get(sourcePoolId, normPath) as typeof folderRow;
      }
    } else {
      throw new UploadValidationError(`Each cross-pool ${operation} item requires id or path`);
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
          message: `Destination "${destDir}" already ends with "${folderRow.name}". ${operation === 'move' ? 'Moving' : 'Copying'} here nests it at "${destFolderRoot}". Use --merge or target "${path.posix.dirname(destDir)}" to merge contents instead.`,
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

const MAX_PLAN_RESOLVED_ITEMS = 200;

export function planCrossPoolMove(options: CrossPoolMoveOptions) {
  return planCrossPoolTransfer(options, 'move');
}

export function planCrossPoolCopy(options: CrossPoolMoveOptions) {
  return planCrossPoolTransfer(options, 'copy');
}

async function planCrossPoolTransfer(
  options: CrossPoolMoveOptions,
  operation: CrossPoolOperation
): Promise<CrossPoolMovePlanResult> {
  const { sourcePoolId, destPoolId, conflictMode = 'reject' } = options;

  const { filesToMove, sourceFolderPaths, selfNestingWarnings } = resolveCrossPoolSourceItems(options, operation);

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

    const destination = resolveCrossPoolDestination(
      destPoolId, file.destVirtualPath, reservedDestPaths, existingFile, conflictMode, operation
    );
    if (destination.action === 'conflict') {
      conflicts.push({ sourcePath: file.virtualPath, destPath: file.destVirtualPath, existingKind: 'file' });
    }
    plannedEntries.push({ file, ...destination });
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
      targetAccountSummary.sort(
        (a, b) => b.bytesAllocated - a.bytesAllocated || a.accountId.localeCompare(b.accountId)
      );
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

  const targetsBySource = new Map<string, Set<string>>();
  const targetAccounts = new Set<string>();
  let pairCount = 0;
  for (const entry of activeEntries) {
    const targetAccountId = placementByPath.get(entry.finalDestPath);
    if (!targetAccountId || targetAccountId === entry.file.accountId) continue;
    let targets = targetsBySource.get(entry.file.accountId);
    if (!targets) {
      targets = new Set<string>();
      targetsBySource.set(entry.file.accountId, targets);
    }
    if (targets.has(targetAccountId)) continue;
    targets.add(targetAccountId);
    targetAccounts.add(targetAccountId);
    pairCount++;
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
    temporaryAccess: {
      role: 'reader',
      scope: 'source_pool_root',
      pairCount,
      sourceAccountCount: targetsBySource.size,
      targetAccountCount: targetAccounts.size,
    },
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
