import type {
  AccountEvacuationPlan,
  AccountEvacuationPlanTargetSummary,
} from '../../../shared/domainTypes.js';
import {
  SHARE_POOL_FOLDER_NAME,
  SHARE_POOL_RESERVE_ID,
  SHARE_POOL_SLUG,
  SHARE_POOL_SORT_ORDER,
} from '../../../shared/poolSlug.js';
import { getParentDir, normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoDatabaseState,
  DemoFileRecord,
  DemoFolderRecord,
  DemoPoolRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  formatDemoFolderId,
  generateDemoId,
  getRecordByKey,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  buildDemoFolderAffinityMap,
  DemoFileExceedsCeilingError,
  DemoInsufficientStorageError,
  getEligibleDemoCandidates,
  simulateDemoBatchPlacement,
} from '../placement.js';
import { DEFAULT_ACCOUNT_QUOTA_BYTES } from '../quota.js';
import { DEMO_ROSTER } from '../roster.js';
import {
  DemoHttpError,
  assertNotSharePool,
  ensureFolderChainRecords,
  type DemoAuthorizeResult,
} from './shared.js';

export interface DemoEvacuatePlanOptions {
  removeAfter?: boolean;
  removeAfterEvacuate?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: readonly string[];
}

export interface DemoEvacuateExecuteOptions extends DemoEvacuatePlanOptions {
  wait?: boolean;
}

export interface DemoEvacuateTargetSummary {
  accountId: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  pendingItems: number;
  totalBytes: number;
  transferredBytes: number;
}

export interface DemoEvacuateResult {
  jobId: string | null;
  status: 'completed';
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  filesMoved: number;
  failedItems: number;
  totalBytes: number;
  bytesMoved: number;
  removed: boolean;
  queued: false;
  lastError: string | null;
  targetAccountSummary: DemoEvacuateTargetSummary[];
  failedItemDetails: never[];
  failedItemsTotal: number;
}

function normalizeDemoExcludeAccountIds(excludeAccountIds?: readonly string[]): string[] {
  if (!excludeAccountIds || excludeAccountIds.length === 0) {
    return [];
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const rawId of excludeAccountIds) {
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
  }
  return deduped;
}

function resolveDemoEvacuationCandidates(
  state: DemoDatabaseState,
  sourceAccountId: string,
  poolId: number,
  targetAccountId: string | undefined,
  excludeAccountIds: readonly string[],
  nowMs: number
) {
  const excludedSet = new Set<string>(excludeAccountIds);

  if (targetAccountId) {
    if (targetAccountId === sourceAccountId) {
      throw new DemoHttpError(400, 'Target account must be different from source account', 'VALIDATION_ERROR');
    }
    if (excludedSet.has(targetAccountId)) {
      throw new DemoHttpError(
        400,
        `Target account '${targetAccountId}' cannot be included in excludeAccountIds`,
        'VALIDATION_ERROR'
      );
    }

    const targetRow = state.accounts.find((a) => a.id === targetAccountId);
    if (!targetRow) {
      throw new DemoHttpError(400, `Target account '${targetAccountId}' not found`, 'VALIDATION_ERROR');
    }
    if (targetRow.poolId !== poolId) {
      throw new DemoHttpError(
        400,
        `Target account '${targetAccountId}' belongs to pool ${targetRow.poolId}, not pool ${poolId}`,
        'VALIDATION_ERROR'
      );
    }
    if (targetRow.isDisabled) {
      throw new DemoHttpError(400, `Target account '${targetAccountId}' is disabled`, 'VALIDATION_ERROR');
    }
    if (!targetRow.authorized) {
      throw new DemoHttpError(400, `Target account '${targetAccountId}' is not authorized`, 'VALIDATION_ERROR');
    }

    const eligible = getEligibleDemoCandidates(poolId, state.accounts, state.transferLogs, nowMs).filter(
      (c) => c.id === targetAccountId
    );
    if (eligible.length === 0) {
      throw new DemoInsufficientStorageError(
        `Target account '${targetAccountId}' has no available storage headroom or daily transfer budget`
      );
    }
    return eligible;
  }

  excludedSet.add(sourceAccountId);
  const otherEligible = getEligibleDemoCandidates(poolId, state.accounts, state.transferLogs, nowMs).filter(
    (c) => !excludedSet.has(c.id)
  );
  if (otherEligible.length === 0) {
    throw new DemoInsufficientStorageError(
      'No other active account available in this pool to evacuate files to'
    );
  }
  return otherEligible;
}

