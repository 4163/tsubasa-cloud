import type { EmptyShareAccount } from '../../../shared/domainTypes.js';
import { MAX_SINGLE_FILE_LABEL } from '../../../shared/storageLimits.js';
import {
  SHARE_POOL_FOLDER_NAME,
  SHARE_POOL_RESERVE_ID,
  SHARE_POOL_SLUG,
  SHARE_POOL_SORT_ORDER,
} from '../../../shared/poolSlug.js';
import type {
  ShareExecuteResult,
  ShareInspectResponse,
  StoredShareLink,
} from '../../types.js';
import { getParentDir, normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoDatabaseState,
  DemoFileRecord,
  DemoFolderRecord,
  DemoPoolRecord,
  DemoShareLinkRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  formatDemoFolderId,
  generateDemoId,
  getDemoBaseName,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  buildDemoFolderAffinityMap,
  DemoInsufficientStorageError,
  getEligibleDemoCandidates,
  simulateDemoBatchPlacement,
  type DemoCandidateAccount,
  type DemoPlacementItem,
} from '../placement.js';
import { buildEmptyAccountsAcrossAllPools, MAX_SINGLE_FILE_BYTES } from '../quota.js';
import {
  DemoHttpError,
  assertNotSharePool,
  allocateUniquePath,
  ensureFolderChainRecords,
  isDescendantPath,
} from './shared.js';

