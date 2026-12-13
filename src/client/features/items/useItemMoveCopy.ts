import { useCallback, useRef, useState } from 'react';
import { client } from '../../api.js';
import type {
  ActionPortalClipboard,
  ClientFileRecord,
  ClientFolder,
  MoveConflictItem,
  MoveConflictResolutionMode,
} from '../../types.js';
import { invalidateShareInspectCache, setPoolCache } from '../../utils/queryCache.js';
import { filterMovableItemsToPath } from '../../utils/virtualPath.js';
import {
  applyMoveResultsToClipboard,
  extractErrorMessage,
  isMoveConflictPayload,
  parseItemOperationResults,
  readResponseError,
} from '../../utils/workspaceHelpers.js';

export interface PendingMoveConflict {
  items: Array<{ kind: 'file' | 'folder'; id: string }>;
  targetFolderPath: string;
  poolId: number;
  conflicts: MoveConflictItem[];
  cleanCount: number;
  errorMessage?: string | null;
}

export interface UseItemMoveCopyOptions {
  isSharePoolActive: boolean;
  activePoolIdRef: React.RefObject<number>;
  filesRef: React.RefObject<ClientFileRecord[]>;
  setFiles: React.Dispatch<React.SetStateAction<ClientFileRecord[]>>;
  foldersRef: React.RefObject<ClientFolder[]>;
  setFolders: React.Dispatch<React.SetStateAction<ClientFolder[]>>;
  currentNavRef: React.RefObject<'files' | 'trash'>;
  currentPathRef: React.RefObject<string>;
  selectedIds: Set<string>;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  clipboard: ActionPortalClipboard | null;
  setClipboard: React.Dispatch<React.SetStateAction<ActionPortalClipboard | null>>;
  setWorkspaceError: React.Dispatch<React.SetStateAction<string | null>>;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
  markTrashStale: (poolId?: number) => void;
  runPendingOp: <T>(fn: () => Promise<T>) => Promise<T>;
  loadFiles: (path: string, targetPoolId?: number) => Promise<void>;
  loadTrashFiles: (targetPoolId?: number) => Promise<void>;
  loadClusterData: (targetPoolId?: number) => Promise<unknown>;
}

