import { useCallback, useEffect, useRef, useState } from 'react';
import { isActiveDesktopDownload, type DesktopDownloadItem, type DesktopDownloadRequest } from '../../../shared/desktop.js';
import { client } from '../../api.js';
import { extractErrorMessage, readResponseError } from '../../utils/workspaceHelpers.js';

type ArchiveItems = Array<{ kind: 'file' | 'folder'; id: string }>;
type DownloadSource = { poolId: number; filename: string } & (
  | { kind: 'file'; fileId: string }
  | { kind: 'archive'; items: ArchiveItems }
);

interface Attempt {
  source: DownloadSource;
  item: DesktopDownloadItem;
  preparing?: AbortController;
  registered?: boolean;
}

export async function prepareArchiveDownload(items: ArchiveItems, poolId: number, signal?: AbortSignal) {
  const res = await client.api.items.download.$post({ json: { items, poolId } }, { init: { signal } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Failed to prepare download'));
  const data = await res.json();
  if (!data?.ticket) throw new Error('Failed to prepare download');
  return data;
}

export function useElectronDownloads(
  surfaceWorkspaceError: (context: string, err: unknown, fallback: string) => void
) {
  const bridge = !__DEMO_MODE__ && window.tsubasaDesktop?.isElectron === true
    ? window.tsubasaDesktop
    : undefined;
  const attempts = useRef(new Map<string, Attempt>());
  const [downloads, setDownloads] = useState<DesktopDownloadItem[]>([]);

  const publish = useCallback(() => {
    setDownloads(Array.from(attempts.current.values(), (attempt) => attempt.item));
  }, []);

  const update = useCallback((item: DesktopDownloadItem, registered = false) => {
    const attempt = attempts.current.get(item.id);
    if (!attempt || !isActiveDesktopDownload(attempt.item)) return;
    attempt.registered = registered;
    attempt.item = item;
    publish();
  }, [publish]);

  useEffect(() => {
    if (!bridge) return;
    const active = attempts.current;
    const unsubscribe = bridge.onDownloadUpdated((item) => update(item, true));
    return () => {
      unsubscribe();
      for (const attempt of active.values()) attempt.preparing?.abort();
      active.clear();
    };
  }, [bridge, update]);

  const start = useCallback(async (source: DownloadSource) => {
    if (!bridge) return;
    const id = crypto.randomUUID();
    const attempt: Attempt = {
      source,
      item: { id, filename: source.filename, state: 'preparing', receivedBytes: 0, totalBytes: 0 },
    };
    attempts.current.set(id, attempt);
    publish();

    try {
      let request: DesktopDownloadRequest;
      if (source.kind === 'archive') {
        const controller = new AbortController();
        attempt.preparing = controller;
        const data = await prepareArchiveDownload(source.items, source.poolId, controller.signal);
        if (controller.signal.aborted) return;
        const filename = data.filename || source.filename;
        attempt.source = { ...source, filename };
        attempt.item = { ...attempt.item, filename };
        publish();
        request = { id, kind: 'archive', filename, ticket: data.ticket };
      } else {
        request = { id, ...source };
      }
      attempt.preparing = undefined;
      if (!await bridge.startDownload(request)) throw new Error('Failed to start download');
    } catch (err) {
      attempt.preparing = undefined;
      update({ ...attempt.item, state: 'failed', error: extractErrorMessage(err, 'Download failed') });
    }
  }, [bridge, publish, update]);

  const controlDownload = useCallback(async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    const attempt = attempts.current.get(id);
    if (!bridge || !attempt || !isActiveDesktopDownload(attempt.item)) return;
    if (action === 'pause' && attempt.item.state !== 'progressing') return;
    if (action === 'resume' && attempt.item.state !== 'paused' && attempt.item.state !== 'interrupted') return;
    if (attempt.preparing) {
      attempt.preparing.abort();
      update({ ...attempt.item, state: 'cancelled' });
      return;
    }
    const method = `${action}Download` as const;
    const message = `Failed to ${action} download`;
    try {
      if (!await bridge[method](id)) throw new Error(message);
    } catch (err) {
      if (attempts.current.get(id) === attempt && isActiveDesktopDownload(attempt.item)) {
        surfaceWorkspaceError(method, err, message);
      }
    }
  }, [bridge, update, surfaceWorkspaceError]);

  const pauseDownload = useCallback((id: string) => void controlDownload(id, 'pause'), [controlDownload]);
  const resumeDownload = useCallback((id: string) => void controlDownload(id, 'resume'), [controlDownload]);
  const cancelDownload = useCallback((id: string) => void controlDownload(id, 'cancel'), [controlDownload]);

  const dismissDownloads = useCallback((ids: string[]) => {
    if (!bridge) return;
    for (const id of ids) {
      const attempt = attempts.current.get(id);
      if (!attempt || isActiveDesktopDownload(attempt.item)) continue;
      attempts.current.delete(id);
      if (!attempt.registered) continue;
      void bridge.dismissDownload(id).then((ok) => {
        if (!ok) throw new Error('Failed to dismiss download');
      }).catch((err) => {
        surfaceWorkspaceError('dismissDownload', err, 'Failed to dismiss download');
      });
    }
    publish();
  }, [bridge, publish, surfaceWorkspaceError]);

  const dismissDownload = useCallback((id: string) => dismissDownloads([id]), [dismissDownloads]);
  const clearFinishedDownloads = useCallback(() => {
    dismissDownloads(Array.from(attempts.current.keys()));
  }, [dismissDownloads]);

  const retryDownload = useCallback((id: string) => {
    const attempt = attempts.current.get(id);
    if (!attempt || (attempt.item.state !== 'failed' && attempt.item.state !== 'cancelled')) return;
    dismissDownload(id);
    void start(attempt.source);
  }, [dismissDownload, start]);

  const revealDownload = useCallback((id: string) => {
    if (!bridge || attempts.current.get(id)?.item.state !== 'completed') return;
    void bridge.revealDownload(id).then((ok) => {
      if (!ok) throw new Error('Download is unavailable');
    }).catch((err) => {
      surfaceWorkspaceError('revealDownload', err, 'Failed to show download in folder');
    });
  }, [bridge, surfaceWorkspaceError]);

  return {
    startDesktopDownload: bridge ? start : undefined,
    downloads,
    hasActiveDownloads: downloads.some(isActiveDesktopDownload),
    pauseDownload,
    resumeDownload,
    clearFinishedDownloads,
    cancelDownload,
    dismissDownload,
    retryDownload,
    revealDownload,
  };
}