export async function handleGetAccounts(poolId?: number) {
  const state = await loadDemoState();
  const accountsWithFiles = new Set(state.files.map((f) => f.accountId));

  const list = state.accounts.map((acc) => ({
    accountId: acc.id,
    clientId: acc.clientId,
    authorized: acc.authorized,
    sourceFile: acc.sourceFile,
    isDisabled: acc.isDisabled,
    mtimeMs: acc.mtimeMs,
    poolId: acc.poolId,
    canSwitchPool: !accountsWithFiles.has(acc.id),
    _email: acc.email,
  }));

  list.sort((a, b) => {
    if (!a.authorized && b.authorized) return -1;
    if (a.authorized && !b.authorized) return 1;

    if (!a.authorized && !b.authorized) {
      if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.accountId.localeCompare(b.accountId);
    }

    const emailA = (a._email || a.accountId).toLowerCase();
    const emailB = (b._email || b.accountId).toLowerCase();
    return emailA.localeCompare(emailB, undefined, { numeric: true, sensitivity: 'base' });
  });

  const filtered = poolId !== undefined ? list.filter((item) => item.poolId === poolId) : list;
  return {
    accounts: filtered.map(({ _email: _, ...rest }) => rest),
  };
}

export async function handleImportOAuth(input: {
  filename: string;
  content: string;
  poolId?: number;
}) {
  return withDemoWriteLock(async () => {
    const filename = input.filename.trim();
    if (!filename.toLowerCase().endsWith('.json')) {
      throw new DemoHttpError(400, 'Please select a .json OAuth credential file.', 'VALIDATION_ERROR');
    }

    const state = await loadDemoState();
    const poolId = input.poolId ?? 1;
    assertNotSharePool(state, poolId, 'Adding drives directly to Share Pool is disabled');

    const stem = filename.replace(/\.json$/i, '').trim() || 'oauth-drive';
    const shortRand = Math.random().toString(36).slice(2, 7);
    const accountId = `oauth-${Date.now().toString(36)}-${shortRand}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const record: DemoAccountRecord = {
      id: accountId,
      email: stem,
      displayName: stem,
      avatarUrl: null,
      poolId,
      quotaLimitBytes: 0,
      quotaUsedBytes: 0,
      syncState: 'idle',
      isDisabled: false,
      authorized: false,
      sourceFile: filename,
      clientId: `demo-client-${shortRand}.apps.googleusercontent.com`,
      mtimeMs: nowMs,
      rootFolderId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await runStoreMutation(['accounts'], (tx) => {
      tx.objectStore('accounts').put(record);
    });

    return {
      success: true,
      accountId,
      authorized: false,
      poolId,
      filesIndexed: 0,
      conflictsCount: 0,
    };
  });
}

export function handleGetAuthUrl(accountId: string): { url: string } {
  const encodedState = encodeURIComponent(accountId);
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?client_id=tsubasa-demo.apps.googleusercontent.com&redirect_uri=http%3A%2F%2Flocalhost%2Fapi%2Fauth%2Fcallback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive&access_type=offline&state=${encodedState}`,
  };
}

export async function authorizeDemoAccount(accountId: string): Promise<DemoAuthorizeResult> {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const existing = state.accounts.find((a) => a.id === accountId);
    if (!existing) {
      return { ok: false, error: `Account ${accountId} not found` };
    }
    if (existing.authorized) {
      return {
        ok: true,
        accountId: existing.id,
        poolId: existing.poolId,
        conflictsCount: 0,
      };
    }

    const usedLower = new Set(state.meta.usedPersonaEmails.map((e) => e.toLowerCase()));
    let nextUsedEmails = [...state.meta.usedPersonaEmails];
    let unusedPersonas = DEMO_ROSTER.filter((p) => !usedLower.has(p.email.toLowerCase()));

    if (unusedPersonas.length === 0) {
      nextUsedEmails = [];
      unusedPersonas = [...DEMO_ROSTER];
    }

    const existingAccountIds = new Set(state.accounts.map((a) => a.id.toLowerCase()));
    const existingAccountEmails = new Set(state.accounts.map((a) => a.email.toLowerCase()));
    const nonMountedCandidates = unusedPersonas.filter(
      (p) => !existingAccountEmails.has(p.email.toLowerCase())
    );
    const drawPool = nonMountedCandidates.length > 0 ? nonMountedCandidates : unusedPersonas;
    const picked = drawPool[Math.floor(Math.random() * drawPool.length)];

    nextUsedEmails.push(picked.email);

    let canonicalId = picked.email;
    if (existingAccountIds.has(canonicalId.toLowerCase())) {
      let suffix = 2;
      while (existingAccountIds.has(`${picked.email}#${suffix}`.toLowerCase())) {
        suffix += 1;
      }
      canonicalId = `${picked.email}#${suffix}`;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const authorizedRecord: DemoAccountRecord = {
      id: canonicalId,
      email: picked.email,
      displayName: picked.displayName,
      avatarUrl: picked.avatarUrl,
      poolId: existing.poolId,
      quotaLimitBytes: DEFAULT_ACCOUNT_QUOTA_BYTES,
      quotaUsedBytes: 0,
      syncState: 'idle',
      isDisabled: false,
      authorized: true,
      sourceFile: existing.sourceFile,
      clientId: existing.clientId,
      mtimeMs: nowMs,
      rootFolderId: `demo-root-${canonicalId}`,
      createdAt: existing.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    const nextMeta = {
      ...state.meta,
      usedPersonaEmails: nextUsedEmails,
    };

    await runStoreMutation(['accounts', 'meta'], (tx) => {
      const accountsStore = tx.objectStore('accounts');
      accountsStore.delete(existing.id);
      accountsStore.put(authorizedRecord);
      tx.objectStore('meta').put(nextMeta);
    });

    return {
      ok: true,
      accountId: authorizedRecord.id,
      poolId: authorizedRecord.poolId,
      conflictsCount: 0,
    };
  });
}

export async function handleSetAccountDisabled(accountId: string, isDisabled: boolean) {
  return withDemoWriteLock(async () => {
    const account = await getRecordByKey<DemoAccountRecord>('accounts', accountId);
    if (!account) {
      throw new DemoHttpError(404, `Account ${accountId} not found`, 'NOT_FOUND');
    }

    const updated: DemoAccountRecord = {
      ...account,
      isDisabled,
      updatedAt: new Date().toISOString(),
    };
    await runStoreMutation(['accounts'], (tx) => {
      tx.objectStore('accounts').put(updated);
    });
    return { success: true, accountId };
  });
}

export async function handleSwitchAccountPool(accountId: string, targetPoolId: number) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new DemoHttpError(404, `Account ${accountId} not found`, 'NOT_FOUND');
    }

    const nowIso = new Date().toISOString();
    let createdSharePool: DemoPoolRecord | null = null;
    const targetPool = state.pools.find((p) => p.id === targetPoolId);

    if (!targetPool) {
      if (targetPoolId === SHARE_POOL_RESERVE_ID) {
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
      } else {
        throw new DemoHttpError(404, `Target storage pool ${targetPoolId} does not exist`, 'NOT_FOUND');
      }
    }

    const hasFiles = state.files.some((f) => f.accountId === accountId);
    if (hasFiles) {
      throw new DemoHttpError(
        409,
        'Cannot switch pool: this account already has files linked to its current pool.',
        'ACCOUNT_POOL_LOCKED'
      );
    }

    const updatedAccount: DemoAccountRecord = {
      ...account,
      poolId: targetPoolId,
      updatedAt: nowIso,
    };

    const shareLinkIdsToDelete = state.shareLinks
      .filter((link) => link.accountId === accountId)
      .map((link) => link.id);

    await runStoreMutation(['accounts', 'pools', 'shareLinks'], (tx) => {
      if (createdSharePool) {
        tx.objectStore('pools').put(createdSharePool);
      }
      tx.objectStore('accounts').put(updatedAccount);
      const linksStore = tx.objectStore('shareLinks');
      for (const linkId of shareLinkIdsToDelete) {
        linksStore.delete(linkId);
      }
    });

    return {
      accountId,
      poolId: targetPoolId,
      rootFolderId: updatedAccount.rootFolderId,
    };
  });
}

