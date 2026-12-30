import type { ExpectedConflictTarget } from '../../../shared/discrepancyConflict.js';
import type {
  AccountMoveProgressEvent,
  DiscrepancyReport,
  ExternalDiscrepancyItem,
  PathConflictItem,
  PromotedTarget,
} from '../../types.js';
import { getParentDir, normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoDatabaseState,
  DemoDiscrepancyRecord,
  DemoFileRecord,
  DemoFolderRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  formatDemoFolderId,
  generateDemoId,
  getAllRecords,
  getDemoBaseName,
  getDemoResetGeneration,
  getRecordByKey,
  loadDemoState,
  registerDemoResetListener,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import { assertValidDemoFileSize, DemoInsufficientStorageError } from '../placement.js';
import {
  buildEmptyTransferStats,
  calculateHeadroom,
  calculateUsableLimit,
  computeTransferStatsByAccount,
} from '../quota.js';
import {
  DemoHttpError,
  assertNotSharePool,
  assertAccountNotInSharePool,
  allocateUniquePath,
  ensureFolderChainRecords,
  projectClientFile,
  sleepWithAbort,
  type DemoRebalanceOperationResult,
  type DemoBatchRebalanceResult,
  type PreparedDemoRebalanceBatch,
} from './shared.js';

export async function handleSyncAll(poolId: number) {
  const state = await loadDemoState();
  assertNotSharePool(state, poolId, 'Fetching Drive changes is disabled on Share Pool');

  const authorizedIds = state.accounts
    .filter((a) => a.poolId === poolId && a.authorized)
    .map((a) => a.id);

  return {
    hydrated: authorizedIds,
    synced: authorizedIds,
    errors: [] as Array<{ accountId: string; error: string }>,
  };
}

export async function handleHydrateAccount(accountId: string) {
  const state = await loadDemoState();
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) {
    throw new DemoHttpError(404, `Account ${accountId} not found`, 'NOT_FOUND');
  }

  return {
    accountId: account.id,
    email: account.email,
    poolId: account.poolId,
  };
}

export async function handleSyncAccount(accountId: string) {
  const state = await loadDemoState();
  assertAccountNotInSharePool(
    state,
    accountId,
    'Syncing Drive changes is disabled for Share Pool accounts'
  );

  return {
    accountId,
    changes: 0,
  };
}

function sameDemoContent(
  a: Pick<ExternalDiscrepancyItem, 'sizeBytes' | 'mimeType' | 'hash'>,
  b: Pick<ExternalDiscrepancyItem, 'sizeBytes' | 'mimeType' | 'hash'>
): boolean {
  return !a.mimeType.startsWith('application/vnd.google-apps.') &&
    !b.mimeType.startsWith('application/vnd.google-apps.') &&
    a.sizeBytes === b.sizeBytes && Boolean(a.hash && a.hash === b.hash);
}

function classifyDemoDiscrepancyReport(
  state: DemoDatabaseState,
  account: DemoAccountRecord,
  stored: DemoDiscrepancyRecord,
  poolFolderName: string
): DiscrepancyReport {
  const accountById = new Map(state.accounts.map((a) => [a.id, a]));
  const activeByPath = new Map<string, DemoFileRecord>();
  for (const f of state.files) {
    if (f.poolId !== account.poolId || f.isTrashed) continue;
    const existing = activeByPath.get(f.virtualPath);
    if (!existing || (existing.accountId === account.id && f.accountId !== account.id)) {
      activeByPath.set(f.virtualPath, f);
    }
  }

  const conflicts: PathConflictItem[] = [...stored.conflicts];
  const seenConflictIds = new Set(conflicts.map((c) => c.driveFileId));
  const candidates = [
    ...stored.modified.map((item) => ({ item, rank: 0 })),
    ...stored.unindexed.map((item) => ({ item, rank: 1 })),
  ].sort((a, b) => a.rank - b.rank || a.item.driveFileId.localeCompare(b.item.driveFileId));

  const primaryByPath = new Map<string, ExternalDiscrepancyItem>();
  const remainingUnindexed: ExternalDiscrepancyItem[] = [];
  const remainingModified: ExternalDiscrepancyItem[] = [];

  for (const { item } of candidates) {
    const normalizedPath = normalizeVirtualPath(item.virtualPath);
    const indexedOccupant = activeByPath.get(normalizedPath);
    if (
      indexedOccupant &&
      (indexedOccupant.accountId !== account.id || indexedOccupant.driveFileId !== item.driveFileId)
    ) {
      if (!seenConflictIds.has(item.driveFileId)) {
        seenConflictIds.add(item.driveFileId);
        const owner = accountById.get(indexedOccupant.accountId);
        const isExactDuplicate = sameDemoContent(item, indexedOccupant);
        conflicts.push({
          driveFileId: item.driveFileId,
          name: item.name,
          virtualPath: normalizedPath,
          sizeBytes: item.sizeBytes,
          mimeType: item.mimeType,
          hash: item.hash,
          modifiedTime: null,
          accountId: account.id,
          accountEmail: account.email,
          accountDisplayName: account.displayName,
          discrepancyType: 'conflict',
          conflictSource: 'indexed',
          isExactDuplicate,
          existingFile: {
            fileId: indexedOccupant.id,
            driveFileId: indexedOccupant.driveFileId,
            accountId: indexedOccupant.accountId,
            accountEmail: owner?.email ?? indexedOccupant.accountId,
            accountDisplayName: owner?.displayName ?? indexedOccupant.accountId,
            sizeBytes: indexedOccupant.sizeBytes,
            hash: indexedOccupant.hash,
            updatedAt: indexedOccupant.updatedAt,
            updatedAtSource: 'index',
          },
        });
      }
      continue;
    }

    const primary = primaryByPath.get(normalizedPath);
    if (primary) {
      if (!seenConflictIds.has(item.driveFileId)) {
        seenConflictIds.add(item.driveFileId);
        const isExactDuplicate = sameDemoContent(item, primary);
        conflicts.push({
          driveFileId: item.driveFileId,
          name: item.name,
          virtualPath: normalizedPath,
          sizeBytes: item.sizeBytes,
          mimeType: item.mimeType,
          hash: item.hash,
          modifiedTime: null,
          accountId: account.id,
          accountEmail: account.email,
          accountDisplayName: account.displayName,
          discrepancyType: 'conflict',
          conflictSource: 'unindexed',
          isExactDuplicate,
          existingFile: {
            fileId: primary.discrepancyType === 'modified'
              ? state.files.find((f) => f.accountId === account.id && f.driveFileId === primary.driveFileId)?.id ?? ''
              : '',
            driveFileId: primary.driveFileId,
            accountId: primary.accountId,
            accountEmail: account.email,
            accountDisplayName: account.displayName,
            sizeBytes: primary.sizeBytes,
            hash: primary.hash,
            updatedAt: null,
            updatedAtSource: 'drive',
          },
        });
      }
      continue;
    }

    primaryByPath.set(normalizedPath, item);
    if (item.discrepancyType === 'modified') {
      remainingModified.push(item);
    } else {
      remainingUnindexed.push(item);
    }
  }

  return {
    ...stored,
    poolFolderName,
    conflicts,
    unindexed: remainingUnindexed,
    modified: remainingModified,
  };
}

