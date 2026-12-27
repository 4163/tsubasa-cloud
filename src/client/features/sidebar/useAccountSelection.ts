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
  const selectionRevisionRef = useRef(0);
  const [selectionRevision, setSelectionRevision] = useState(0);

  const advanceSelection = useCallback(() => {
    selectionRevisionRef.current += 1;
    setSelectionRevision(selectionRevisionRef.current);
  }, []);

  const exitSelectionMode = useCallback(() => {
    advanceSelection();
    setIsSelectionMode(false);
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    anchorIdRef.current = null;
  }, [advanceSelection]);

  useEffect(() => {
    exitSelectionMode();
  }, [activePoolId, exitSelectionMode]);

  const validIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);
  useEffect(() => {
    if (!isSelectionMode) return;
    if (anchorIdRef.current && !validIds.has(anchorIdRef.current)) {
      anchorIdRef.current = null;
    }
    const remaining = new Set([...selectedIds].filter((id) => validIds.has(id)));
    if (!validIds.size || (selectedIds.size && !remaining.size)) {
      exitSelectionMode();
    } else if (remaining.size !== selectedIds.size) {
      advanceSelection();
      setSelectedIds(remaining);
    }
  }, [validIds, selectedIds, isSelectionMode, advanceSelection, exitSelectionMode]);

  const enterSelectionMode = useCallback(() => {
    advanceSelection();
    setIsSelectionMode(true);
  }, [advanceSelection]);

  const toggleSelectionMode = useCallback(() => {
    if (isSelectionMode) {
      exitSelectionMode();
    } else {
      enterSelectionMode();
    }
  }, [isSelectionMode, enterSelectionMode, exitSelectionMode]);

  const toggleAccount = useCallback(
    (accountId: string, shiftKey = false) => {
      advanceSelection();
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
    [advanceSelection, visibleAccountIds]
  );

  const allVisibleSelected = useMemo(() => {
    if (visibleAccountIds.length === 0) return false;
    return visibleAccountIds.every((id) => selectedIds.has(id));
  }, [visibleAccountIds, selectedIds]);

  const selectVisible = useCallback(() => {
    if (visibleAccountIds.length === 0) return;
    advanceSelection();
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
  }, [advanceSelection, visibleAccountIds]);

  const handleBulkSettled = useCallback((outcome: BulkAccountActionOutcome) => {
    if (outcome.keepSelection || !isSelectionMode || selectionRevision !== selectionRevisionRef.current) return;
    const next = new Set(outcome.failedIds.length ? outcome.failedIds : selectedIds);
    for (const id of outcome.succeededIds) next.delete(id);
    if (!next.size) return exitSelectionMode();
    advanceSelection();
    setSelectedIds(next);
    anchorIdRef.current = null;
  }, [advanceSelection, exitSelectionMode, isSelectionMode, selectedIds, selectionRevision]);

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
    handleBulkSettled,
  };
}
