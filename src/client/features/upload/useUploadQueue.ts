import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { client } from '../../api.js';
import { verifyFileMatchesHash } from '../../utils/fileHash.js';
import { MAX_SINGLE_FILE_BYTES, MAX_SINGLE_FILE_LABEL } from '../../../shared/storageLimits.js';
import {
  normalizeStagedFiles,
  computePoolTransferBudgets,
  computeUploadByteStats,
  buildUploadDisplayModel,
  computeFolderSummaries,
  computeBatchFit,
  subtractPendingAccountBytes,
  type NormalizedUploadItem,
} from '../../utils/uploadQueueModel.js';
import { isAbortError, readResponseError } from '../../utils/workspaceHelpers.js';
import type {
  AccountItem,
  UploadConflictAction,
  UploadContentMatchStatus,
  ExistingPoolFile,
  StagedItem,
  PlacementItemPreview,
} from '../../types.js';

export interface UseUploadQueueParams {
  draftId: number | null;
  stagedFiles: Array<File | StagedItem>;
  stagedEmptyFolders: string[];
  targetPath: string;
  accounts: AccountItem[];
  poolId: number;
  pendingBytesByAccount: ReadonlyMap<string, number>;
  inFlightVirtualPaths: ReadonlySet<string>;
}

const EMPTY_PROGRESS = {};