export async function handlePlanAccountEvacuation(
  accountId: string,
  options: DemoEvacuatePlanOptions = {}
): Promise<AccountEvacuationPlan> {
  const removeAfterEvacuate = Boolean(options.removeAfter || options.removeAfterEvacuate);
  const keepEnabled = Boolean(options.keepEnabled);
  const targetAccountId = options.targetAccountId;
  const normalizedExcludes = normalizeDemoExcludeAccountIds(options.excludeAccountIds);

  if (keepEnabled && removeAfterEvacuate) {
    throw new DemoHttpError(400, 'Cannot combine keepEnabled with account removal', 'VALIDATION_ERROR');
  }
  if (targetAccountId && normalizedExcludes.includes(targetAccountId)) {
    throw new DemoHttpError(
      400,
      `Target account '${targetAccountId}' cannot be included in excludeAccountIds`,
      'VALIDATION_ERROR'
    );
  }

  const state = await loadDemoState();
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) {
    throw new DemoHttpError(404, `Account '${accountId}' not found`, 'NOT_FOUND');
  }

  const accountFiles = state.files
    .filter((f) => f.accountId === accountId)
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.virtualPath.localeCompare(b.virtualPath));

  const totalItems = accountFiles.length;
  const totalBytes = accountFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const willDisableSource = !removeAfterEvacuate && !keepEnabled && !account.isDisabled;
  const nowMs = Date.now();

  if (totalItems === 0) {
    if (targetAccountId) {
      resolveDemoEvacuationCandidates(
        state,
        accountId,
        account.poolId,
        targetAccountId,
        normalizedExcludes,
        nowMs
      );
    }
    return {
      canProceed: true,
      blockedReason: null,
      sourceAccountId: accountId,
      poolId: account.poolId,
      totalItems: 0,
      totalBytes: 0,
      willDisableSource,
      targetAccountSummary: [],
      availableDailyBudgetBytes: 0,
      dailyCapPauseExpected: false,
      pathLimitViolations: [],
    };
  }

  let candidates: ReturnType<typeof resolveDemoEvacuationCandidates> = [];
  let blockedReason: string | null = null;
  try {
    candidates = resolveDemoEvacuationCandidates(
      state,
      accountId,
      account.poolId,
      targetAccountId,
      normalizedExcludes,
      nowMs
    );
  } catch (err) {
    if (err instanceof DemoInsufficientStorageError) {
      blockedReason = err.message;
    } else {
      throw err;
    }
  }

  const availableDailyBudgetBytes = candidates.reduce(
    (sum, c) => sum + c.transferStats.remainingUploadBytes24h,
    0
  );
  const dailyCapPauseExpected = totalBytes > availableDailyBudgetBytes;
  const targetAccountSummary: AccountEvacuationPlanTargetSummary[] = [];

  if (candidates.length > 0) {
    try {
      const affinityMap =
        candidates.length > 1
          ? buildDemoFolderAffinityMap(account.poolId, state.files)
          : undefined;
      const plan = simulateDemoBatchPlacement(
        accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
        candidates,
        affinityMap
      );
      const candidateById = new Map(candidates.map((c) => [c.id, c]));
      const allocMap = new Map<string, { filesCount: number; bytesAllocated: number }>();

      for (const decision of plan.decisions) {
        const cur = allocMap.get(decision.accountId) ?? { filesCount: 0, bytesAllocated: 0 };
        cur.filesCount += 1;
        cur.bytesAllocated += decision.sizeBytes;
        allocMap.set(decision.accountId, cur);
      }

      for (const [accId, alloc] of allocMap.entries()) {
        const cand = candidateById.get(accId);
        const headroomBeforeBytes = cand?.headroomBytes ?? 0;
        targetAccountSummary.push({
          accountId: accId,
          filesCount: alloc.filesCount,
          bytesAllocated: alloc.bytesAllocated,
          headroomBeforeBytes,
          headroomAfterBytes: Math.max(0, headroomBeforeBytes - alloc.bytesAllocated),
        });
      }
      targetAccountSummary.sort(
        (a, b) => b.bytesAllocated - a.bytesAllocated || a.accountId.localeCompare(b.accountId)
      );
    } catch (err) {
      if (err instanceof DemoInsufficientStorageError || err instanceof DemoFileExceedsCeilingError) {
        blockedReason = blockedReason ?? err.message;
      } else {
        throw err;
      }
    }
  }

  return {
    canProceed: blockedReason === null,
    blockedReason,
    sourceAccountId: accountId,
    poolId: account.poolId,
    totalItems,
    totalBytes,
    willDisableSource,
    targetAccountSummary,
    availableDailyBudgetBytes,
    dailyCapPauseExpected,
    pathLimitViolations: [],
  };
}