export async function handleGetExternalChanges(accountId: string): Promise<DiscrepancyReport> {
  const state = await loadDemoState();
  const account = assertAccountNotInSharePool(
    state,
    accountId,
    'External change resolution is disabled for Share Pool accounts'
  );
  const pool = state.pools.find((p) => p.id === account.poolId);
  const poolFolderName = pool?.driveFolderName ?? `_Tsubasa~ Pool ${account.poolId}`;
  const stored = state.discrepancies.find((d) => d.accountId === accountId);

  if (stored) {
    return classifyDemoDiscrepancyReport(state, account, stored, poolFolderName);
  }

  const activeCount = state.files.filter((f) => f.accountId === accountId && !f.isTrashed).length;
  return {
    accountId,
    poolFolderName,
    scannedFiles: activeCount,
    conflicts: [],
    unindexed: [],
    modified: [],
    overCeiling: [],
    missingRemote: [],
  };
}

function stripDriveIdFromDiscrepancy(
  report: DemoDiscrepancyRecord,
  driveFileId: string
): DemoDiscrepancyRecord {
  return {
    ...report,
    conflicts: report.conflicts.filter((c) => c.driveFileId !== driveFileId),
    unindexed: report.unindexed.filter((u) => u.driveFileId !== driveFileId),
    modified: report.modified.filter((m) => m.driveFileId !== driveFileId),
    overCeiling: report.overCeiling.filter((o) => o.driveFileId !== driveFileId),
    missingRemote: report.missingRemote.filter((m) => m.driveFileId !== driveFileId),
  };
}

function applyDemoAcceptance(
  stored: DemoDiscrepancyRecord | undefined,
  report: DiscrepancyReport | null,
  files: DemoFileRecord[],
  requestedIds: string[] = []
) {
  const accepted = new Map(files.map((file) => [file.driveFileId, file]));
  const targetIds = new Set(requestedIds);
  const promoted = new Map<string, PathConflictItem>();
  for (const item of report?.conflicts ?? []) {
    if (accepted.has(item.driveFileId)) continue;
    const existing = item.existingFile;
    const file = accepted.get(existing.driveFileId);
    if (item.conflictSource !== 'unindexed' || !file ||
        file.accountId !== existing.accountId || file.virtualPath !== item.virtualPath) {
      continue;
    }
    targetIds.add(file.driveFileId);
    promoted.set(item.driveFileId, {
      ...item,
      conflictSource: 'indexed',
      existingFile: { ...existing, fileId: file.id, updatedAtSource: existing.updatedAtSource ?? 'drive' },
    });
  }
  const promotedTargets: PromotedTarget[] = [];
  for (const driveFileId of targetIds) {
    const file = accepted.get(driveFileId);
    if (file) promotedTargets.push({ driveFileId, fileId: file.id, virtualPath: file.virtualPath });
  }
  if (!stored) return { nextDisc: null, promotedTargets };
  const remaining = ({ driveFileId }: { driveFileId: string }) =>
    !accepted.has(driveFileId) && !promoted.has(driveFileId);
  return {
    promotedTargets,
    nextDisc: {
      ...stored,
      conflicts: [...stored.conflicts.filter(remaining), ...promoted.values()],
      unindexed: stored.unindexed.filter(remaining),
      modified: stored.modified.filter(remaining),
      overCeiling: stored.overCeiling.filter(remaining),
      missingRemote: stored.missingRemote.filter(remaining),
    },
  };
}

export async function handleAcceptExternalFile(input: {
  accountId: string;
  driveFileId: string;
  targetVirtualPath?: string;
  name?: string;
  sizeBytes?: number;
  mimeType?: string;
  hash?: string | null;
}) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = assertAccountNotInSharePool(
      state,
      input.accountId,
      'External change resolution is disabled for Share Pool accounts'
    );

    const disc = state.discrepancies.find((d) => d.accountId === account.id);
    const matchedItem: ExternalDiscrepancyItem | undefined =
      disc?.unindexed.find((i) => i.driveFileId === input.driveFileId) ??
      disc?.modified.find((i) => i.driveFileId === input.driveFileId);

    const virtualPath = normalizeVirtualPath(
      input.targetVirtualPath ?? matchedItem?.virtualPath ?? `/${input.name ?? input.driveFileId}`
    );
    const sizeBytes = input.sizeBytes ?? matchedItem?.sizeBytes ?? 0;
    assertValidDemoFileSize(sizeBytes);

    const fileName = getDemoBaseName(virtualPath);
    const mimeType = input.mimeType ?? matchedItem?.mimeType ?? 'application/octet-stream';
    const hash = input.hash !== undefined ? input.hash : (matchedItem?.hash ?? null);
    const nowIso = new Date().toISOString();

    const activeOccupant = state.files.find(
      (f) =>
        f.poolId === account.poolId &&
        !f.isTrashed &&
        f.virtualPath === virtualPath &&
        (f.accountId !== account.id || f.driveFileId !== input.driveFileId)
    );
    if (activeOccupant) {
      throw new DemoHttpError(409, `An active file already exists at "${virtualPath}"`, 'ITEM_EXISTS');
    }

    const existingByDrive = state.files.find(
      (f) => f.accountId === account.id && f.driveFileId === input.driveFileId
    );
    const parentDir = getParentDir(virtualPath);
    const existingFolders = new Map(
      state.folders.filter((f) => f.poolId === account.poolId).map((f) => [f.virtualPath, f])
    );
    const createdFolders =
      parentDir !== '/'
        ? ensureFolderChainRecords(account.poolId, parentDir, existingFolders, nowIso)
        : [];

    const committedFile: DemoFileRecord = {
      id: existingByDrive?.id ?? generateDemoId('file'),
      poolId: account.poolId,
      virtualPath,
      name: fileName,
      sizeBytes,
      mimeType,
      hash,
      accountId: account.id,
      driveFileId: input.driveFileId,
      folderId: parentDir === '/' ? null : formatDemoFolderId(account.poolId, parentDir),
      isTrashed: false,
      trashedAt: null,
      createdAt: existingByDrive?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    const nextDisc = disc ? applyDemoAcceptance(
      disc, classifyDemoDiscrepancyReport(state, account, disc, disc.poolFolderName), [committedFile]
    ).nextDisc : null;
    const sizeDelta = sizeBytes - (existingByDrive?.sizeBytes ?? 0);
    const updatedAccount: DemoAccountRecord | null =
      sizeDelta !== 0
        ? {
            ...account,
            quotaUsedBytes: Math.min(
              account.quotaLimitBytes,
              Math.max(0, account.quotaUsedBytes + sizeDelta)
            ),
            updatedAt: nowIso,
          }
        : null;

    await runStoreMutation(['files', 'folders', 'accounts', 'discrepancies'], (tx) => {
      const foldersStore = tx.objectStore('folders');
      for (const folder of createdFolders) foldersStore.put(folder);
      tx.objectStore('files').put(committedFile);
      if (updatedAccount) tx.objectStore('accounts').put(updatedAccount);
      if (nextDisc) {
        tx.objectStore('discrepancies').put(nextDisc);
      }
    });

    return projectClientFile(committedFile);
  });
}