export function useItemMoveCopy({
  isSharePoolActive,
  activePoolIdRef,
  filesRef,
  setFiles,
  foldersRef,
  setFolders,
  currentNavRef,
  currentPathRef,
  selectedIds,
  setSelectedIds,
  clipboard,
  setClipboard,
  setWorkspaceError,
  surfaceWorkspaceError,
  markTrashStale,
  runPendingOp,
  loadFiles,
  loadTrashFiles,
  loadClusterData,
}: UseItemMoveCopyOptions) {
  const [pendingMoveConflict, setPendingMoveConflict] = useState<PendingMoveConflict | null>(null);
  const [isResolvingMoveConflict, setIsResolvingMoveConflict] = useState(false);
  const resolvingMoveConflictRef = useRef(false);

  const refreshAfterMove = useCallback(
    async (poolId: number) => {
      if (currentNavRef.current === 'trash') {
        await Promise.all([
          loadFiles(currentPathRef.current, poolId),
          loadTrashFiles(poolId),
          loadClusterData(poolId),
        ]);
      } else {
        markTrashStale(poolId);
        await Promise.all([loadFiles(currentPathRef.current, poolId), loadClusterData(poolId)]);
      }
    },
    [currentNavRef, currentPathRef, loadFiles, loadTrashFiles, loadClusterData, markTrashStale]
  );

  const handleMoveItems = useCallback(
    async (itemsToMove: Array<{ kind: 'file' | 'folder'; id: string }>, targetFolderPath: string) => {
      if (isSharePoolActive || itemsToMove.length === 0) return;
      const poolId = activePoolIdRef.current;
      const prevFiles = filesRef.current;
      const prevFolders = foldersRef.current;
      const prevClipboard = clipboard;
      const prevSelected = selectedIds;

      const fileById = new Map(prevFiles.map((f) => [f.id, f]));
      const folderById = new Map(prevFolders.map((f) => [f.id, f]));
      const { normalizedTarget: normTarget, validItems } = filterMovableItemsToPath(
        itemsToMove,
        targetFolderPath,
        (item) => (item.kind === 'folder' ? folderById.get(item.id) : fileById.get(item.id))?.virtualPath
      );
      if (validItems.length === 0) return;
      setWorkspaceError(null);

      const movedIds = new Set(validItems.map((i) => i.id));
      const destPrefix = normTarget === '/' ? '' : normTarget;
      setFiles((prev) =>
        prev.map((f) => (movedIds.has(f.id) ? { ...f, virtualPath: `${destPrefix}/${f.name}` } : f))
      );
      setFolders((prev) =>
        prev.map((f) => (movedIds.has(f.id) ? { ...f, virtualPath: `${destPrefix}/${f.name}` } : f))
      );
      setClipboard((prev) => {
        if (!prev || prev.mode !== 'cut') return prev;
        const remaining = prev.items.filter((i) => !movedIds.has(i.id));
        return remaining.length > 0 ? { ...prev, items: remaining } : null;
      });
      setSelectedIds(new Set());

      await runPendingOp(async () => {
        try {
          const res = await client.api.items.move.$post({
            json: { items: validItems, targetFolderPath: normTarget, poolId, conflictMode: 'reject' },
          });
          const data: unknown = await res.json().catch(() => ({}));
          const isStillActive = activePoolIdRef.current === poolId;
          if (res.status === 409 && isMoveConflictPayload(data)) {
            if (isStillActive) {
              setFiles(prevFiles);
              setFolders(prevFolders);
              setClipboard(prevClipboard);
              setSelectedIds(prevSelected);
              setPendingMoveConflict({
                items: validItems,
                targetFolderPath: normTarget,
                poolId,
                conflicts: data.conflicts,
                cleanCount: typeof data.cleanCount === 'number' ? data.cleanCount : 0,
              });
            } else {
              setPoolCache(poolId, { files: prevFiles, folders: prevFolders });
            }
            return;
          }
          if (res.ok) {
            invalidateShareInspectCache();
            const results = parseItemOperationResults(data);
            const failed = results.filter((r) => !r.success);
            const anySucceeded = results.some((r) => r.success && !r.skipped);
            if (anySucceeded && isStillActive) {
              setClipboard(applyMoveResultsToClipboard(prevClipboard, poolId, results));
            }
            if (failed.length > 0) {
              if (!anySucceeded && isStillActive) {
                setClipboard(prevClipboard);
              }
              if (isStillActive) {
                setFiles(prevFiles);
                setFolders(prevFolders);
                setSelectedIds(prevSelected);
                surfaceWorkspaceError('handleMoveItems', failed[0].error, 'Some items could not be moved');
              } else {
                setPoolCache(poolId, { files: prevFiles, folders: prevFolders });
              }
            }
            await refreshAfterMove(poolId);
          } else if (isStillActive) {
            setFiles(prevFiles);
            setFolders(prevFolders);
            setClipboard(prevClipboard);
            setSelectedIds(prevSelected);
            surfaceWorkspaceError('handleMoveItems', data, 'Failed to move items');
          } else {
            setPoolCache(poolId, { files: prevFiles, folders: prevFolders });
          }
        } catch (err) {
          if (activePoolIdRef.current === poolId) {
            setFiles(prevFiles);
            setFolders(prevFolders);
            setClipboard(prevClipboard);
            setSelectedIds(prevSelected);
            surfaceWorkspaceError('handleMoveItems', err, 'Failed to move items');
          } else {
            setPoolCache(poolId, { files: prevFiles, folders: prevFolders });
          }
        }
      });
    },
    [
      isSharePoolActive,
      activePoolIdRef,
      filesRef,
      foldersRef,
      clipboard,
      setClipboard,
      selectedIds,
      setSelectedIds,
      setFiles,
      setFolders,
      setWorkspaceError,
      runPendingOp,
      refreshAfterMove,
      surfaceWorkspaceError,
    ]
  );

  const handleDropItemsToRoot = useCallback(
    (items: Array<{ kind: 'file' | 'folder'; id: string }>) => {
      void handleMoveItems(items, '/');
    },
    [handleMoveItems]
  );

  const handleResolveMoveConflict = useCallback(
    async (mode: MoveConflictResolutionMode) => {
      if (!pendingMoveConflict || resolvingMoveConflictRef.current) return;
      resolvingMoveConflictRef.current = true;
      const { items, targetFolderPath, poolId } = pendingMoveConflict;
      setIsResolvingMoveConflict(true);
      setPendingMoveConflict((prev) => (prev ? { ...prev, errorMessage: null } : prev));
      setWorkspaceError(null);

      await runPendingOp(async () => {
        try {
          const res = await client.api.items.move.$post({
            json: { items, targetFolderPath, poolId, conflictMode: mode },
          });
          const isStillActive = activePoolIdRef.current === poolId;
          if (res.ok) {
            invalidateShareInspectCache();
            const data = await res.json().catch(() => ({}));
            const results = parseItemOperationResults(data);
            const failed = results.filter((r) => !r.success);
            if (isStillActive) {
              setClipboard((prev) => applyMoveResultsToClipboard(prev, poolId, results));
              setSelectedIds(new Set());
              if (failed.length > 0) {
                surfaceWorkspaceError(
                  'handleResolveMoveConflict',
                  failed[0].error,
                  'Some items could not be moved'
                );
              }
              setPendingMoveConflict(null);
            }
            await refreshAfterMove(poolId);
          } else if (isStillActive) {
            const msg = await readResponseError(res, 'Failed to move items');
            setPendingMoveConflict((prev) => (prev ? { ...prev, errorMessage: msg } : prev));
          }
        } catch (err) {
          if (activePoolIdRef.current === poolId) {
            const msg = extractErrorMessage(err, 'Failed to move items');
            setPendingMoveConflict((prev) => (prev ? { ...prev, errorMessage: msg } : prev));
          }
        } finally {
          resolvingMoveConflictRef.current = false;
          setIsResolvingMoveConflict(false);
        }
      });
    },
    [
      pendingMoveConflict,
      activePoolIdRef,
      setClipboard,
      setSelectedIds,
      setWorkspaceError,
      runPendingOp,
      refreshAfterMove,
      surfaceWorkspaceError,
    ]
  );

  const handleCopyItems = useCallback(
    async (itemsToCopy: Array<{ kind: 'file' | 'folder'; id: string }>, targetFolderPath: string) => {
      if (itemsToCopy.length === 0) return;
      setWorkspaceError(null);
      const poolId = activePoolIdRef.current;
      await runPendingOp(async () => {
        try {
          const res = await client.api.items.copy.$post({
            json: { items: itemsToCopy, targetFolderPath, poolId },
          });
          const data = await res.json().catch(() => ({}));
          const isStillActive = activePoolIdRef.current === poolId;
          if (res.ok) {
            invalidateShareInspectCache();
            const results = parseItemOperationResults(data);
            const failed = results.filter((r) => !r.success);
            if (isStillActive) {
              if (failed.length > 0) {
                surfaceWorkspaceError('handleCopyItems', failed[0].error, 'Some items could not be copied');
              }
              setSelectedIds(new Set());
            }
            await Promise.all([loadFiles(currentPathRef.current, poolId), loadClusterData(poolId)]);
          } else if (isStillActive) {
            surfaceWorkspaceError('handleCopyItems', data, 'Failed to copy items');
          }
        } catch (err) {
          if (activePoolIdRef.current === poolId) {
            surfaceWorkspaceError('handleCopyItems', err, 'Failed to copy items');
          }
        }
      });
    },
    [
      activePoolIdRef,
      currentPathRef,
      setSelectedIds,
      setWorkspaceError,
      loadFiles,
      loadClusterData,
      runPendingOp,
      surfaceWorkspaceError,
    ]
  );

  return {
    pendingMoveConflict,
    setPendingMoveConflict,
    isResolvingMoveConflict,
    setIsResolvingMoveConflict,
    handleMoveItems,
    handleDropItemsToRoot,
    handleResolveMoveConflict,
    handleCopyItems,
  };
}
