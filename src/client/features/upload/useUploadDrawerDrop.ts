import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { countExternalDragItems, extractDataTransferEntries } from '../../utils/dataTransfer.js';
import { markDropHandled } from '../../utils/virtualPath.js';
import type { UploadSessionController } from './useUploadSession.js';

export function useUploadDrawerDrop(session: UploadSessionController) {
  const latest = useRef(session);
  latest.current = session;
  const [hoverCount, setHoverCount] = useState<number | null | undefined>(undefined);
  const [pendingCount, setPendingCount] = useState(0);
  const [readingCount, setReadingCount] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<{ path: string; sequence: number } | null>(null);
  const pending = useRef(0);
  const depth = useRef(0);
  const generation = useRef(0);
  const sequence = useRef(0);
  const serial = useRef<Promise<void>>(Promise.resolve());

  const clearHover = useCallback(() => {
    depth.current = 0;
    setHoverCount(undefined);
  }, []);

  const cancelPending = useCallback(() => {
    generation.current += 1;
    pending.current = 0;
    serial.current = Promise.resolve();
    setPendingCount(0);
    clearHover();
  }, [clearHover]);

  useEffect(() => {
    const leave = (event: globalThis.DragEvent) => {
      if (event.clientX <= 0 || event.clientY <= 0 ||
          event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) clearHover();
    };
    window.addEventListener('dragend', clearHover);
    window.addEventListener('drop', clearHover);
    window.addEventListener('dragleave', leave);
    return () => {
      generation.current += 1;
      window.removeEventListener('dragend', clearHover);
      window.removeEventListener('drop', clearHover);
      window.removeEventListener('dragleave', leave);
    };
  }, [clearHover]);

  const onDragOver = (event: DragEvent<HTMLDialogElement>) => {
    const count = countExternalDragItems(event.dataTransfer);
    if (count === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const allowed = latest.current.captureDropContext() !== null;
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
    setHoverCount(allowed ? count : undefined);
  };

  const onDragEnter = (event: DragEvent<HTMLDialogElement>) => {
    if (countExternalDragItems(event.dataTransfer) === 0) return;
    depth.current += 1;
    onDragOver(event);
  };

  const onDragLeave = (event: DragEvent<HTMLDialogElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (event.relatedTarget || depth.current === 0) clearHover();
  };

  const onDrop = (event: DragEvent<HTMLDialogElement>) => {
    const count = countExternalDragItems(event.dataTransfer);
    if (count === 0) return;
    event.preventDefault();
    event.stopPropagation();
    markDropHandled(event);
    clearHover();
    const context = latest.current.captureDropContext();
    if (!context) return;
    const token = generation.current;
    const extraction = extractDataTransferEntries(event.dataTransfer, context.targetPath)
      .then((data) => ({ data, error: null }), (reason: unknown) => ({ data: null, error: reason }));
    pending.current += 1;
    setReadingCount(count);
    setPendingCount(pending.current);
    setNotice(null);
    setError(null);
    serial.current = serial.current.then(async () => {
      const extracted = await extraction;
      if (token !== generation.current) return;
      try {
        const currentContext = latest.current.captureDropContext();
        if (!currentContext || currentContext.generation !== context.generation) return;
        if (!extracted.data) throw extracted.error;
        const previousPaths = new Set(latest.current.draftQueue.normalizedItems.map((item) => item.virtualPath));
        const previousFolders = new Set(latest.current.draft?.stagedEmptyFolders ?? []);
        const result = latest.current.appendDroppedUpload(extracted.data, context);
        if (result.status === 'stale' || result.status === 'blocked') return;
        setError(null);
        const skipped = result.duplicateFileCount + result.conflictingPaths.length;
        setNotice(skipped > 0 ? `${skipped} already staged, ${result.conflictingPaths.length > 0 ? 'kept originals' : 'skipped'}` : null);
        if (result.status === 'appended') {
          const path = extracted.data.files.find((item) => !previousPaths.has(item.virtualPath))?.virtualPath ??
            extracted.data.emptyFolders.find((folder) => !previousFolders.has(folder));
          if (path) setScrollTarget({ path, sequence: ++sequence.current });
        }
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Failed to read dropped items');
      } finally {
        if (token === generation.current) {
          pending.current -= 1;
          setPendingCount(pending.current);
        }
      }
    });
  };

  return {
    hoverCount, readingCount, isExtracting: pendingCount > 0, notice, error, scrollTarget,
    isBusy: () => pending.current > 0,
    cancelPending,
    dragProps: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}