export async function handleAcceptAllExternalFiles(input: {
  accountId: string;
  conflictTargetDriveFileIds?: string[];
  items?: Array<{
    driveFileId: string;
    virtualPath: string;
    sizeBytes: number;
    mimeType?: string;
    hash?: string | null;
  }>;
}) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = assertAccountNotInSharePool(
      state,
      input.accountId,
      'External change resolution is disabled for Share Pool accounts'
    );

    const disc = state.discrepancies.find((d) => d.accountId === account.id);
    const report = disc ? classifyDemoDiscrepancyReport(state, account, disc, disc.poolFolderName) : null;
    const items =
      input.items && input.items.length > 0
        ? input.items.map((it) => ({
            driveFileId: it.driveFileId,
            virtualPath: it.virtualPath,
            sizeBytes: it.sizeBytes,
            mimeType: it.mimeType || 'application/octet-stream',
            hash: it.hash ?? null,
          }))
        : report
          ? [...report.unindexed, ...report.modified]
          : [];

    if (items.length === 0) {
      return { acceptedCount: 0, skippedConflicts: [], promotedTargets: [] };
    }

    for (const item of items) {
      assertValidDemoFileSize(item.sizeBytes);
    }

    const nowIso = new Date().toISOString();
    const existingFolders = new Map(
      state.folders.filter((f) => f.poolId === account.poolId).map((f) => [f.virtualPath, f])
    );
    const occupiedPaths = new Map<string, { accountId: string; driveFileId: string }>();
    for (const f of state.files) {
      if (f.poolId === account.poolId && !f.isTrashed) {
        occupiedPaths.set(f.virtualPath, { accountId: f.accountId, driveFileId: f.driveFileId });
      }
    }
    const createdFolders: DemoFolderRecord[] = [];
    const committedFiles: DemoFileRecord[] = [];
    const skippedConflicts: Array<{ driveFileId: string; virtualPath: string; reason: string }> = [];

    let totalDelta = 0;

    for (const item of items) {
      const virtualPath = normalizeVirtualPath(item.virtualPath);
      const occupant = occupiedPaths.get(virtualPath);
      if (occupant && (occupant.accountId !== account.id || occupant.driveFileId !== item.driveFileId)) {
        skippedConflicts.push({
          driveFileId: item.driveFileId,
          virtualPath,
          reason: `An active file already exists at "${virtualPath}"`,
        });
        continue;
      }

      occupiedPaths.set(virtualPath, { accountId: account.id, driveFileId: item.driveFileId });
      const existingByDrive = state.files.find(
        (f) => f.accountId === account.id && f.driveFileId === item.driveFileId
      );
      totalDelta += item.sizeBytes - (existingByDrive?.sizeBytes ?? 0);
      const parentDir = getParentDir(virtualPath);
      if (parentDir !== '/') {
        createdFolders.push(...ensureFolderChainRecords(account.poolId, parentDir, existingFolders, nowIso));
      }

      committedFiles.push({
        id: existingByDrive?.id ?? generateDemoId('file'),
        poolId: account.poolId,
        virtualPath,
        name: getDemoBaseName(virtualPath),
        sizeBytes: item.sizeBytes,
        mimeType: item.mimeType,
        hash: item.hash,
        accountId: account.id,
        driveFileId: item.driveFileId,
        folderId: parentDir === '/' ? null : formatDemoFolderId(account.poolId, parentDir),
        isTrashed: false,
        trashedAt: null,
        createdAt: existingByDrive?.createdAt ?? nowIso,
        updatedAt: nowIso,
      });
    }

    const { nextDisc, promotedTargets } = applyDemoAcceptance(
      disc, report, committedFiles, input.conflictTargetDriveFileIds
    );

    const updatedAccount: DemoAccountRecord | null =
      totalDelta !== 0
        ? {
            ...account,
            quotaUsedBytes: Math.min(
              account.quotaLimitBytes,
              Math.max(0, account.quotaUsedBytes + totalDelta)
            ),
            updatedAt: nowIso,
          }
        : null;

    if (committedFiles.length > 0) {
      await runStoreMutation(['files', 'folders', 'accounts', 'discrepancies'], (tx) => {
        const foldersStore = tx.objectStore('folders');
        const filesStore = tx.objectStore('files');
        for (const folder of createdFolders) foldersStore.put(folder);
        for (const file of committedFiles) filesStore.put(file);
        if (updatedAccount) tx.objectStore('accounts').put(updatedAccount);
        if (nextDisc) tx.objectStore('discrepancies').put(nextDisc);
      });
    }

    return { acceptedCount: committedFiles.length, skippedConflicts, promotedTargets };
  });
}

export async function handleEjectAllExternalFiles(accountId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = assertAccountNotInSharePool(
      state,
      accountId,
      'External change resolution is disabled for Share Pool accounts'
    );

    const disc = state.discrepancies.find((d) => d.accountId === accountId);
    if (!disc) {
      return { ejectedCount: 0, failedCount: 0 };
    }

    const pool = state.pools.find((p) => p.id === account.poolId);
    const poolFolderName = pool?.driveFolderName ?? `_Tsubasa~ Pool ${account.poolId}`;
    const classified = classifyDemoDiscrepancyReport(state, account, disc, poolFolderName);
    const targets = [...classified.unindexed, ...classified.modified];
    if (targets.length === 0) {
      return { ejectedCount: 0, failedCount: 0 };
    }

    const targetDriveIds = new Set(targets.map((i) => i.driveFileId));
    const fileIdsToRemove = state.files
      .filter((f) => f.accountId === accountId && targetDriveIds.has(f.driveFileId))
      .map((f) => f.id);

    const nextDisc: DemoDiscrepancyRecord = {
      ...disc,
      unindexed: disc.unindexed.filter((i) => !targetDriveIds.has(i.driveFileId)),
      modified: disc.modified.filter((i) => !targetDriveIds.has(i.driveFileId)),
    };

    await runStoreMutation(['files', 'discrepancies'], (tx) => {
      const filesStore = tx.objectStore('files');
      for (const id of fileIdsToRemove) filesStore.delete(id);
      tx.objectStore('discrepancies').put(nextDisc);
    });

    return { ejectedCount: targets.length, failedCount: 0 };
  });
}

export async function handleMoveToRoot(accountId: string, driveFileId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    assertAccountNotInSharePool(
      state,
      accountId,
      'External change resolution is disabled for Share Pool accounts'
    );

    const disc = state.discrepancies.find((d) => d.accountId === accountId);
    const matchingFileIds = state.files
      .filter((f) => f.accountId === accountId && f.driveFileId === driveFileId)
      .map((f) => f.id);
    const nextDisc = disc ? stripDriveIdFromDiscrepancy(disc, driveFileId) : null;

    await runStoreMutation(['files', 'discrepancies'], (tx) => {
      const filesStore = tx.objectStore('files');
      for (const id of matchingFileIds) filesStore.delete(id);
      if (nextDisc) tx.objectStore('discrepancies').put(nextDisc);
    });

    return { success: true, accountId, driveFileId };
  });
}

export async function handleRemoveMissing(accountId: string, driveFileId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = assertAccountNotInSharePool(
      state,
      accountId,
      'External change resolution is disabled for Share Pool accounts'
    );

    const disc = state.discrepancies.find((d) => d.accountId === accountId);
    const matchingFiles = state.files.filter(
      (f) => f.accountId === accountId && f.driveFileId === driveFileId
    );
    const removedBytes = matchingFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    const nextDisc = disc ? stripDriveIdFromDiscrepancy(disc, driveFileId) : null;
    const updatedAccount: DemoAccountRecord | null =
      removedBytes > 0
        ? {
            ...account,
            quotaUsedBytes: Math.max(0, account.quotaUsedBytes - removedBytes),
            updatedAt: new Date().toISOString(),
          }
        : null;

    await runStoreMutation(['files', 'accounts', 'discrepancies'], (tx) => {
      const filesStore = tx.objectStore('files');
      for (const f of matchingFiles) filesStore.delete(f.id);
      if (updatedAccount) tx.objectStore('accounts').put(updatedAccount);
      if (nextDisc) tx.objectStore('discrepancies').put(nextDisc);
    });

    return { success: true, accountId, driveFileId };
  });
}

