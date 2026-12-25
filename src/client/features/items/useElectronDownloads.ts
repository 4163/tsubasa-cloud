import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopDownloadItem, DesktopDownloadRequest } from '../../../shared/desktop.js';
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
}

export async function prepareArchiveDownload(items: ArchiveItems, poolId: number, signal?: AbortSignal) {
  const res = await client.api.items.download.$post({ json: { items, poolId } }, { init: { signal } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Failed to prepare download'));
  const data = await res.json();
  if (!data?.ticket) throw new Error('Failed to prepare download');
  return data;
}

function isActive(item: DesktopDownloadItem) {
  return item.state === 'preparing' || item.state === 'progressing';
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

  const update = useCallback((item: DesktopDownloadItem) => {
    const attempt = attempts.current.get(item.id);
    if (!attempt || !isActive(attempt.item)) return;
    attempt.item = item;
    publish();
  }, [publish]);

  useEffect(() => {
    if (!bridge) return;
    const unsubscribe = bridge.onDownloadUpdated(update);
    const active = attempts.current;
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

  const cancelDownload = useCallback((id: string) => {
    const attempt = attempts.current.get(id);
    if (!bridge || !attempt || !isActive(attempt.item)) return;
    if (attempt.preparing) {
      attempt.preparing.abort();
      update({ ...attempt.item, state: 'cancelled' });
      return;
    }
    void bridge.cancelDownload(id).catch((err) => {
      surfaceWorkspaceError('cancelDownload', err, 'Failed to cancel download');
    });
  }, [bridge, update, surfaceWorkspaceError]);

  const dismissDownload = useCallback((id: string) => {
    const attempt = attempts.current.get(id);
    if (!bridge || !attempt || isActive(attempt.item)) return;
    attempts.current.delete(id);
    publish();
    void bridge.dismissDownload(id).catch((err) => {
      surfaceWorkspaceError('dismissDownload', err, 'Failed to dismiss download');
    });
  }, [bridge, publish, surfaceWorkspaceError]);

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
    hasActiveDownloads: downloads.some(isActive),
    cancelDownload,
    dismissDownload,
    retryDownload,
    revealDownload,
  };
}