interface ResolvedShareTargets {
  sourcePoolId: number;
  sharePoolId: number | null;
  batchFolderName: string;
  topLevelItems: Array<{
    kind: 'file' | 'folder';
    id: string;
    name: string;
    sourceVirtualPath: string;
    targetVirtualPath: string;
  }>;
  files: Array<{
    id: string;
    name: string;
    sourceVirtualPath: string;
    targetVirtualPath: string;
    sizeBytes: number;
    mimeType: string;
    hash: string | null;
    accountId: string;
    driveFileId: string;
    contentText?: string;
  }>;
  folders: Array<{
    id: string;
    name: string;
    sourceVirtualPath: string;
    targetVirtualPath: string;
  }>;
  totalBytes: number;
  fileCount: number;
  folderCount: number;
  overCeilingFiles: Array<{ id: string; name: string; virtualPath: string; sizeBytes: number }>;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function generateShareBatchName(state: DemoDatabaseState, sharePoolId: number | null): string {
  const occupied = new Set<string>();
  if (sharePoolId !== null) {
    for (const f of state.files) {
      if (f.poolId === sharePoolId && f.folderId === null) {
        const seg = normalizeVirtualPath(f.virtualPath).split('/').filter(Boolean)[0];
        if (seg) occupied.add(seg);
      }
    }
    for (const f of state.folders) {
      if (f.poolId === sharePoolId && f.parentFolderId === null) {
        const seg = normalizeVirtualPath(f.virtualPath).split('/').filter(Boolean)[0];
        if (seg) occupied.add(seg);
      }
    }
    for (const link of state.shareLinks) {
      if (link.poolId === sharePoolId) occupied.add(link.batchFolderName);
    }
  }

  const now = new Date();
  let candidate =
    `${String(now.getFullYear()).padStart(4, '0')}` +
    `${pad2(now.getMonth() + 1)}` +
    `${pad2(now.getDate())}` +
    `${pad2(now.getHours())}` +
    `${pad2(now.getMinutes())}` +
    `${pad2(now.getSeconds())}` +
    `${String(now.getMilliseconds()).padStart(3, '0')}`;

  let guard = 0;
  while (occupied.has(candidate) && guard < 10_000) {
    candidate = String(Number(candidate) + 1);
    guard += 1;
  }
  return candidate;
}

function computeLowestCommonParentDir(paths: string[]): string {
  if (paths.length === 0) return '/';
  const lists = paths.map((p) => {
    const parent = getParentDir(normalizeVirtualPath(p));
    return parent === '/' ? [] : parent.split('/').filter(Boolean);
  });

  const first = lists[0];
  let commonLen = first.length;
  for (let i = 1; i < lists.length; i++) {
    const cur = lists[i];
    commonLen = Math.min(commonLen, cur.length);
    for (let j = 0; j < commonLen; j++) {
      if (first[j] !== cur[j]) {
        commonLen = j;
        break;
      }
    }
  }
  return commonLen === 0 ? '/' : `/${first.slice(0, commonLen).join('/')}`;
}

function stripLcpPrefix(virtualPath: string, lcpDir: string): string {
  const norm = normalizeVirtualPath(virtualPath);
  if (lcpDir === '/') return norm;
  return norm.startsWith(`${lcpDir}/`) ? norm.slice(lcpDir.length) : norm;
}

function resolveDemoShareTargets(
  state: DemoDatabaseState,
  sourcePoolId: number,
  items: Array<{ kind: 'file' | 'folder'; id: string }>,
  batchFolderName?: string
): ResolvedShareTargets {
  const sharePool = state.pools.find((p) => p.isSharePool);
  const sharePoolId = sharePool?.id ?? null;
  const effectiveBatchName = batchFolderName ?? generateShareBatchName(state, sharePoolId);

  const selectedFiles = new Map<string, DemoFileRecord>();
  const selectedFolders = new Map<string, DemoFolderRecord>();

  for (const item of items) {
    if (item.kind === 'file') {
      const f = state.files.find(
        (x) =>
          x.poolId === sourcePoolId && !x.isTrashed && (x.id === item.id || x.virtualPath === item.id)
      );
      if (f) selectedFiles.set(f.id, f);
    } else {
      const folder = state.folders.find(
        (x) => x.poolId === sourcePoolId && (x.id === item.id || x.virtualPath === item.id)
      );
      if (folder) selectedFolders.set(normalizeVirtualPath(folder.virtualPath), folder);
    }
  }

  const allSelectedFolderPaths = Array.from(selectedFolders.keys());
  const topLevelFolders = Array.from(selectedFolders.values()).filter((folder) => {
    const p = normalizeVirtualPath(folder.virtualPath);
    return !allSelectedFolderPaths.some((other) => other !== p && isDescendantPath(p, other));
  });
  const topLevelFiles = Array.from(selectedFiles.values()).filter((file) => {
    const p = normalizeVirtualPath(file.virtualPath);
    return !allSelectedFolderPaths.some((folderPath) => isDescendantPath(p, folderPath));
  });

  if (topLevelFolders.length === 0 && topLevelFiles.length === 0) {
    return {
      sourcePoolId,
      sharePoolId,
      batchFolderName: effectiveBatchName,
      topLevelItems: [],
      files: [],
      folders: [],
      totalBytes: 0,
      fileCount: 0,
      folderCount: 0,
      overCeilingFiles: [],
    };
  }

  const lcpDir = computeLowestCommonParentDir([
    ...topLevelFolders.map((f) => f.virtualPath),
    ...topLevelFiles.map((f) => f.virtualPath),
  ]);
  const occupiedTopSegments = new Set<string>();

  const buildRemapper = (sourcePath: string, isSingleFile: boolean) => {
    const stripped = stripLcpPrefix(sourcePath, lcpDir);
    const segments = stripped.split('/').filter(Boolean);
    const originalTopSeg = segments[0] ?? getDemoBaseName(stripped);
    const resolvedTopSeg = allocateUniquePath({
      targetDir: '/',
      baseName: originalTopSeg,
      kind: isSingleFile && segments.length === 1 ? 'file' : 'folder',
      style: 'numbered',
      startCounter: 2,
      isTaken: (p) => occupiedTopSegments.has(p.slice(1)),
    }).slice(1);
    occupiedTopSegments.add(resolvedTopSeg);

    return (candidateSourcePath: string): string => {
      const rel = stripLcpPrefix(candidateSourcePath, lcpDir);
      const rest = rel.slice(1 + originalTopSeg.length);
      return normalizeVirtualPath(`/${effectiveBatchName}/${resolvedTopSeg}${rest}`);
    };
  };

  const resolvedTopLevelItems: ResolvedShareTargets['topLevelItems'] = [];
  const resolvedFilesById = new Map<string, ResolvedShareTargets['files'][number]>();
  const resolvedFoldersByPath = new Map<string, ResolvedShareTargets['folders'][number]>();

  for (const file of topLevelFiles) {
    const sourcePath = normalizeVirtualPath(file.virtualPath);
    const remap = buildRemapper(sourcePath, true);
    const targetVirtualPath = remap(sourcePath);

    resolvedTopLevelItems.push({
      kind: 'file',
      id: file.id,
      name: getDemoBaseName(targetVirtualPath),
      sourceVirtualPath: sourcePath,
      targetVirtualPath,
    });
    resolvedFilesById.set(file.id, {
      id: file.id,
      name: getDemoBaseName(targetVirtualPath),
      sourceVirtualPath: sourcePath,
      targetVirtualPath,
      sizeBytes: file.sizeBytes,
      mimeType: file.mimeType,
      hash: file.hash,
      accountId: file.accountId,
      driveFileId: file.driveFileId,
      contentText: file.contentText,
    });
  }

  for (const folder of topLevelFolders) {
    const sourceFolderPath = normalizeVirtualPath(folder.virtualPath);
    const remap = buildRemapper(sourceFolderPath, false);
    const targetFolderPath = remap(sourceFolderPath);

    resolvedTopLevelItems.push({
      kind: 'folder',
      id: folder.id,
      name: getDemoBaseName(targetFolderPath),
      sourceVirtualPath: sourceFolderPath,
      targetVirtualPath: targetFolderPath,
    });

    for (const subFolder of state.folders) {
      if (subFolder.poolId !== sourcePoolId) continue;
      const subPath = normalizeVirtualPath(subFolder.virtualPath);
      if (subPath !== sourceFolderPath && !isDescendantPath(subPath, sourceFolderPath)) continue;
      if (!resolvedFoldersByPath.has(subPath)) {
        const mapped = remap(subPath);
        resolvedFoldersByPath.set(subPath, {
          id: subFolder.id,
          name: getDemoBaseName(mapped),
          sourceVirtualPath: subPath,
          targetVirtualPath: mapped,
        });
      }
    }

    for (const subFile of state.files) {
      if (subFile.poolId !== sourcePoolId || subFile.isTrashed) continue;
      const subPath = normalizeVirtualPath(subFile.virtualPath);
      if (subPath !== sourceFolderPath && !isDescendantPath(subPath, sourceFolderPath)) continue;
      if (!resolvedFilesById.has(subFile.id)) {
        const mapped = remap(subPath);
        resolvedFilesById.set(subFile.id, {
          id: subFile.id,
          name: getDemoBaseName(mapped),
          sourceVirtualPath: subPath,
          targetVirtualPath: mapped,
          sizeBytes: subFile.sizeBytes,
          mimeType: subFile.mimeType,
          hash: subFile.hash,
          accountId: subFile.accountId,
          driveFileId: subFile.driveFileId,
          contentText: subFile.contentText,
        });
      }
    }
  }

  const resolvedFiles = Array.from(resolvedFilesById.values());
  const resolvedFolders = Array.from(resolvedFoldersByPath.values()).sort(
    (a, b) => a.targetVirtualPath.length - b.targetVirtualPath.length
  );

  let totalBytes = 0;
  const overCeilingFiles: ResolvedShareTargets['overCeilingFiles'] = [];
  for (const f of resolvedFiles) {
    totalBytes += f.sizeBytes;
    if (f.sizeBytes > MAX_SINGLE_FILE_BYTES) {
      overCeilingFiles.push({
        id: f.id,
        name: f.name,
        virtualPath: f.sourceVirtualPath,
        sizeBytes: f.sizeBytes,
      });
    }
  }

  return {
    sourcePoolId,
    sharePoolId,
    batchFolderName: effectiveBatchName,
    topLevelItems: resolvedTopLevelItems,
    files: resolvedFiles,
    folders: resolvedFolders,
    totalBytes,
    fileCount: resolvedFiles.length,
    folderCount: resolvedFolders.length,
    overCeilingFiles,
  };
}

function validateShareAgainstTargets(
  state: DemoDatabaseState,
  targets: ResolvedShareTargets,
  selectedAccountIds: string[],
  nowMs = Date.now()
) {
  const uniqueSelectedIds = Array.from(new Set(selectedAccountIds.filter(Boolean)));
  const emptyAccounts = buildEmptyAccountsAcrossAllPools(
    state.pools,
    state.accounts,
    state.files,
    state.transferLogs,
    nowMs
  );
  const emptyById = new Map<string, EmptyShareAccount>(emptyAccounts.map((a) => [a.id, a]));

  const existingCandidates =
    targets.sharePoolId !== null
      ? getEligibleDemoCandidates(targets.sharePoolId, state.accounts, state.transferLogs, nowMs)
      : [];

  const combinedMap = new Map<string, DemoCandidateAccount>(existingCandidates.map((c) => [c.id, c]));

  for (const accId of uniqueSelectedIds) {
    const emptyAcc = emptyById.get(accId);
    const existingHeadroom = existingCandidates.reduce((s, c) => s + c.headroomBytes, 0);
    if (!emptyAcc) {
      return {
        validation: {
          valid: false,
          reason: `Account "${accId}" is not empty or was not found`,
          totalAvailableHeadroomBytes: existingHeadroom,
          requiredBytes: targets.totalBytes,
        },
        combinedCandidates: [] as DemoCandidateAccount[],
        uniqueSelectedIds,
      };
    }
    if (emptyAcc.isDisabled) {
      return {
        validation: {
          valid: false,
          reason: `Drive "${emptyAcc.email}" is disabled and cannot join the Share Pool`,
          totalAvailableHeadroomBytes: existingHeadroom,
          requiredBytes: targets.totalBytes,
        },
        combinedCandidates: [] as DemoCandidateAccount[],
        uniqueSelectedIds,
      };
    }
    if (!emptyAcc.authorized) {
      return {
        validation: {
          valid: false,
          reason: `Drive "${emptyAcc.email}" is not authorized`,
          totalAvailableHeadroomBytes: existingHeadroom,
          requiredBytes: targets.totalBytes,
        },
        combinedCandidates: [] as DemoCandidateAccount[],
        uniqueSelectedIds,
      };
    }
    if (emptyAcc.syncState === 'error') {
      return {
        validation: {
          valid: false,
          reason: `Drive "${emptyAcc.email}" is in an error sync state`,
          totalAvailableHeadroomBytes: existingHeadroom,
          requiredBytes: targets.totalBytes,
        },
        combinedCandidates: [] as DemoCandidateAccount[],
        uniqueSelectedIds,
      };
    }

    if (!combinedMap.has(emptyAcc.id)) {
      combinedMap.set(emptyAcc.id, {
        id: emptyAcc.id,
        email: emptyAcc.email,
        headroomBytes: emptyAcc.headroomBytes,
        transferStats: emptyAcc.transferStats,
        isOverCeiling: false,
      });
    }
  }

  const combinedCandidates = Array.from(combinedMap.values());
  const totalAvailableHeadroomBytes = combinedCandidates.reduce((s, c) => s + c.headroomBytes, 0);

  if (targets.files.length === 0 && targets.folders.length === 0) {
    return {
      validation: {
        valid: false,
        reason: 'No valid files or folders found to share',
        totalAvailableHeadroomBytes,
        requiredBytes: targets.totalBytes,
      },
      combinedCandidates,
      uniqueSelectedIds,
    };
  }

  if (targets.overCeilingFiles.length > 0) {
    return {
      validation: {
        valid: false,
        reason: `${targets.overCeilingFiles[0].name} exceeds the ${MAX_SINGLE_FILE_LABEL} single-account ceiling`,
        totalAvailableHeadroomBytes,
        requiredBytes: targets.totalBytes,
      },
      combinedCandidates,
      uniqueSelectedIds,
    };
  }

  if (targets.files.length === 0 && targets.folders.length > 0) {
    if (combinedCandidates.length === 0) {
      return {
        validation: {
          valid: false,
          reason: 'Select at least one empty drive to host the shared folder',
          totalAvailableHeadroomBytes,
          requiredBytes: 0,
        },
        combinedCandidates,
        uniqueSelectedIds,
      };
    }
    const best = [...combinedCandidates].sort((a, b) => b.headroomBytes - a.headroomBytes)[0];
    return {
      validation: {
        valid: true,
        totalAvailableHeadroomBytes,
        requiredBytes: 0,
        accountAllocations: { [best.id]: { filesCount: 0, bytesAllocated: 0 } },
      },
      combinedCandidates,
      uniqueSelectedIds,
    };
  }

  try {
    const affinityMap =
      targets.sharePoolId !== null && combinedCandidates.length > 1
        ? buildDemoFolderAffinityMap(targets.sharePoolId, state.files)
        : undefined;
    const plan = simulateDemoBatchPlacement(
      targets.files.map((f): DemoPlacementItem => ({
        virtualPath: f.targetVirtualPath,
        sizeBytes: f.sizeBytes,
      })),
      combinedCandidates,
      affinityMap
    );
    return {
      validation: {
        valid: true,
        totalAvailableHeadroomBytes,
        requiredBytes: targets.totalBytes,
        accountAllocations: plan.accountAllocations,
      },
      plan,
      combinedCandidates,
      uniqueSelectedIds,
    };
  } catch (err) {
    return {
      validation: {
        valid: false,
        reason: err instanceof Error ? err.message : String(err),
        totalAvailableHeadroomBytes,
        requiredBytes: targets.totalBytes,
      },
      combinedCandidates,
      uniqueSelectedIds,
    };
  }
}

export async function handleShareInspect(
  sourcePoolId: number,
  items: Array<{ kind: 'file' | 'folder'; id: string }>
): Promise<ShareInspectResponse> {
  const state = await loadDemoState();
  assertNotSharePool(state, sourcePoolId, 'Items inside Share Pool cannot be shared again');

  const nowMs = Date.now();
  const targets = resolveDemoShareTargets(state, sourcePoolId, items);
  const emptyAccounts = buildEmptyAccountsAcrossAllPools(
    state.pools,
    state.accounts,
    state.files,
    state.transferLogs,
    nowMs
  );

  let sharePoolFitsWithoutExpansion = false;
  let existingSharePoolAccountCount = 0;
  let existingSharePoolHeadroomBytes = 0;
  let fitReason: string | null = null;

  if (targets.sharePoolId !== null) {
    const existingCandidates = getEligibleDemoCandidates(
      targets.sharePoolId,
      state.accounts,
      state.transferLogs,
      nowMs
    );
    existingSharePoolAccountCount = existingCandidates.length;
    existingSharePoolHeadroomBytes = existingCandidates.reduce((s, c) => s + c.headroomBytes, 0);

    if (targets.overCeilingFiles.length > 0) {
      fitReason = `${targets.overCeilingFiles.length} file(s) exceed the ${MAX_SINGLE_FILE_LABEL} single-account ceiling`;
    } else if (targets.files.length === 0 && targets.folders.length > 0) {
      sharePoolFitsWithoutExpansion = existingCandidates.length >= 1;
      if (!sharePoolFitsWithoutExpansion) {
        fitReason = 'Share Pool has no active accounts to host the empty folder';
      }
    } else if (targets.files.length > 0) {
      try {
        const affinityMap =
          existingCandidates.length > 1
            ? buildDemoFolderAffinityMap(targets.sharePoolId, state.files)
            : undefined;
        simulateDemoBatchPlacement(
          targets.files.map((f) => ({ virtualPath: f.targetVirtualPath, sizeBytes: f.sizeBytes })),
          existingCandidates,
          affinityMap
        );
        sharePoolFitsWithoutExpansion = true;
      } catch (err) {
        sharePoolFitsWithoutExpansion = false;
        fitReason = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    sourcePoolId,
    sharePoolExists: targets.sharePoolId !== null,
    sharePoolId: targets.sharePoolId,
    sharePoolFitsWithoutExpansion,
    existingSharePoolAccountCount,
    existingSharePoolHeadroomBytes,
    shortfallBytes: Math.max(0, targets.totalBytes - existingSharePoolHeadroomBytes),
    fitReason,
    totalBytes: targets.totalBytes,
    fileCount: targets.fileCount,
    folderCount: targets.folderCount,
    topLevelItems: targets.topLevelItems,
    overCeilingFiles: targets.overCeilingFiles,
    emptyAccounts,
  };
}

export async function handleShareValidate(
  sourcePoolId: number,
  items: Array<{ kind: 'file' | 'folder'; id: string }>,
  selectedAccountIds: string[]
) {
  const state = await loadDemoState();
  assertNotSharePool(state, sourcePoolId, 'Items inside Share Pool cannot be shared again');
  const targets = resolveDemoShareTargets(state, sourcePoolId, items);
  const { validation } = validateShareAgainstTargets(state, targets, selectedAccountIds, Date.now());
  return validation;
}

export async function handleShareExecute(input: {
  sourcePoolId: number;
  items: Array<{ kind: 'file' | 'folder'; id: string }>;
  selectedAccountIds: string[];
}): Promise<ShareExecuteResult> {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    assertNotSharePool(state, input.sourcePoolId, 'Items inside Share Pool cannot be shared again');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let sharePool = state.pools.find((p) => p.isSharePool);
    let createdSharePool: DemoPoolRecord | null = null;
    if (!sharePool) {
      createdSharePool = {
        id: SHARE_POOL_RESERVE_ID,
        name: 'Share Pool',
        slug: SHARE_POOL_SLUG,
        sortOrder: SHARE_POOL_SORT_ORDER,
        driveFolderName: SHARE_POOL_FOLDER_NAME,
        isSharePool: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      sharePool = createdSharePool;
    }

    const sharePoolId = sharePool.id;
    const batchFolderName = generateShareBatchName(state, sharePoolId);
    const targets = resolveDemoShareTargets(state, input.sourcePoolId, input.items, batchFolderName);
    const { validation, plan, combinedCandidates, uniqueSelectedIds } =
      validateShareAgainstTargets(state, targets, input.selectedAccountIds, nowMs);

    if (!validation.valid) {
      throw new DemoHttpError(
        400,
        validation.reason || 'Selected drives cannot fit the share payload',
        'VALIDATION_ERROR'
      );
    }

    const accountMap = new Map<string, DemoAccountRecord>(state.accounts.map((a) => [a.id, { ...a }]));
    const updatedAccountIds = new Set<string>();

    for (const accId of uniqueSelectedIds) {
      const acc = accountMap.get(accId);
      if (acc && acc.poolId !== sharePoolId) {
        acc.poolId = sharePoolId;
        acc.updatedAt = nowIso;
        updatedAccountIds.add(accId);
      }
    }

    const participatingIds = new Set<string>();
    const accountAllocations: Record<string, { filesCount: number; bytesAllocated: number }> = {};
    const newFiles: DemoFileRecord[] = [];
    const newLogs: DemoTransferLogRecord[] = [];

    const existingShareFolders = new Map(
      state.folders.filter((f) => f.poolId === sharePoolId).map((f) => [f.virtualPath, f])
    );
    const createdFolders: DemoFolderRecord[] = [
      ...ensureFolderChainRecords(sharePoolId, `/${batchFolderName}`, existingShareFolders, nowIso),
    ];

    if (targets.files.length === 0 && targets.folders.length > 0) {
      if (combinedCandidates.length === 0) {
        throw new DemoInsufficientStorageError('No active accounts available in Share Pool');
      }
      const best = [...combinedCandidates].sort((a, b) => b.headroomBytes - a.headroomBytes)[0];
      participatingIds.add(best.id);
      accountAllocations[best.id] = { filesCount: 0, bytesAllocated: 0 };
    } else if (plan) {
      Object.assign(accountAllocations, plan.accountAllocations);
      const fileByTargetPath = new Map(targets.files.map((f) => [f.targetVirtualPath, f]));

      for (const dec of plan.decisions) {
        const src = fileByTargetPath.get(dec.virtualPath);
        if (!src) continue;

        participatingIds.add(dec.accountId);
        const parentDir = getParentDir(dec.virtualPath);
        if (parentDir !== '/') {
          createdFolders.push(
            ...ensureFolderChainRecords(sharePoolId, parentDir, existingShareFolders, nowIso)
          );
        }

        newFiles.push({
          id: generateDemoId('file'),
          poolId: sharePoolId,
          virtualPath: dec.virtualPath,
          name: getDemoBaseName(dec.virtualPath),
          sizeBytes: dec.sizeBytes,
          mimeType: src.mimeType,
          hash: src.hash,
          accountId: dec.accountId,
          driveFileId: generateDemoId('demo-drv'),
          folderId: parentDir === '/' ? null : formatDemoFolderId(sharePoolId, parentDir),
          isTrashed: false,
          trashedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          contentText: src.contentText,
        });

        const targetAcc = accountMap.get(dec.accountId);
        if (targetAcc) {
          targetAcc.quotaUsedBytes += dec.sizeBytes;
          targetAcc.updatedAt = nowIso;
          updatedAccountIds.add(dec.accountId);
        }

        if (dec.sizeBytes > 0) {
          newLogs.push({
            id: generateDemoId('tx'),
            accountId: dec.accountId,
            transferType: 'upload',
            byteCount: dec.sizeBytes,
            timestamp: nowMs,
          });
        }
      }
    }

    for (const folder of targets.folders) {
      createdFolders.push(
        ...ensureFolderChainRecords(sharePoolId, folder.targetVirtualPath, existingShareFolders, nowIso)
      );
    }

    const links: ShareExecuteResult['links'] = [];
    const newShareLinkRecords: DemoShareLinkRecord[] = [];
    let linkSeq = 1;

    for (const accountId of participatingIds) {
      const acc = accountMap.get(accountId);
      const alloc = accountAllocations[accountId] ?? { filesCount: 0, bytesAllocated: 0 };
      const driveFolderId = `demo-share-${batchFolderName}-${linkSeq++}`;
      const webViewLink = `https://drive.google.com/drive/folders/${driveFolderId}`;

      links.push({
        accountId,
        accountEmail: acc?.email ?? accountId,
        accountDisplayName: acc?.displayName ?? accountId,
        rootFolderId: driveFolderId,
        webViewLink,
        filesCount: alloc.filesCount,
        bytesAllocated: alloc.bytesAllocated,
      });

      newShareLinkRecords.push({
        id: generateDemoId('slink'),
        poolId: sharePoolId,
        batchFolderName,
        accountId,
        driveFolderId,
        webViewLink,
        filesCount: alloc.filesCount,
        bytesAllocated: alloc.bytesAllocated,
      });
    }

    await runStoreMutation(['pools', 'accounts', 'folders', 'files', 'transferLogs', 'shareLinks'], (tx) => {
      if (createdSharePool) {
        tx.objectStore('pools').put(createdSharePool);
      }
      const accountsStore = tx.objectStore('accounts');
      for (const accId of updatedAccountIds) {
        const acc = accountMap.get(accId);
        if (acc) accountsStore.put(acc);
      }
      const foldersStore = tx.objectStore('folders');
      for (const folder of createdFolders) foldersStore.put(folder);
      const filesStore = tx.objectStore('files');
      for (const file of newFiles) filesStore.put(file);
      const logsStore = tx.objectStore('transferLogs');
      for (const log of newLogs) logsStore.put(log);
      const linksStore = tx.objectStore('shareLinks');
      for (const link of newShareLinkRecords) linksStore.put(link);
    });

    return {
      sharePoolId,
      batchFolderName,
      totalBytes: targets.totalBytes,
      fileCount: targets.fileCount,
      folderCount: targets.folderCount,
      links,
    };
  });
}

export async function handleListShareLinks(poolId?: number): Promise<{ links: StoredShareLink[] }> {
  const state = await loadDemoState();
  const resolvedPoolId = poolId ?? state.pools.find((p) => p.isSharePool)?.id;
  if (resolvedPoolId === undefined) {
    return { links: [] };
  }

  const accountMap = new Map(state.accounts.map((a) => [a.id, a]));
  const poolFolderPaths = new Set(
    state.folders.filter((f) => f.poolId === resolvedPoolId).map((f) => f.virtualPath)
  );
  const activeFiles = state.files.filter((f) => f.poolId === resolvedPoolId && !f.isTrashed);

  const results: StoredShareLink[] = [];
  for (const link of state.shareLinks) {
    if (link.poolId !== resolvedPoolId) continue;
    const acc = accountMap.get(link.accountId);
    if (!acc) continue;
    const batchPath = `/${link.batchFolderName}`;
    if (!poolFolderPaths.has(batchPath)) continue;

    if (link.filesCount === 0) {
      results.push({
        batchFolderName: link.batchFolderName,
        accountId: link.accountId,
        accountEmail: acc.email,
        accountDisplayName: acc.displayName,
        driveFolderId: link.driveFolderId,
        webViewLink: link.webViewLink,
        filesCount: 0,
        bytesAllocated: 0,
      });
      continue;
    }

    const matching = activeFiles.filter(
      (f) =>
        f.accountId === link.accountId &&
        (f.virtualPath === batchPath || f.virtualPath.startsWith(`${batchPath}/`))
    );
    if (matching.length === 0) continue;

    results.push({
      batchFolderName: link.batchFolderName,
      accountId: link.accountId,
      accountEmail: acc.email,
      accountDisplayName: acc.displayName,
      driveFolderId: link.driveFolderId,
      webViewLink: link.webViewLink,
      filesCount: matching.length,
      bytesAllocated: matching.reduce((s, f) => s + f.sizeBytes, 0),
    });
  }

  results.sort((a, b) => {
    if (a.batchFolderName !== b.batchFolderName) {
      return b.batchFolderName.localeCompare(a.batchFolderName);
    }
    return a.accountEmail.localeCompare(b.accountEmail);
  });

  return { links: results };
}

export async function handleClearSharePool(sharePoolId: number) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const pool = state.pools.find((p) => p.id === sharePoolId);
    if (!pool) {
      throw new DemoHttpError(404, `Pool ${sharePoolId} not found`, 'NOT_FOUND');
    }
    if (!pool.isSharePool) {
      throw new DemoHttpError(400, `Pool ${sharePoolId} is not the Share Pool`, 'VALIDATION_ERROR');
    }

    const poolFiles = state.files.filter((f) => f.poolId === sharePoolId);
    const poolFolders = state.folders.filter((f) => f.poolId === sharePoolId);
    const poolLinks = state.shareLinks.filter((l) => l.poolId === sharePoolId);

    const bytesByAccount = new Map<string, number>();
    let bytesReclaimed = 0;
    for (const f of poolFiles) {
      bytesReclaimed += f.sizeBytes;
      bytesByAccount.set(f.accountId, (bytesByAccount.get(f.accountId) ?? 0) + f.sizeBytes);
    }

    const nowIso = new Date().toISOString();
    const updatedAccounts: DemoAccountRecord[] = [];
    for (const [accId, bytes] of bytesByAccount) {
      const acc = state.accounts.find((a) => a.id === accId);
      if (acc) {
        updatedAccounts.push({
          ...acc,
          quotaUsedBytes: Math.max(0, acc.quotaUsedBytes - bytes),
          updatedAt: nowIso,
        });
      }
    }

    await runStoreMutation(['files', 'folders', 'shareLinks', 'accounts'], (tx) => {
      const filesStore = tx.objectStore('files');
      const foldersStore = tx.objectStore('folders');
      const linksStore = tx.objectStore('shareLinks');
      const accountsStore = tx.objectStore('accounts');

      for (const f of poolFiles) filesStore.delete(f.id);
      for (const f of poolFolders) foldersStore.delete(f.id);
      for (const l of poolLinks) linksStore.delete(l.id);
      for (const acc of updatedAccounts) accountsStore.put(acc);
    });

    return {
      sharePoolId,
      filesRemoved: poolFiles.length,
      foldersRemoved: poolFolders.length,
      bytesReclaimed,
      warnings: [] as string[],
    };
  });
}