export function useUploadQueue({
  draftId,
  stagedFiles,
  stagedEmptyFolders,
  targetPath,
  accounts,
  poolId,
  pendingBytesByAccount,
  inFlightVirtualPaths,
}: UseUploadQueueParams) {
  const hasDraft = draftId !== null;
  const [previews, setPreviews] = useState<PlacementItemPreview[]>([]);
  const [serverConflictsByPath, setServerConflictsByPath] = useState<Record<string, ExistingPoolFile>>({});
  const [contentMatchByKey, setContentMatchByKey] = useState<Record<string, UploadContentMatchStatus>>({});
  const [conflictActions, setConflictActions] = useState<Record<string, UploadConflictAction>>({});
  const [isPlanning, setIsPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planAttempt, setPlanAttempt] = useState(0);
  const [selectedAccounts, setSelectedAccounts] = useState<Record<string, string>>({});
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});

  const verifiedHashCacheRef = useRef<Map<string, UploadContentMatchStatus>>(new Map());

  const effectiveAccounts = useMemo(
    () => subtractPendingAccountBytes(accounts, pendingBytesByAccount),
    [accounts, pendingBytesByAccount]
  );

  const normalizedItems = useMemo(
    () => (hasDraft ? normalizeStagedFiles(stagedFiles, targetPath) : []),
    [hasDraft, stagedFiles, targetPath]
  );
  const plannedItemsRef = useRef<NormalizedUploadItem[] | null>(null);
  const isAllocationPending = isPlanning || (hasDraft && plannedItemsRef.current !== normalizedItems);

  const conflictsByPath = useMemo(() => {
    if (inFlightVirtualPaths.size === 0) return serverConflictsByPath;
    const merged: Record<string, ExistingPoolFile> = { ...serverConflictsByPath };
    for (const item of normalizedItems) {
      if (!merged[item.virtualPath] && inFlightVirtualPaths.has(item.virtualPath)) {
        merged[item.virtualPath] = {
          id: '__in_flight__',
          virtualPath: item.virtualPath,
          name: item.file.name,
          sizeBytes: item.file.size,
          hash: null,
          accountId: '',
          updatedAt: 0,
        };
      }
    }
    return merged;
  }, [serverConflictsByPath, inFlightVirtualPaths, normalizedItems]);

  const previewByPath = useMemo(() => {
    const map = new Map<string, PlacementItemPreview>();
    for (const p of previews) {
      map.set(p.virtualPath, p);
    }
    return map;
  }, [previews]);

  const accountById = useMemo(() => {
    const map = new Map<string, AccountItem>();
    for (const acc of effectiveAccounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [effectiveAccounts]);

  const conflictItems = useMemo(() => {
    return normalizedItems.filter(
      (it) => it.file.size <= MAX_SINGLE_FILE_BYTES && Boolean(conflictsByPath[it.virtualPath])
    );
  }, [normalizedItems, conflictsByPath]);

  const skippedCount = useMemo(() => {
    let count = 0;
    for (const it of conflictItems) {
      if ((conflictActions[it.key] ?? 'skip') === 'skip') {
        count += 1;
      }
    }
    return count;
  }, [conflictItems, conflictActions]);

  const actionableItems = useMemo(() => {
    return normalizedItems.filter((it) => {
      if (it.file.size > MAX_SINGLE_FILE_BYTES) return false;
      const hasConflict = Boolean(conflictsByPath[it.virtualPath]);
      if (hasConflict && (conflictActions[it.key] ?? 'skip') === 'skip') {
        return false;
      }
      return true;
    });
  }, [normalizedItems, conflictsByPath, conflictActions]);

  const { totalBytes, actionableBytes, replacedBytes, netDeltaBytes, allRejected } = useMemo(
    () =>
      computeUploadByteStats(
        normalizedItems,
        actionableItems,
        conflictsByPath,
        conflictActions
      ),
    [normalizedItems, actionableItems, conflictsByPath, conflictActions]
  );

  const budgets = useMemo(() => computePoolTransferBudgets(effectiveAccounts), [effectiveAccounts]);
  const { canHoldFile } = budgets;

  useEffect(() => {
    setPreviews([]);
    setServerConflictsByPath({});
    setContentMatchByKey({});
    setConflictActions({});
    setPlanError(null);
    setPlanAttempt(0);
    setExpandedFolders({});
    verifiedHashCacheRef.current.clear();
    setSelectedAccounts({});
  }, [draftId]);

  useEffect(() => {
    if (!hasDraft || conflictItems.length === 0) {
      setContentMatchByKey({});
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const immediate: Record<string, UploadContentMatchStatus> = {};
    const toVerify: Array<{
      item: NormalizedUploadItem;
      existing: ExistingPoolFile;
      cacheKey: string;
    }> = [];

    for (const item of conflictItems) {
      const existing = conflictsByPath[item.virtualPath];
      if (!existing) continue;
      if (existing.id === '__in_flight__') {
        immediate[item.key] = 'unverified';
        continue;
      }
      const cacheKey = `${item.key}::${existing.id}::${existing.hash ?? ''}`;
      const cached = verifiedHashCacheRef.current.get(cacheKey);
      if (cached) {
        immediate[item.key] = cached;
      } else if (item.file.size !== existing.sizeBytes) {
        immediate[item.key] = 'different';
      } else if (__DEMO_MODE__ || !existing.hash) {
        immediate[item.key] = item.file.size === 0 ? 'identical' : 'unverified';
      } else {
        immediate[item.key] = 'checking';
        toVerify.push({ item, existing, cacheKey });
      }
    }

    setContentMatchByKey(immediate);
    if (toVerify.length === 0) return;

    void (async () => {
      for (const entry of toVerify) {
        if (signal.aborted) break;
        try {
          const result = await verifyFileMatchesHash(
            entry.item.file,
            entry.existing.sizeBytes,
            entry.existing.hash,
            signal
          );
          if (signal.aborted) break;
          verifiedHashCacheRef.current.set(entry.cacheKey, result);
          setContentMatchByKey((prev) => ({ ...prev, [entry.item.key]: result }));
        } catch (err) {
          if (signal.aborted || isAbortError(err)) break;
          setContentMatchByKey((prev) => ({ ...prev, [entry.item.key]: 'unverified' }));
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [hasDraft, conflictItems, conflictsByPath]);

  useEffect(() => {
    if (!hasDraft || normalizedItems.length === 0) {
      plannedItemsRef.current = normalizedItems;
      setPreviews([]);
      setPlanError(null);
      setIsPlanning(false);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setIsPlanning(true);
    setPlanError(null);

    const items: PlacementItemPreview[] = normalizedItems.map((it) => {
      const isOverCeiling = it.file.size > MAX_SINGLE_FILE_BYTES;
      return {
        virtualPath: it.virtualPath,
        sizeBytes: it.file.size,
        rejected: isOverCeiling,
        rejectReason: isOverCeiling ? `Exceeds ${MAX_SINGLE_FILE_LABEL} single-account ceiling` : undefined,
      };
    });

    const eligibleRequestItems = normalizedItems
      .filter((it) => it.file.size <= MAX_SINGLE_FILE_BYTES)
      .map((it) => ({
        virtualPath: it.virtualPath,
        sizeBytes: it.file.size,
        conflictAction: conflictActions[it.key],
      }));

    if (eligibleRequestItems.length === 0) {
      plannedItemsRef.current = normalizedItems;
      setPreviews(items);
      setIsPlanning(false);
      return;
    }

    client.api.storage.placement.batch
      .$post(
        {
          json: {
            items: eligibleRequestItems,
            poolId,
          },
        },
        { init: { signal } }
      )
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(await readResponseError(res, `Planning error ${res.status}`));
        }
        return res.json();
      })
      .then((planData) => {
        if (signal.aborted) return;
        const nextConflicts =
          planData &&
          typeof planData === 'object' &&
          'conflicts' in planData &&
          planData.conflicts &&
          typeof planData.conflicts === 'object'
            ? (planData.conflicts as Record<string, ExistingPoolFile>)
            : {};
        setServerConflictsByPath(nextConflicts);

        const decisions = Array.isArray(planData.decisions) ? planData.decisions : [];
        const decisionByPath = new Map<string, { virtualPath: string; accountId?: string }>();
        for (const d of decisions) {
          if (d && typeof d.virtualPath === 'string') {
            decisionByPath.set(d.virtualPath, d);
          }
        }

        const mapped: PlacementItemPreview[] = items.map((orig) => {
          if (orig.rejected) return orig;
          const matched = decisionByPath.get(orig.virtualPath);
          return {
            ...orig,
            targetAccountId: matched?.accountId,
          };
        });
        setPreviews(mapped);
      })
      .catch((err) => {
        if (signal.aborted || isAbortError(err)) return;
        setPlanError(err instanceof Error ? err.message : String(err));
        setPreviews(items);
      })
      .finally(() => {
        if (!signal.aborted) {
          plannedItemsRef.current = normalizedItems;
          setIsPlanning(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [hasDraft, draftId, normalizedItems, poolId, conflictActions, planAttempt]);

  const handleSelectAccount = useCallback((key: string, accountId: string) => {
    setSelectedAccounts((prev) => ({ ...prev, [key]: accountId }));
  }, []);

  const handleSelectConflictAction = useCallback((key: string, action: UploadConflictAction) => {
    setConflictActions((prev) => ({ ...prev, [key]: action }));
  }, []);

  const handleApplyBatchConflictAction = useCallback(
    (action: UploadConflictAction) => {
      setConflictActions((prev) => {
        const next = { ...prev };
        for (const it of conflictItems) {
          const existing = conflictsByPath[it.virtualPath];
          if (action === 'replace' && existing?.id === '__in_flight__') continue;
          next[it.key] = action;
        }
        return next;
      });
    },
    [conflictItems, conflictsByPath]
  );

  const retryPlan = useCallback(() => {
    setPlanAttempt((n) => n + 1);
  }, []);

  const hasUnallocatedFiles = useMemo(() => {
    return actionableItems.some((it) => {
      const chosen = selectedAccounts[it.key] || previewByPath.get(it.virtualPath)?.targetAccountId;
      return !chosen;
    });
  }, [actionableItems, selectedAccounts, previewByPath]);

  const { folderGroupByKey, displayRows } = useMemo(
    () =>
      buildUploadDisplayModel(
        normalizedItems,
        stagedEmptyFolders,
        targetPath,
        expandedFolders
      ),
    [normalizedItems, stagedEmptyFolders, targetPath, expandedFolders]
  );

  const folderSummaryByKey = useMemo(
    () =>
      computeFolderSummaries({
        folderGroupByKey,
        accountsCount: effectiveAccounts.length,
        accountById,
        previewByPath,
        conflictsByPath,
        conflictActions,
        fileProgress: EMPTY_PROGRESS,
        contentMatchByKey,
        selectedAccounts,
        budgets,
      }),
    [
      folderGroupByKey,
      effectiveAccounts.length,
      accountById,
      previewByPath,
      conflictsByPath,
      conflictActions,
      contentMatchByKey,
      selectedAccounts,
      budgets,
    ]
  );

  const handleToggleFolderExpand = useCallback((groupKey: string) => {
    setExpandedFolders((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  }, []);

  const handleApplyFolderConflictAction = useCallback(
    (groupKey: string, action: UploadConflictAction) => {
      const group = folderGroupByKey.get(groupKey);
      if (!group) return;
      setConflictActions((prev) => {
        const next = { ...prev };
        for (const it of group.items) {
          const existing = conflictsByPath[it.virtualPath];
          if (it.file.size <= MAX_SINGLE_FILE_BYTES && existing) {
            if (action === 'replace' && existing.id === '__in_flight__') continue;
            next[it.key] = action;
          }
        }
        return next;
      });
    },
    [folderGroupByKey, conflictsByPath]
  );

  const batchConflictSelection = useMemo(() => {
    if (conflictItems.length === 0) return null;
    const first = conflictActions[conflictItems[0].key] ?? 'skip';
    for (let i = 1; i < conflictItems.length; i++) {
      if ((conflictActions[conflictItems[i].key] ?? 'skip') !== first) {
        return null;
      }
    }
    return first;
  }, [conflictItems, conflictActions]);

  const hasEditableConflicts = conflictItems.length > 0;

  const { batchCanFitReplace, batchCanFitKeepBoth } = useMemo(
    () =>
      computeBatchFit({
        normalizedItems,
        fileProgress: EMPTY_PROGRESS,
        conflictsByPath,
        accountsCount: effectiveAccounts.length,
        accountById,
        budgets,
      }),
    [
      normalizedItems,
      conflictsByPath,
      effectiveAccounts.length,
      accountById,
      budgets,
    ]
  );

  const hasInFlightConflict = useMemo(
    () => conflictItems.some((it) => conflictsByPath[it.virtualPath]?.id === '__in_flight__'),
    [conflictItems, conflictsByPath]
  );

  const hasPendingEmptyFolders = stagedEmptyFolders.length > 0;
  const allConflictsSkipped =
    !allRejected && actionableItems.length === 0 && conflictItems.length > 0;
  const startUploadDisabled =
    (isPlanning &&
      actionableItems.length > 0 &&
      !actionableItems.every((it) => selectedAccounts[it.key])) ||
    (actionableItems.length === 0 && !hasPendingEmptyFolders) ||
    hasUnallocatedFiles;
  const startUploadTitle =
    allConflictsSkipped && !hasPendingEmptyFolders
      ? 'All conflicting files set to skip'
      : hasUnallocatedFiles && !isPlanning
      ? 'Resolve unallocated files first'
      : undefined;

  return {
    accounts: effectiveAccounts,
    normalizedItems,
    previewByPath,
    accountById,
    conflictsByPath,
    contentMatchByKey,
    conflictActions,
    isPlanning: isAllocationPending,
    planError,
    retryPlan,
    selectedAccounts,
    expandedFolders,
    conflictItems,
    skippedCount,
    actionableItems,
    totalBytes,
    actionableBytes,
    replacedBytes,
    netDeltaBytes,
    allRejected,
    canHoldFile,
    displayRows,
    folderSummaryByKey,
    batchConflictSelection,
    hasEditableConflicts,
    batchCanFitReplace: batchCanFitReplace && !hasInFlightConflict,
    batchCanFitKeepBoth,
    hasPendingEmptyFolders,
    startUploadDisabled,
    startUploadTitle,
    handleSelectAccount,
    handleSelectConflictAction,
    handleApplyBatchConflictAction,
    handleToggleFolderExpand,
    handleApplyFolderConflictAction,
  };
}

export type UseUploadQueueResult = ReturnType<typeof useUploadQueue>;