export async function handleEvacuateAccount(
  accountId: string,
  options: DemoEvacuateExecuteOptions = {}
): Promise<DemoEvacuateResult> {
  const removeAfterEvacuate = Boolean(options.removeAfter || options.removeAfterEvacuate);
  const keepEnabled = Boolean(options.keepEnabled);
  const targetAccountId = options.targetAccountId;
  const normalizedExcludes = normalizeDemoExcludeAccountIds(options.excludeAccountIds);

  if (keepEnabled && removeAfterEvacuate) {
    throw new DemoHttpError(400, 'Cannot combine keepEnabled with account removal', 'VALIDATION_ERROR');
  }
  if (targetAccountId && normalizedExcludes.includes(targetAccountId)) {
    throw new DemoHttpError(
      400,
      `Target account '${targetAccountId}' cannot be included in excludeAccountIds`,
      'VALIDATION_ERROR'
    );
  }

  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) {
      if (removeAfterEvacuate) {
        return {
          jobId: null,
          status: 'completed',
          sourceAccountId: accountId,
          poolId: 1,
          totalItems: 0,
          filesMoved: 0,
          failedItems: 0,
          totalBytes: 0,
          bytesMoved: 0,
          removed: true,
          queued: false,
          lastError: null,
          targetAccountSummary: [],
          failedItemDetails: [],
          failedItemsTotal: 0,
        };
      }
      throw new DemoHttpError(404, `Account '${accountId}' not found`, 'NOT_FOUND');
    }

    const accountFiles = state.files
      .filter((f) => f.accountId === accountId)
      .sort((a, b) => b.sizeBytes - a.sizeBytes || a.virtualPath.localeCompare(b.virtualPath));
    const shareLinkIdsToDelete = state.shareLinks
      .filter((l) => l.accountId === accountId)
      .map((l) => l.id);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (accountFiles.length === 0) {
      if (targetAccountId) {
        resolveDemoEvacuationCandidates(
          state,
          accountId,
          account.poolId,
          targetAccountId,
          normalizedExcludes,
          nowMs
        );
      }

      if (removeAfterEvacuate) {
        await runStoreMutation(['accounts', 'discrepancies', 'shareLinks'], (tx) => {
          tx.objectStore('accounts').delete(accountId);
          tx.objectStore('discrepancies').delete(accountId);
          const linksStore = tx.objectStore('shareLinks');
          for (const id of shareLinkIdsToDelete) linksStore.delete(id);
        });
      } else if (!keepEnabled && !account.isDisabled) {
        await runStoreMutation(['accounts'], (tx) => {
          tx.objectStore('accounts').put({
            ...account,
            isDisabled: true,
            updatedAt: nowIso,
          });
        });
      }

      return {
        jobId: null,
        status: 'completed',
        sourceAccountId: accountId,
        poolId: account.poolId,
        totalItems: 0,
        filesMoved: 0,
        failedItems: 0,
        totalBytes: 0,
        bytesMoved: 0,
        removed: removeAfterEvacuate,
        queued: false,
        lastError: null,
        targetAccountSummary: [],
        failedItemDetails: [],
        failedItemsTotal: 0,
      };
    }

    const candidates = resolveDemoEvacuationCandidates(
      state,
      accountId,
      account.poolId,
      targetAccountId,
      normalizedExcludes,
      nowMs
    );

    const affinityMap =
      candidates.length > 1
        ? buildDemoFolderAffinityMap(account.poolId, state.files)
        : undefined;

    const placementPlan = simulateDemoBatchPlacement(
      accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
      candidates,
      affinityMap
    );

    const existingFoldersByPath = new Map<string, DemoFolderRecord>();
    for (const folder of state.folders) {
      if (folder.poolId === account.poolId) {
        existingFoldersByPath.set(normalizeVirtualPath(folder.virtualPath), folder);
      }
    }

    const updatedAccounts = new Map<string, DemoAccountRecord>();
    const updatedFiles: DemoFileRecord[] = [];
    const newFolders: DemoFolderRecord[] = [];
    const newLogs: DemoTransferLogRecord[] = [];
    const targetSummaryMap = new Map<string, DemoEvacuateTargetSummary>();
    let bytesMoved = 0;

    for (let i = 0; i < accountFiles.length; i++) {
      const file = accountFiles[i];
      const targetId = placementPlan.decisionByInputIndex[i]?.accountId;
      if (!targetId) {
        throw new DemoInsufficientStorageError(
          `Not enough headroom to evacuate "${file.name}" to another drive in this pool.`
        );
      }

      const targetAcc =
        updatedAccounts.get(targetId) ?? state.accounts.find((a) => a.id === targetId);
      if (!targetAcc) {
        throw new DemoHttpError(500, `Target account ${targetId} not found`);
      }

      const nextTarget: DemoAccountRecord = {
        ...targetAcc,
        quotaUsedBytes: targetAcc.quotaUsedBytes + file.sizeBytes,
        updatedAt: nowIso,
      };
      updatedAccounts.set(targetId, nextTarget);

      const parentDir = getParentDir(normalizeVirtualPath(file.virtualPath));
      if (parentDir !== '/') {
        newFolders.push(
          ...ensureFolderChainRecords(account.poolId, parentDir, existingFoldersByPath, nowIso)
        );
      }

      updatedFiles.push({
        ...file,
        accountId: targetId,
        driveFileId: generateDemoId('demo-drv'),
        folderId: parentDir === '/' ? null : formatDemoFolderId(account.poolId, parentDir),
        updatedAt: nowIso,
      });

      if (file.sizeBytes > 0) {
        newLogs.push({
          id: generateDemoId('tx'),
          accountId: targetId,
          transferType: 'upload',
          byteCount: file.sizeBytes,
          timestamp: nowMs,
        });
      }

      const summary = targetSummaryMap.get(targetId) ?? {
        accountId: targetId,
        totalItems: 0,
        completedItems: 0,
        failedItems: 0,
        skippedItems: 0,
        pendingItems: 0,
        totalBytes: 0,
        transferredBytes: 0,
      };
      summary.totalItems += 1;
      summary.completedItems += 1;
      summary.totalBytes += file.sizeBytes;
      summary.transferredBytes += file.sizeBytes;
      targetSummaryMap.set(targetId, summary);

      bytesMoved += file.sizeBytes;
    }

    const updatedSourceAccount: DemoAccountRecord = {
      ...account,
      quotaUsedBytes: Math.max(0, account.quotaUsedBytes - bytesMoved),
      isDisabled: keepEnabled ? account.isDisabled : true,
      updatedAt: nowIso,
    };

    await runStoreMutation(
      ['accounts', 'files', 'folders', 'transferLogs', 'discrepancies', 'shareLinks'],
      (tx) => {
        const accountsStore = tx.objectStore('accounts');
        const filesStore = tx.objectStore('files');
        const foldersStore = tx.objectStore('folders');
        const logsStore = tx.objectStore('transferLogs');
        const linksStore = tx.objectStore('shareLinks');

        for (const acc of updatedAccounts.values()) {
          accountsStore.put(acc);
        }
        for (const file of updatedFiles) {
          filesStore.put(file);
        }
        for (const folder of newFolders) {
          foldersStore.put(folder);
        }
        for (const log of newLogs) {
          logsStore.put(log);
        }

        if (removeAfterEvacuate) {
          accountsStore.delete(accountId);
          tx.objectStore('discrepancies').delete(accountId);
          for (const linkId of shareLinkIdsToDelete) {
            linksStore.delete(linkId);
          }
        } else {
          accountsStore.put(updatedSourceAccount);
        }
      }
    );

    const targetAccountSummary = Array.from(targetSummaryMap.values()).sort(
      (a, b) => b.totalBytes - a.totalBytes || (a.accountId ?? '').localeCompare(b.accountId ?? '')
    );

    return {
      jobId: null,
      status: 'completed',
      sourceAccountId: accountId,
      poolId: account.poolId,
      totalItems: accountFiles.length,
      filesMoved: updatedFiles.length,
      failedItems: 0,
      totalBytes: bytesMoved,
      bytesMoved,
      removed: removeAfterEvacuate,
      queued: false,
      lastError: null,
      targetAccountSummary,
      failedItemDetails: [],
      failedItemsTotal: 0,
    };
  });
}

export async function handleRemoveAccount(
  accountId: string,
  excludeAccountIds?: readonly string[]
) {
  const result = await handleEvacuateAccount(accountId, {
    removeAfter: true,
    ...(excludeAccountIds && excludeAccountIds.length > 0 ? { excludeAccountIds } : {}),
  });
  return {
    sourceAccountId: result.sourceAccountId,
    status: result.status,
    filesMoved: result.filesMoved,
    failedItems: result.failedItems,
    bytesMoved: result.bytesMoved,
    transfers: [],
    removed: result.removed,
    queued: false,
    jobId: result.jobId,
    lastError: result.lastError,
  };
}