function staleDemoConflict(): never {
  throw new DemoHttpError(409, 'The conflict changed. Review the updated copies before trying again.', 'ITEM_EXISTS');
}

function validateDemoTrash(
  state: DemoDatabaseState,
  account: DemoAccountRecord,
  report: DiscrepancyReport | null,
  conflict: PathConflictItem | undefined,
  expected: ExpectedConflictTarget | undefined,
  targetPath: string | undefined,
  requireExactMatch = true
) {
  if (!conflict || conflict.accountId !== account.id ||
      (targetPath !== undefined && normalizeVirtualPath(targetPath) !== conflict.virtualPath)) {
    staleDemoConflict();
  }
  const kept = conflict.existingFile;
  const source = conflict.conflictSource ?? 'indexed';
  if (kept.driveFileId === conflict.driveFileId || (expected && (
    expected.source !== source || expected.fileId !== kept.fileId ||
    expected.accountId !== kept.accountId || expected.driveFileId !== kept.driveFileId
  ))) staleDemoConflict();

  const occupant = state.files.find((file) =>
    file.poolId === account.poolId && !file.isTrashed && file.virtualPath === conflict.virtualPath);
  const matchesTarget = (file: ExternalDiscrepancyItem) =>
    file.driveFileId === kept.driveFileId && file.virtualPath === conflict.virtualPath;
  const primary = source === 'indexed'
    ? occupant
    : report?.unindexed.find(matchesTarget) ?? report?.modified.find(matchesTarget);
  if (!primary || primary.driveFileId !== kept.driveFileId || primary.accountId !== kept.accountId) {
    staleDemoConflict();
  }
  if (source === 'indexed') {
    if (occupant?.id !== kept.fileId) staleDemoConflict();
  } else {
    const indexed = state.files.find((file) => file.accountId === account.id && file.driveFileId === kept.driveFileId);
    if (occupant || kept.accountId !== account.id || indexed?.isTrashed ||
        (indexed?.id ?? '') !== kept.fileId) staleDemoConflict();
  }
  if (requireExactMatch && !sameDemoContent(conflict, primary)) staleDemoConflict();
}

