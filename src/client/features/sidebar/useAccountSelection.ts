import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountItem } from '../../types.js';
import type { BulkAccountActionOutcome } from './bulkAccountTypes.js';

export interface UseAccountSelectionOptions {
  accounts: AccountItem[];
  activePoolId: number;
  visibleAccountIds: readonly string[];
}

export function useAccountSelection({
  accounts,
  activePoolId,
  visibleAccountIds,
}: UseAccountSelectionOptions) {
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const anchorIdRef = useRef<string | null>(null);

  useEffect(() => {
    setIsSelectionMode(false);
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    anchorIdRef.current = null;
  }, [activePoolId]);

  useEffect(() => {
    const validIds = new Set(accounts.map((a) => a.id));
    if (anchorIdRef.current && !validIds.has(anchorIdRef.current)) {
      anchorIdRef.current = null;
    }
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    if (accounts.length === 0) {
      setIsSelectionMode(false);
    }
  }, [accounts]);

  const enterSelectionMode = useCallback(() => {
    setIsSelectionMode(true);
  }, []);

  const exitSelectionMode = useCallback(() => {
    setIsSelectionMode(false);
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    anchorIdRef.current = null;
  }, []);

  const toggleSelectionMode = useCallback(() => {
    if (isSelectionMode) {
      exitSelectionMode();
    } else {
      enterSelectionMode();
    }
  }, [isSelectionMode, enterSelectionMode, exitSelectionMode]);

  const toggleAccount = useCallback(
    (accountId: string, shiftKey = false) => {
      if (shiftKey && anchorIdRef.current) {
        const anchorIdx = visibleAccountIds.indexOf(anchorIdRef.current);
        const targetIdx = visibleAccountIds.indexOf(accountId);
        if (anchorIdx !== -1 && targetIdx !== -1) {
          const start = Math.min(anchorIdx, targetIdx);
          const end = Math.max(anchorIdx, targetIdx);
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (let i = start; i <= end; i += 1) {
              const id = visibleAccountIds[i];
              if (id) next.add(id);
            }
            return next;
          });
          anchorIdRef.current = accountId;
          return;
        }
      }

      anchorIdRef.current = accountId;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(accountId)) {
          next.delete(accountId);
        } else {
          next.add(accountId);
        }
        return next;
      });
    },
    [visibleAccountIds]
  );

  const allVisibleSelected = useMemo(() => {
    if (visibleAccountIds.length === 0) return false;
    return visibleAccountIds.every((id) => selectedIds.has(id));
  }, [visibleAccountIds, selectedIds]);

  const selectVisible = useCallback(() => {
    if (visibleAccountIds.length === 0) return;
    setSelectedIds((prev) => {
      const everySelected = visibleAccountIds.every((id) => prev.has(id));
      const next = new Set(prev);
      if (everySelected) {
        for (const id of visibleAccountIds) {
          next.delete(id);
        }
      } else {
        for (const id of visibleAccountIds) {
          next.add(id);
        }
      }
      return next;
    });
  }, [visibleAccountIds]);

  const clearSelection = useCallback(() => {
    anchorIdRef.current = null;
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const handleBulkSettled = useCallback((outcome: BulkAccountActionOutcome) => {
    if (outcome.keepSelection) {
      return;
    }

    if (outcome.failedIds.length > 0) {
      setSelectedIds(new Set(outcome.failedIds));
      anchorIdRef.current = null;
      return;
    }

    const succeededSet = new Set(outcome.succeededIds);
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!succeededSet.has(id)) {
          next.add(id);
        }
      }
      if (next.size === 0) {
        setIsSelectionMode(false);
        anchorIdRef.current = null;
      }
      return next;
    });
  }, []);

  const selectedAccounts = useMemo(() => {
    if (selectedIds.size === 0) return [];
    return accounts.filter((acc) => selectedIds.has(acc.id));
  }, [accounts, selectedIds]);

  const hiddenSelectedIds = useMemo<ReadonlySet<string>>(() => {
    if (selectedIds.size === 0) return new Set();
    const visibleSet = new Set(visibleAccountIds);
    const hidden = new Set<string>();
    for (const id of selectedIds) {
      if (!visibleSet.has(id)) {
        hidden.add(id);
      }
    }
    return hidden;
  }, [selectedIds, visibleAccountIds]);

  return {
    isSelectionMode,
    selectedIds,
    selectedAccounts,
    hiddenSelectedIds,
    allVisibleSelected,
    enterSelectionMode,
    exitSelectionMode,
    toggleSelectionMode,
    toggleAccount,
    selectVisible,
    clearSelection,
    handleBulkSettled,
  };
}
