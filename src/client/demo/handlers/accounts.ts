import {
  SHARE_POOL_FOLDER_NAME,
  SHARE_POOL_RESERVE_ID,
  SHARE_POOL_SLUG,
  SHARE_POOL_SORT_ORDER,
} from '../../../shared/poolSlug.js';
import { normalizeVirtualPath } from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoFileRecord,
  DemoPoolRecord,
  DemoTransferLogRecord,
} from '../schema.js';
import {
  generateDemoId,
  getRecordByKey,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
} from '../db.js';
import {
  buildDemoFolderAffinityMap,
  DemoInsufficientStorageError,
  getEligibleDemoCandidates,
  simulateDemoBatchPlacement,
} from '../placement.js';
import { DEFAULT_ACCOUNT_QUOTA_BYTES } from '../quota.js';
import { DEMO_ROSTER } from '../roster.js';
import {
  DemoHttpError,
  assertNotSharePool,
  type DemoAuthorizeResult,
} from './shared.js';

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

    // Refill the 14-persona pool once every persona has been drawn.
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

export async function handleRemoveAccount(accountId: string) {
  return withDemoWriteLock(async () => {
    const state = await loadDemoState();
    const account = state.accounts.find((a) => a.id === accountId);
    if (!account) {
      throw new DemoHttpError(404, `Account ${accountId} not found`, 'NOT_FOUND');
    }

    const accountFiles = state.files.filter((f) => f.accountId === accountId);
    const shareLinkIdsToDelete = state.shareLinks
      .filter((l) => l.accountId === accountId)
      .map((l) => l.id);

    if (accountFiles.length === 0) {
      await runStoreMutation(['accounts', 'discrepancies', 'shareLinks'], (tx) => {
        tx.objectStore('accounts').delete(accountId);
        tx.objectStore('discrepancies').delete(accountId);
        const linksStore = tx.objectStore('shareLinks');
        for (const id of shareLinkIdsToDelete) linksStore.delete(id);
      });

      return {
        sourceAccountId: accountId,
        filesMoved: 0,
        bytesMoved: 0,
        transfers: [],
        removed: true,
        queued: false,
        jobId: null,
      };
    }

    const otherCandidates = getEligibleDemoCandidates(
      account.poolId,
      state.accounts.filter((a) => a.id !== accountId),
      state.transferLogs,
      Date.now()
    );

    if (otherCandidates.length === 0) {
      throw new DemoInsufficientStorageError(
        'No other active drives are available in this pool to evacuate files before removal.'
      );
    }

    const affinityMap =
      otherCandidates.length > 1
        ? buildDemoFolderAffinityMap(
            account.poolId,
            state.files.filter((f) => f.accountId !== accountId)
          )
        : undefined;

    const placementPlan = simulateDemoBatchPlacement(
      accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
      otherCandidates,
      affinityMap
    );

    const decisionByPath = new Map<string, string>();
    for (const dec of placementPlan.decisions) {
      decisionByPath.set(dec.virtualPath, dec.accountId);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const updatedAccounts = new Map<string, DemoAccountRecord>();
    const updatedFiles: DemoFileRecord[] = [];
    const newLogs: DemoTransferLogRecord[] = [];
    let bytesMoved = 0;

    for (const file of accountFiles) {
      const targetId = decisionByPath.get(normalizeVirtualPath(file.virtualPath));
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

      updatedFiles.push({
        ...file,
        accountId: targetId,
        driveFileId: generateDemoId('demo-drv'),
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
      bytesMoved += file.sizeBytes;
    }

    await runStoreMutation(['accounts', 'files', 'transferLogs', 'discrepancies', 'shareLinks'], (tx) => {
      const accountsStore = tx.objectStore('accounts');
      const filesStore = tx.objectStore('files');
      const logsStore = tx.objectStore('transferLogs');
      const linksStore = tx.objectStore('shareLinks');

      for (const acc of updatedAccounts.values()) {
        accountsStore.put(acc);
      }
      for (const file of updatedFiles) {
        filesStore.put(file);
      }
      for (const log of newLogs) {
        logsStore.put(log);
      }
      accountsStore.delete(accountId);
      tx.objectStore('discrepancies').delete(accountId);
      for (const linkId of shareLinkIdsToDelete) {
        linksStore.delete(linkId);
      }
    });

    return {
      sourceAccountId: accountId,
      filesMoved: updatedFiles.length,
      bytesMoved,
      transfers: [],
      removed: true,
      queued: false,
      jobId: null,
    };
  });
}