export async function handleResolveConflict(input: {
  accountId: string;
  driveFileId: string;
  resolution: 'keep_both' | 'deduplicate' | 'replace_existing' | 'eject';
  targetVirtualPath?: string;
  replacedDriveFileId?: string;
  expectedTarget?: ExpectedConflictTarget;
  requireExactMatch?: boolean;
}) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = assertAccountNotInSharePool(
      state,
      input.accountId,
      'Conflict resolution is disabled for Share Pool accounts'
    );

    const pool = state.pools.find((p) => p.id === account.poolId);
    const poolFolderName = pool?.driveFolderName ?? `_Tsubasa~ Pool ${account.poolId}`;
    const disc = state.discrepancies.find((d) => d.accountId === account.id);
    const classified = disc ? classifyDemoDiscrepancyReport(state, account, disc, poolFolderName) : null;
    const conflict: PathConflictItem | undefined = classified?.conflicts.find(
      (c) => c.driveFileId === input.driveFileId
    );
    const fallbackItem: ExternalDiscrepancyItem | undefined =
      classified?.unindexed.find((u) => u.driveFileId === input.driveFileId) ??
      classified?.modified.find((m) => m.driveFileId === input.driveFileId) ??
      disc?.unindexed.find((u) => u.driveFileId === input.driveFileId) ??
      disc?.modified.find((m) => m.driveFileId === input.driveFileId) ??
      disc?.overCeiling.find((o) => o.driveFileId === input.driveFileId);
    const existingRowsByDrive = state.files.filter(
      (f) => f.accountId === account.id && f.driveFileId === input.driveFileId
    );
    const primaryExisting = existingRowsByDrive[0];
    const extraExistingIds = existingRowsByDrive.slice(1).map((f) => f.id);
    const prevSourceSizeBytes = existingRowsByDrive.reduce((sum, f) => sum + f.sizeBytes, 0);
    const nextDisc = disc ? stripDriveIdFromDiscrepancy(disc, input.driveFileId) : null;
    const nowIso = new Date().toISOString();

    if (input.resolution === 'deduplicate') {
      validateDemoTrash(state, account, classified, conflict, input.expectedTarget,
        input.targetVirtualPath, input.requireExactMatch);
    }
    if (input.resolution === 'eject' || input.resolution === 'deduplicate') {
      const updatedAccount: DemoAccountRecord | null =
        input.resolution === 'deduplicate' && prevSourceSizeBytes > 0
          ? {
              ...account,
              quotaUsedBytes: Math.min(
                account.quotaLimitBytes,
                Math.max(0, account.quotaUsedBytes - prevSourceSizeBytes)
              ),
              updatedAt: nowIso,
            }
          : null;

      await runStoreMutation(['files', 'accounts', 'discrepancies'], (tx) => {
        const filesStore = tx.objectStore('files');
        for (const row of existingRowsByDrive) filesStore.delete(row.id);
        if (updatedAccount) tx.objectStore('accounts').put(updatedAccount);
        if (nextDisc) tx.objectStore('discrepancies').put(nextDisc);
      });
      return { success: true, resolution: input.resolution };
    }

    const sourceMeta = conflict
      ? {
          driveFileId: conflict.driveFileId,
          virtualPath: conflict.virtualPath,
          sizeBytes: conflict.sizeBytes,
          mimeType: conflict.mimeType,
          hash: conflict.hash,
        }
      : fallbackItem
        ? {
            driveFileId: fallbackItem.driveFileId,
            virtualPath: fallbackItem.virtualPath,
            sizeBytes: fallbackItem.sizeBytes,
            mimeType: fallbackItem.mimeType,
            hash: fallbackItem.hash,
          }
        : primaryExisting
          ? {
              driveFileId: primaryExisting.driveFileId,
              virtualPath: primaryExisting.virtualPath,
              sizeBytes: primaryExisting.sizeBytes,
              mimeType: primaryExisting.mimeType,
              hash: primaryExisting.hash,
            }
          : null;

    if (!sourceMeta) {
      throw new DemoHttpError(404, `File ${input.driveFileId} not found`, 'NOT_FOUND');
    }

    assertValidDemoFileSize(sourceMeta.sizeBytes);

    const activePaths = new Set(
      state.files.filter((f) => f.poolId === account.poolId && !f.isTrashed).map((f) => f.virtualPath)
    );
    if (disc) {
      for (const item of [...disc.unindexed, ...disc.modified, ...disc.conflicts, ...disc.overCeiling]) {
        if (item.driveFileId !== sourceMeta.driveFileId) {
          activePaths.add(normalizeVirtualPath(item.virtualPath));
        }
      }
    }
    const existingFolders = new Map(
      state.folders.filter((f) => f.poolId === account.poolId).map((f) => [f.virtualPath, f])
    );

    if (input.resolution === 'keep_both') {
      const basePath = normalizeVirtualPath(input.targetVirtualPath ?? sourceMeta.virtualPath);
      const uniquePath = allocateUniquePath({
        targetDir: getParentDir(basePath),
        baseName: getDemoBaseName(basePath),
        kind: 'file',
        style: 'copy',
        startCounter: 1,
        skipBase: true,
        isTaken: (p) => activePaths.has(p) || existingFolders.has(p),
      });
      const parentDir = getParentDir(uniquePath);
      const createdFolders =
        parentDir !== '/'
          ? ensureFolderChainRecords(account.poolId, parentDir, existingFolders, nowIso)
          : [];

      const newFile: DemoFileRecord = {
        id: primaryExisting?.id ?? generateDemoId('file'),
        poolId: account.poolId,
        virtualPath: uniquePath,
        name: getDemoBaseName(uniquePath),
        sizeBytes: sourceMeta.sizeBytes,
        mimeType: sourceMeta.mimeType,
        hash: sourceMeta.hash,
        accountId: account.id,
        driveFileId: sourceMeta.driveFileId,
        folderId: parentDir === '/' ? null : formatDemoFolderId(account.poolId, parentDir),
        isTrashed: false,
        trashedAt: null,
        createdAt: primaryExisting?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const sizeDelta = sourceMeta.sizeBytes - prevSourceSizeBytes;
      const updatedAccount: DemoAccountRecord | null =
        sizeDelta !== 0
          ? {
              ...account,
              quotaUsedBytes: Math.min(
                account.quotaLimitBytes,
                Math.max(0, account.quotaUsedBytes + sizeDelta)
              ),
              updatedAt: nowIso,
            }
          : null;

      await runStoreMutation(['files', 'folders', 'accounts', 'discrepancies'], (tx) => {
        const filesStore = tx.objectStore('files');
        const foldersStore = tx.objectStore('folders');
        for (const extraId of extraExistingIds) filesStore.delete(extraId);
        for (const f of createdFolders) foldersStore.put(f);
        filesStore.put(newFile);
        if (updatedAccount) tx.objectStore('accounts').put(updatedAccount);
        if (nextDisc) tx.objectStore('discrepancies').put(nextDisc);
      });

      return { success: true, resolution: input.resolution, virtualPath: uniquePath };
    }

    const targetPath = normalizeVirtualPath(input.targetVirtualPath ?? sourceMeta.virtualPath);
    const replaced = state.files.find(
      (f) =>
        f.poolId === account.poolId &&
        !f.isTrashed &&
        f.virtualPath === targetPath &&
        (f.driveFileId !== sourceMeta.driveFileId || f.accountId !== account.id)
    );
    const discSiblingsAtPath = disc
      ? [...disc.modified, ...disc.unindexed, ...disc.conflicts].filter(
          (item) =>
            item.driveFileId !== sourceMeta.driveFileId &&
            normalizeVirtualPath(item.virtualPath) === targetPath
        )
      : [];

    const throwTargetChanged = (): never => {
      throw new DemoHttpError(
        409,
        `The conflict target at "${targetPath}" changed. Scan again before replacing it.`,
        'ITEM_EXISTS'
      );
    };

    const expected = input.expectedTarget;
    if (
      expected &&
      expected.driveFileId === sourceMeta.driveFileId &&
      expected.accountId === account.id
    ) {
      throwTargetChanged();
    }
    if (
      expected &&
      expected.source === 'indexed' &&
      (!replaced ||
        replaced.id !== expected.fileId ||
        replaced.accountId !== expected.accountId ||
        replaced.driveFileId !== expected.driveFileId)
    ) {
      throwTargetChanged();
    }
    if (expected && expected.source === 'unindexed' && replaced) {
      throwTargetChanged();
    }

    let replacedUnindexedDriveId: string | undefined;
    if (replaced) {
      if (input.replacedDriveFileId && input.replacedDriveFileId !== replaced.driveFileId) {
        throwTargetChanged();
      }
    } else {
      const candidateSiblingDriveId =
        expected?.driveFileId ??
        input.replacedDriveFileId ??
        (conflict?.conflictSource === 'unindexed' ? conflict.existingFile.driveFileId : undefined) ??
        discSiblingsAtPath[0]?.driveFileId;

      if (candidateSiblingDriveId && candidateSiblingDriveId !== sourceMeta.driveFileId) {
        if (expected && expected.accountId !== account.id) {
          throwTargetChanged();
        }
        const isIndexedOnAccount = state.files.some(
          (f) => f.accountId === account.id && f.driveFileId === candidateSiblingDriveId
        );
        if (isIndexedOnAccount) {
          throwTargetChanged();
        }
        const matchingSibling = discSiblingsAtPath.find(
          (item) => item.driveFileId === candidateSiblingDriveId
        );
        if (!matchingSibling) {
          throwTargetChanged();
        }
        replacedUnindexedDriveId = candidateSiblingDriveId;
      } else if (expected || input.replacedDriveFileId) {
        throwTargetChanged();
      }
    }

    const parentDir = getParentDir(targetPath);
    const createdFolders =
      parentDir !== '/'
        ? ensureFolderChainRecords(account.poolId, parentDir, existingFolders, nowIso)
        : [];

    let finalDisc = nextDisc;
    if (finalDisc && replaced && replaced.accountId === account.id) {
      finalDisc = stripDriveIdFromDiscrepancy(finalDisc, replaced.driveFileId);
    }
    if (finalDisc && replacedUnindexedDriveId) {
      finalDisc = stripDriveIdFromDiscrepancy(finalDisc, replacedUnindexedDriveId);
    }

    const newFile: DemoFileRecord = {
      id: primaryExisting?.id ?? generateDemoId('file'),
      poolId: account.poolId,
      virtualPath: targetPath,
      name: getDemoBaseName(targetPath),
      sizeBytes: sourceMeta.sizeBytes,
      mimeType: sourceMeta.mimeType,
      hash: sourceMeta.hash,
      accountId: account.id,
      driveFileId: sourceMeta.driveFileId,
      folderId: parentDir === '/' ? null : formatDemoFolderId(account.poolId, parentDir),
      isTrashed: false,
      trashedAt: null,
      createdAt: primaryExisting?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (finalDisc) {
      finalDisc.conflicts = finalDisc.conflicts.map((sibling) => {
        if (sibling.virtualPath !== targetPath) return sibling;
        return {
          ...sibling,
          conflictSource: 'indexed',
          isExactDuplicate: sameDemoContent(sibling, newFile),
          existingFile: {
            fileId: newFile.id,
            driveFileId: newFile.driveFileId,
            accountId: account.id,
            accountEmail: account.email,
            accountDisplayName: account.displayName,
            sizeBytes: newFile.sizeBytes,
            hash: newFile.hash,
            updatedAt: newFile.updatedAt,
            updatedAtSource: 'index',
          },
        };
      });
    }

    const quotaDeltaByAccount = new Map<string, number>();
    if (replaced) {
      quotaDeltaByAccount.set(
        replaced.accountId,
        (quotaDeltaByAccount.get(replaced.accountId) ?? 0) - replaced.sizeBytes
      );
    }
    const sourceDelta = sourceMeta.sizeBytes - prevSourceSizeBytes;
    if (sourceDelta !== 0) {
      quotaDeltaByAccount.set(
        account.id,
        (quotaDeltaByAccount.get(account.id) ?? 0) + sourceDelta
      );
    }

    const updatedAccounts: DemoAccountRecord[] = [];
    for (const [accId, delta] of quotaDeltaByAccount) {
      if (delta === 0) continue;
      const acc = state.accounts.find((a) => a.id === accId);
      if (!acc) continue;
      updatedAccounts.push({
        ...acc,
        quotaUsedBytes: Math.min(acc.quotaLimitBytes, Math.max(0, acc.quotaUsedBytes + delta)),
        updatedAt: nowIso,
      });
    }

    await runStoreMutation(['files', 'folders', 'accounts', 'discrepancies'], (tx) => {
      const filesStore = tx.objectStore('files');
      const foldersStore = tx.objectStore('folders');
      const accountsStore = tx.objectStore('accounts');
      if (replaced) filesStore.delete(replaced.id);
      for (const extraId of extraExistingIds) filesStore.delete(extraId);
      for (const f of createdFolders) foldersStore.put(f);
      filesStore.put(newFile);
      for (const acc of updatedAccounts) accountsStore.put(acc);
      if (finalDisc) tx.objectStore('discrepancies').put(finalDisc);
    });

    const effectiveReplacedDriveFileId = replaced?.driveFileId ?? replacedUnindexedDriveId;
    return {
      success: true,
      resolution: input.resolution,
      virtualPath: targetPath,
      ...(effectiveReplacedDriveFileId ? { replacedDriveFileId: effectiveReplacedDriveFileId } : {}),
    };
  });
}

