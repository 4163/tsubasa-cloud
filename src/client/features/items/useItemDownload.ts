import { useCallback, useRef, useState } from 'react';
import { client, recordDemoDownload, runDemoBatchDownload } from '../../api.js';
import type { ClientFileRecord, ClientFolder } from '../../types.js';
import { readResponseError } from '../../utils/workspaceHelpers.js';

function triggerNativeDownload(url: string, filename?: string): void {
  const win = window.open(url, '_blank');
  if (!win) {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename || '';
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}

export interface UseItemDownloadOptions {
  activePoolIdRef: React.RefObject<number>;
  filesRef: React.RefObject<ClientFileRecord[]>;
  foldersRef: React.RefObject<ClientFolder[]>;
  currentNavRef: React.RefObject<'files' | 'trash'>;
  selectedIds: Set<string>;
  setWorkspaceError: React.Dispatch<React.SetStateAction<string | null>>;
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void;
}

export function useItemDownload({
  activePoolIdRef,
  filesRef,
  foldersRef,
  currentNavRef,
  selectedIds,
  setWorkspaceError,
  surfaceWorkspaceError,
}: UseItemDownloadOptions) {
  const [isPreparingDownload, setIsPreparingDownload] = useState(false);
  const preparingDownloadRef = useRef(false);

  const handleDownload = useCallback((file: ClientFileRecord) => {
    if (__DEMO_MODE__) {
      const placeholderLines = [
        'Tsubasa~ Cloud live demo placeholder file',
        `Name: ${file.name}`,
        `Path: ${file.virtualPath}`,
        `Recorded size: ${file.sizeBytes} bytes`,
        'No real file bytes are stored in this browser demo.',
      ];
      const blob = new Blob([placeholderLines.join('\n') + '\n'], {
        type: 'text/plain;charset=utf-8',
      });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = file.name || 'demo-file.txt';
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(blobUrl);
      void recordDemoDownload(file.id);
      return;
    }

    const url = `/api/files/${encodeURIComponent(file.id)}/download`;
    triggerNativeDownload(url, file.name);
  }, []);

  const requestArchiveDownload = useCallback(
    async (items: Array<{ kind: 'file' | 'folder'; id: string }>) => {
      if (items.length === 0 || preparingDownloadRef.current) return;
      preparingDownloadRef.current = true;
      setIsPreparingDownload(true);
      setWorkspaceError(null);
      const poolId = activePoolIdRef.current;

      try {
        if (__DEMO_MODE__) {
          const result = await runDemoBatchDownload(poolId, items);
          if (!result.ok) {
            surfaceWorkspaceError('downloadArchive', result.error, 'Failed to prepare download');
          }
          return;
        }

        const res = await client.api.items.download.$post({
          json: { items, poolId },
        });
        if (!res.ok) {
          const msg = await readResponseError(res, 'Failed to prepare download');
          surfaceWorkspaceError('downloadArchive', msg, 'Failed to prepare download');
          return;
        }

        const data = (await res.json()) as { ticket?: string; filename?: string };
        if (!data?.ticket) {
          surfaceWorkspaceError('downloadArchive', null, 'Failed to prepare download');
          return;
        }

        const url = `/api/items/download/${encodeURIComponent(data.ticket)}`;
        triggerNativeDownload(url, data.filename);
      } catch (err) {
        surfaceWorkspaceError('downloadArchive', err, 'Failed to prepare download');
      } finally {
        preparingDownloadRef.current = false;
        setIsPreparingDownload(false);
      }
    },
    [activePoolIdRef, setWorkspaceError, surfaceWorkspaceError]
  );

  const handleDownloadFolder = useCallback(
    (folder: ClientFolder) => {
      void requestArchiveDownload([{ kind: 'folder', id: folder.id }]);
    },
    [requestArchiveDownload]
  );

  const handleDownloadSelected = useCallback(() => {
    if (currentNavRef.current === 'trash') return;
    const idsToDownload = new Set(Array.from(selectedIds).filter((id) => id !== '__parent__'));
    if (idsToDownload.size === 0) return;

    const selectedFolders = foldersRef.current.filter((f) => idsToDownload.has(f.id));
    const selectedFilesList = filesRef.current.filter((f) => !f.isTrashed && idsToDownload.has(f.id));

    if (selectedFolders.length === 0 && selectedFilesList.length === 1) {
      handleDownload(selectedFilesList[0]);
      return;
    }

    const items: Array<{ kind: 'file' | 'folder'; id: string }> = [
      ...selectedFolders.map((f) => ({ kind: 'folder' as const, id: f.id })),
      ...selectedFilesList.map((f) => ({ kind: 'file' as const, id: f.id })),
    ];
    if (items.length > 0) {
      void requestArchiveDownload(items);
    }
  }, [currentNavRef, selectedIds, foldersRef, filesRef, handleDownload, requestArchiveDownload]);

  return {
    isPreparingDownload,
    handleDownload,
    handleDownloadFolder,
    handleDownloadSelected,
  };
}
