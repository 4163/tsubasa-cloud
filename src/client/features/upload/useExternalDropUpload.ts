import { useCallback, useEffect } from 'react';
import { extractDataTransferEntries } from '../../utils/dataTransfer.js';
import { isDropHandled } from '../../utils/virtualPath.js';
import { isModalActive } from '../../utils/workspaceHelpers.js';
import type { UploadStageInput } from './useUploadSession.js';

export interface UseExternalDropUploadOptions {
  isSharePoolActive: boolean;
  currentNav: 'files' | 'trash';
  currentPath: string;
  activePoolIdRef: React.RefObject<number>;
  canAcceptExternalDrop?: () => boolean;
  notifyBlockedDrop?: () => void;
  stageUpload: (input: UploadStageInput) => boolean;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
}

export function useExternalDropUpload({
  isSharePoolActive,
  currentNav,
  currentPath,
  activePoolIdRef,
  canAcceptExternalDrop,
  notifyBlockedDrop,
  stageUpload,
  surfaceWorkspaceError,
}: UseExternalDropUploadOptions) {
  const stageExtractedDrop = useCallback(
    (
      extracted: {
        files: Array<{ file: File; virtualPath: string }>;
        emptyFolders: string[];
        basePath?: string;
      },
      fallbackTargetPath: string,
      dropPoolId: number
    ) => {
      if (isModalActive() || activePoolIdRef.current !== dropPoolId) return;
      if (extracted.files.length > 0 || extracted.emptyFolders.length > 0) {
        stageUpload({
          files: extracted.files,
          emptyFolders: extracted.emptyFolders,
          targetPath: extracted.basePath ?? fallbackTargetPath,
        });
      }
    },
    [activePoolIdRef, stageUpload]
  );

  const handleDropExternalToPath = useCallback(
    async (targetPath: string, dataTransfer: DataTransfer) => {
      if (isSharePoolActive || isModalActive()) return;
      if (canAcceptExternalDrop && !canAcceptExternalDrop()) {
        notifyBlockedDrop?.();
        return;
      }
      const dropPoolId = activePoolIdRef.current;
      try {
        const extracted = await extractDataTransferEntries(dataTransfer, targetPath);
        stageExtractedDrop(extracted, targetPath, dropPoolId);
      } catch (err) {
        surfaceWorkspaceError('handleDropExternalToPath', err, 'Failed to read dropped files');
      }
    },
    [
      isSharePoolActive,
      canAcceptExternalDrop,
      notifyBlockedDrop,
      activePoolIdRef,
      stageExtractedDrop,
      surfaceWorkspaceError,
    ]
  );

  const handleDropExternalToRoot = useCallback(
    (dt: DataTransfer) => {
      void handleDropExternalToPath('/', dt);
    },
    [handleDropExternalToPath]
  );

  useEffect(() => {
    const handleWindowDragOver = (e: DragEvent) => {
      if (currentNav === 'trash' || isSharePoolActive || isModalActive()) return;
      if (e.dataTransfer?.types?.includes('application/x-tsubasa-items')) return;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleWindowDrop = async (e: DragEvent) => {
      if (currentNav === 'trash' || isSharePoolActive) return;
      if (isModalActive()) {
        e.preventDefault();
        return;
      }
      if (e.dataTransfer?.types?.includes('application/x-tsubasa-items')) return;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        if (isDropHandled(e)) return;
        if (canAcceptExternalDrop && !canAcceptExternalDrop()) {
          notifyBlockedDrop?.();
          return;
        }
        const dropPoolId = activePoolIdRef.current;
        try {
          const extracted = await extractDataTransferEntries(e.dataTransfer, currentPath);
          stageExtractedDrop(extracted, currentPath, dropPoolId);
        } catch (err) {
          surfaceWorkspaceError('handleWindowDrop', err, 'Failed to read dropped files');
        }
      }
    };

    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);

    return () => {
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, [
    currentNav,
    currentPath,
    isSharePoolActive,
    canAcceptExternalDrop,
    notifyBlockedDrop,
    activePoolIdRef,
    stageExtractedDrop,
    surfaceWorkspaceError,
  ]);

  return {
    handleDropExternalToPath,
    handleDropExternalToRoot,
  };
}