export async function handleResolveConflictsBatch(input: {
  accountId: string;
  items: Array<{ driveFileId: string; targetVirtualPath?: string; expectedTarget?: ExpectedConflictTarget }>;
  resolution: 'keep_both' | 'deduplicate';
}) {
  const initialState = await loadDemoState();
  assertAccountNotInSharePool(
    initialState,
    input.accountId,
    'Conflict resolution is disabled for Share Pool accounts'
  );

  const results: Array<{
    driveFileId: string;
    success: boolean;
    virtualPath?: string;
    error?: string;
    code?: string;
  }> = [];
  let failedCount = 0;
  const incoming = new Set<string>();
  const blocked = new Set<string>();
  if (input.resolution === 'deduplicate') {
    for (const item of input.items) {
      if (incoming.has(item.driveFileId)) blocked.add(item.driveFileId);
      incoming.add(item.driveFileId);
    }
    for (const item of input.items) {
      if (item.expectedTarget && incoming.has(item.expectedTarget.driveFileId)) {
        blocked.add(item.driveFileId);
        blocked.add(item.expectedTarget.driveFileId);
      }
    }
  }

  for (const item of input.items) {
    try {
      if (blocked.has(item.driveFileId)) staleDemoConflict();
      const resolved = await handleResolveConflict({
        expectedTarget: item.expectedTarget,
        accountId: input.accountId,
        driveFileId: item.driveFileId,
        resolution: input.resolution,
        targetVirtualPath: item.targetVirtualPath,
      });
      results.push({
        driveFileId: item.driveFileId,
        success: true,
        ...(resolved.virtualPath ? { virtualPath: resolved.virtualPath } : {}),
      });
    } catch (err) {
      failedCount += 1;
      results.push({
        driveFileId: item.driveFileId,
        success: false,
        ...(err instanceof DemoHttpError && err.code === 'ITEM_EXISTS' ? { code: err.code } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    resolvedCount: results.length - failedCount,
    failedCount,
    results,
  };
}

const activeDemoRebalanceAccounts = new Map<string, symbol>();
registerDemoResetListener(() => {
  activeDemoRebalanceAccounts.clear();
});

function assertDemoAccountsNotBusy(sourceAccountId: string, targetAccountId: string): void {
  if (
    activeDemoRebalanceAccounts.has(sourceAccountId) ||
    activeDemoRebalanceAccounts.has(targetAccountId)
  ) {
    throw new DemoHttpError(
      409,
      'One of the selected accounts is already transferring files',
      'ACCOUNT_BUSY'
    );
  }
}

function validateDemoRebalanceBatch(
  state: DemoDatabaseState,
  fileIds: string[],
  targetAccountId: string,
  sharePoolMessage = 'Moving Share Pool files between accounts is disabled'
): {
  sourceAccountId: string;
  sourceAccount: DemoAccountRecord;
  targetAccount: DemoAccountRecord;
  batchFiles: DemoFileRecord[];
  totalBytes: number;
} {
  if (fileIds.length === 0) {
    throw new DemoHttpError(400, 'fileIds must be a non-empty array', 'VALIDATION_ERROR');
  }

  const uniqueIds = Array.from(new Set(fileIds));
  const fileById = new Map(state.files.map((f) => [f.id, f]));
  const batchFiles: DemoFileRecord[] = [];
  for (const id of uniqueIds) {
    const f = fileById.get(id);
    if (!f) {
      throw new DemoHttpError(400, `File ${id} not found`, 'VALIDATION_ERROR');
    }
    batchFiles.push(f);
  }

  const sourceAccountId = batchFiles[0].accountId;
  if (batchFiles.some((f) => f.accountId !== sourceAccountId)) {
    throw new DemoHttpError(
      400,
      'All files in a single batch rebalance must belong to the same source account',
      'VALIDATION_ERROR'
    );
  }
  if (sourceAccountId === targetAccountId) {
    throw new DemoHttpError(400, 'Target account must be different from source account', 'VALIDATION_ERROR');
  }
  assertDemoAccountsNotBusy(sourceAccountId, targetAccountId);

  const sourceAccount = state.accounts.find((a) => a.id === sourceAccountId);
  if (!sourceAccount) {
    throw new DemoHttpError(400, `Source account ${sourceAccountId} not registered`, 'VALIDATION_ERROR');
  }
  assertNotSharePool(state, sourceAccount.poolId, sharePoolMessage);

  const targetAccount = state.accounts.find((a) => a.id === targetAccountId);
  if (!targetAccount || !targetAccount.authorized) {
    throw new DemoHttpError(400, `Target account ${targetAccountId} not registered`, 'VALIDATION_ERROR');
  }
  if (targetAccount.poolId !== sourceAccount.poolId) {
    throw new DemoHttpError(400, 'Cannot rebalance files across different storage pools', 'VALIDATION_ERROR');
  }
  if (targetAccount.isDisabled) {
    throw new DemoHttpError(400, `Target account ${targetAccountId} is disabled`, 'VALIDATION_ERROR');
  }

  const totalBytes = batchFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const targetHeadroom = calculateHeadroom(targetAccount.quotaLimitBytes, targetAccount.quotaUsedBytes);
  if (targetHeadroom < totalBytes) {
    throw new DemoInsufficientStorageError(
      `Target account ${targetAccount.email} does not have enough headroom for batch of ${totalBytes} bytes`
    );
  }

  const nowMs = Date.now();
  const statsMap = computeTransferStatsByAccount([targetAccountId], state.transferLogs, nowMs);
  const targetStats = statsMap.get(targetAccountId) ?? buildEmptyTransferStats(targetAccountId);
  if (targetStats.remainingUploadBytes24h < totalBytes) {
    throw new DemoInsufficientStorageError(
      `Target account ${targetAccount.email} has insufficient Google 750 GB daily transfer quota`
    );
  }

  return {
    sourceAccountId,
    sourceAccount,
    targetAccount,
    batchFiles,
    totalBytes,
  };
}

function executeRebalanceFilesInState(
  state: DemoDatabaseState,
  fileIds: string[],
  targetAccountId: string
): {
  batchResult: DemoBatchRebalanceResult;
  updatedFiles: DemoFileRecord[];
  updatedSource: DemoAccountRecord;
  updatedTarget: DemoAccountRecord;
  newLogs: DemoTransferLogRecord[];
} {
  const { sourceAccountId, sourceAccount, targetAccount, batchFiles, totalBytes } =
    validateDemoRebalanceBatch(state, fileIds, targetAccountId);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const results: DemoRebalanceOperationResult[] = [];
  const updatedFiles: DemoFileRecord[] = [];
  const newLogs: DemoTransferLogRecord[] = [];

  for (const file of batchFiles) {
    const newDriveFileId = generateDemoId('demo-drv');
    updatedFiles.push({
      ...file,
      accountId: targetAccountId,
      driveFileId: newDriveFileId,
      updatedAt: nowIso,
    });
    if (file.sizeBytes > 0) {
      newLogs.push({
        id: generateDemoId('tx'),
        accountId: targetAccountId,
        transferType: 'upload',
        byteCount: file.sizeBytes,
        timestamp: nowMs,
      });
    }
    results.push({
      fileId: file.id,
      virtualPath: file.virtualPath,
      sourceAccountId,
      targetAccountId,
      newDriveFileId,
      bytesMoved: file.sizeBytes,
    });
  }

  const updatedSource: DemoAccountRecord = {
    ...sourceAccount,
    quotaUsedBytes: Math.max(0, sourceAccount.quotaUsedBytes - totalBytes),
    updatedAt: nowIso,
  };
  const updatedTarget: DemoAccountRecord = {
    ...targetAccount,
    quotaUsedBytes: targetAccount.quotaUsedBytes + totalBytes,
    updatedAt: nowIso,
  };

  return {
    batchResult: {
      sourceAccountId,
      targetAccountId,
      totalFiles: results.length,
      totalBytesMoved: totalBytes,
      results,
    },
    updatedFiles,
    updatedSource,
    updatedTarget,
    newLogs,
  };
}

export async function handleRebalanceFile(fileId: string, targetAccountId: string) {
  const batch = await handleRebalanceBatch([fileId], targetAccountId);
  return batch.results[0];
}

export async function handleRebalanceBatch(fileIds: string[], targetAccountId: string) {
  return withDemoWriteLock(async () => {
    if (fileIds.length === 0) {
      throw new DemoHttpError(400, 'fileIds must be a non-empty array', 'VALIDATION_ERROR');
    }
    const state = await loadDemoState();
    const { batchResult, updatedFiles, updatedSource, updatedTarget, newLogs } =
      executeRebalanceFilesInState(state, fileIds, targetAccountId);

    await runStoreMutation(['files', 'accounts', 'transferLogs'], (tx) => {
      const filesStore = tx.objectStore('files');
      const accountsStore = tx.objectStore('accounts');
      const logsStore = tx.objectStore('transferLogs');
      for (const f of updatedFiles) filesStore.put(f);
      accountsStore.put(updatedSource);
      accountsStore.put(updatedTarget);
      for (const log of newLogs) logsStore.put(log);
    });

    return batchResult;
  });
}

export async function prepareDemoRebalanceBatch(
  fileIds: string[],
  targetAccountId: string
): Promise<PreparedDemoRebalanceBatch> {
  return withDemoWriteLock(async () => {
    const resetGeneration = getDemoResetGeneration();
    const state = await loadDemoState();
    const validated = validateDemoRebalanceBatch(
      state,
      fileIds,
      targetAccountId,
      'Moving Share Pool files in batches is disabled'
    );

    const ownerToken = Symbol('demo-rebalance');
    activeDemoRebalanceAccounts.set(validated.sourceAccountId, ownerToken);
    activeDemoRebalanceAccounts.set(targetAccountId, ownerToken);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (activeDemoRebalanceAccounts.get(validated.sourceAccountId) === ownerToken) {
        activeDemoRebalanceAccounts.delete(validated.sourceAccountId);
      }
      if (activeDemoRebalanceAccounts.get(targetAccountId) === ownerToken) {
        activeDemoRebalanceAccounts.delete(targetAccountId);
      }
    };

    return {
      sourceAccountId: validated.sourceAccountId,
      targetAccountId,
      batchFiles: validated.batchFiles,
      totalBytes: validated.totalBytes,
      resetGeneration,
      release,
    };
  });
}

export async function runDemoRebalanceBatchStream(
  prepared: PreparedDemoRebalanceBatch,
  options: {
    onProgress: (event: AccountMoveProgressEvent) => void;
    signal?: AbortSignal;
  }
): Promise<void> {
  const { targetAccountId, batchFiles, totalBytes, resetGeneration, release } = prepared;
  const { onProgress, signal } = options;

  const cancelController = new AbortController();
  const onExternalAbort = () => cancelController.abort();
  if (signal?.aborted) {
    cancelController.abort();
  } else {
    signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const unregisterReset = registerDemoResetListener(() => {
    cancelController.abort();
  });

  const isCancelled = () =>
    cancelController.signal.aborted || getDemoResetGeneration() !== resetGeneration;

  let movedCount = 0;
  let failedCount = 0;
  let movedBytes = 0;
  let aborted = false;

  try {
    if (isCancelled()) {
      aborted = true;
      return;
    }

    onProgress({
      type: 'start',
      totalFiles: batchFiles.length,
      totalBytes,
    });

    const stepDelayMs =
      batchFiles.length <= 1
        ? 320
        : Math.max(120, Math.min(280, Math.round(1400 / batchFiles.length)));

    for (const file of batchFiles) {
      if (isCancelled()) {
        aborted = true;
        break;
      }

      onProgress({
        type: 'file_start',
        fileId: file.id,
        virtualPath: file.virtualPath,
      });

      const sleptOk = await sleepWithAbort(stepDelayMs, cancelController.signal);
      if (!sleptOk || isCancelled()) {
        aborted = true;
        break;
      }

      try {
        const committed = await withDemoWriteLock(async () => {
          if (isCancelled()) {
            return null;
          }

          const liveFile = await getRecordByKey<DemoFileRecord>('files', file.id);
          if (!liveFile) {
            throw new Error(`File ${file.name} not found`);
          }
          if (liveFile.accountId === targetAccountId) {
            return { newDriveFileId: liveFile.driveFileId, bytesMoved: 0 };
          }

          const liveSource = await getRecordByKey<DemoAccountRecord>('accounts', liveFile.accountId);
          const liveTarget = await getRecordByKey<DemoAccountRecord>('accounts', targetAccountId);
          if (!liveSource || !liveTarget || !liveTarget.authorized) {
            throw new Error('Source or target account is no longer available');
          }
          if (liveTarget.isDisabled) {
            throw new Error(`Target account ${liveTarget.email} is disabled`);
          }

          const headroom = calculateHeadroom(liveTarget.quotaLimitBytes, liveTarget.quotaUsedBytes);
          if (headroom < liveFile.sizeBytes) {
            throw new DemoInsufficientStorageError(
              `Target account ${liveTarget.email} does not have enough headroom for ${liveFile.name}`
            );
          }

          const nowMs = Date.now();
          const transferLogs = await getAllRecords<DemoTransferLogRecord>('transferLogs');
          const statsMap = computeTransferStatsByAccount([targetAccountId], transferLogs, nowMs);
          const targetStats =
            statsMap.get(targetAccountId) ?? buildEmptyTransferStats(targetAccountId);
          if (targetStats.remainingUploadBytes24h < liveFile.sizeBytes) {
            throw new DemoInsufficientStorageError(
              `Target account ${liveTarget.email} has insufficient Google 750 GB daily transfer quota`
            );
          }

          const nowIso = new Date(nowMs).toISOString();
          const newDriveFileId = generateDemoId('demo-drv');

          const updatedFile: DemoFileRecord = {
            ...liveFile,
            accountId: targetAccountId,
            driveFileId: newDriveFileId,
            updatedAt: nowIso,
          };
          const updatedSource: DemoAccountRecord = {
            ...liveSource,
            quotaUsedBytes: Math.max(0, liveSource.quotaUsedBytes - liveFile.sizeBytes),
            updatedAt: nowIso,
          };
          const updatedTarget: DemoAccountRecord = {
            ...liveTarget,
            quotaUsedBytes: liveTarget.quotaUsedBytes + liveFile.sizeBytes,
            updatedAt: nowIso,
          };
          const logRecord: DemoTransferLogRecord | null =
            liveFile.sizeBytes > 0
              ? {
                  id: generateDemoId('tx'),
                  accountId: targetAccountId,
                  transferType: 'upload',
                  byteCount: liveFile.sizeBytes,
                  timestamp: nowMs,
                }
              : null;

          await runStoreMutation(['files', 'accounts', 'transferLogs'], (tx) => {
            tx.objectStore('files').put(updatedFile);
            tx.objectStore('accounts').put(updatedSource);
            tx.objectStore('accounts').put(updatedTarget);
            if (logRecord) {
              tx.objectStore('transferLogs').put(logRecord);
            }
          });

          return { newDriveFileId, bytesMoved: liveFile.sizeBytes };
        });

        if (!committed) {
          aborted = true;
          break;
        }

        movedCount += 1;
        movedBytes += committed.bytesMoved;
        onProgress({
          type: 'file_done',
          fileId: file.id,
          bytesMoved: committed.bytesMoved,
          newDriveFileId: committed.newDriveFileId,
        });
      } catch (err) {
        if (isCancelled()) {
          aborted = true;
          break;
        }
        failedCount += 1;
        onProgress({
          type: 'file_error',
          fileId: file.id,
          virtualPath: file.virtualPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    unregisterReset();
    signal?.removeEventListener('abort', onExternalAbort);
    release();
  }

  if (!aborted && !isCancelled()) {
    onProgress({
      type: 'complete',
      movedCount,
      failedCount,
      movedBytes,
    });
  }
}

export async function handleAutoRebalance(sourceAccountId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const sourceAccount = assertAccountNotInSharePool(
      state,
      sourceAccountId,
      'Auto-rebalance is disabled for Share Pool accounts'
    );

    const usable = calculateUsableLimit(sourceAccount.quotaLimitBytes);
    if (sourceAccount.quotaUsedBytes <= usable) {
      return { results: [] as DemoRebalanceOperationResult[] };
    }

    const excessBytes = sourceAccount.quotaUsedBytes - usable;
    const candidateFiles = state.files
      .filter((f) => f.accountId === sourceAccountId)
      .sort((a, b) => b.sizeBytes - a.sizeBytes);

    if (candidateFiles.length === 0) {
      return { results: [] as DemoRebalanceOperationResult[] };
    }

    const nowMs = Date.now();
    const targetCandidates = state.accounts.filter(
      (a) =>
        a.poolId === sourceAccount.poolId &&
        a.id !== sourceAccountId &&
        a.authorized &&
        !a.isDisabled &&
        a.syncState !== 'error'
    );

    const statsMap = computeTransferStatsByAccount(
      targetCandidates.map((c) => c.id),
      state.transferLogs,
      nowMs
    );
    const targetStates = targetCandidates.map((c) => ({
      id: c.id,
      headroomBytes: calculateHeadroom(c.quotaLimitBytes, c.quotaUsedBytes),
      remainingDailyBytes: (statsMap.get(c.id) ?? buildEmptyTransferStats(c.id)).remainingUploadBytes24h,
    }));

    let remainingExcess = excessBytes;
    const groupedByTarget = new Map<string, string[]>();

    for (const file of candidateFiles) {
      if (remainingExcess <= 0) break;
      const eligible = targetStates.filter(
        (t) => t.headroomBytes >= file.sizeBytes && t.remainingDailyBytes >= file.sizeBytes
      );
      if (eligible.length === 0) continue;

      eligible.sort((a, b) => b.headroomBytes - a.headroomBytes);
      const chosen = eligible[0];

      const list = groupedByTarget.get(chosen.id) ?? [];
      list.push(file.id);
      groupedByTarget.set(chosen.id, list);

      remainingExcess -= file.sizeBytes;
      chosen.headroomBytes -= file.sizeBytes;
      chosen.remainingDailyBytes -= file.sizeBytes;
    }

    if (groupedByTarget.size === 0) {
      return { results: [] as DemoRebalanceOperationResult[] };
    }

    const nowIso = new Date(nowMs).toISOString();
    const allResults: DemoRebalanceOperationResult[] = [];
    const mutatedFiles: DemoFileRecord[] = [];
    const mutatedAccounts = new Map<string, DemoAccountRecord>([[sourceAccount.id, { ...sourceAccount }]]);
    const newLogs: DemoTransferLogRecord[] = [];

    for (const [targetId, fileIds] of groupedByTarget) {
      const targetAcc = state.accounts.find((a) => a.id === targetId);
      if (!targetAcc) continue;
      const runningTarget = mutatedAccounts.get(targetId) ?? { ...targetAcc };
      const runningSource = mutatedAccounts.get(sourceAccount.id)!;

      for (const fileId of fileIds) {
        const file = state.files.find((f) => f.id === fileId);
        if (!file) continue;

        const newDriveFileId = generateDemoId('demo-drv');
        mutatedFiles.push({
          ...file,
          accountId: targetId,
          driveFileId: newDriveFileId,
          updatedAt: nowIso,
        });
        runningSource.quotaUsedBytes = Math.max(0, runningSource.quotaUsedBytes - file.sizeBytes);
        runningSource.updatedAt = nowIso;
        runningTarget.quotaUsedBytes += file.sizeBytes;
        runningTarget.updatedAt = nowIso;

        if (file.sizeBytes > 0) {
          newLogs.push({
            id: generateDemoId('tx'),
            accountId: targetId,
            transferType: 'upload',
            byteCount: file.sizeBytes,
            timestamp: nowMs,
          });
        }
        allResults.push({
          fileId: file.id,
          virtualPath: file.virtualPath,
          sourceAccountId,
          targetAccountId: targetId,
          newDriveFileId,
          bytesMoved: file.sizeBytes,
        });
      }

      mutatedAccounts.set(targetId, runningTarget);
    }

    await runStoreMutation(['files', 'accounts', 'transferLogs'], (tx) => {
      const filesStore = tx.objectStore('files');
      const accountsStore = tx.objectStore('accounts');
      const logsStore = tx.objectStore('transferLogs');
      for (const f of mutatedFiles) filesStore.put(f);
      for (const a of mutatedAccounts.values()) accountsStore.put(a);
      for (const l of newLogs) logsStore.put(l);
    });

    return { results: allResults };
  });
}
