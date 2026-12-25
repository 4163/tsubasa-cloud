import type { DownloadItem, Event, IpcMain, IpcMainInvokeEvent, Shell, WebContents } from 'electron';
import type { DesktopDownloadItem, DesktopDownloadRequest } from '../shared/desktop.js';

const PROGRESS_INTERVAL_MS = 120;

interface Download {
  url: string;
  summary: DesktopDownloadItem;
  item?: DownloadItem;
  savePath?: string;
}

export function isDownloadRequest(value: unknown): value is DesktopDownloadRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<DesktopDownloadRequest>;
  if (
    typeof request.id !== 'string' ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(request.id) ||
    typeof request.filename !== 'string' ||
    !request.filename.trim()
  ) return false;

  if (request.kind === 'archive') {
    return typeof request.ticket === 'string' && /^[\w-]{32}$/.test(request.ticket);
  }
  return request.kind === 'file' &&
    typeof request.fileId === 'string' && /^[\w-]+$/.test(request.fileId) &&
    typeof request.poolId === 'number' && Number.isSafeInteger(request.poolId) && request.poolId > 0;
}

export function downloadUrl(serverUrl: string, request: DesktopDownloadRequest): string {
  const url = new URL(
    request.kind === 'file'
      ? `/api/files/${encodeURIComponent(request.fileId)}/download`
      : `/api/items/download/${encodeURIComponent(request.ticket)}`,
    serverUrl
  );
  if (request.kind === 'file') url.searchParams.set('poolId', String(request.poolId));
  url.searchParams.set('desktopDownloadId', request.id);
  return url.href;
}

export function attachDownloads(
  contents: WebContents,
  host: { serverUrl: string; rendererUrl: string },
  isMainWindowSender: (sender: WebContents) => boolean,
  ipcMain: IpcMain,
  shell: Shell
): () => void {
  const downloads = new Map<string, Download>();
  const { session } = contents;
  const rendererOrigin = new URL(host.rendererUrl).origin;
  const serverOrigin = new URL(host.serverUrl).origin;

  function authorized(event: IpcMainInvokeEvent) {
    return isMainWindowSender(event.sender) && event.sender === contents &&
      event.senderFrame === contents.mainFrame && new URL(event.senderFrame.url).origin === rendererOrigin;
  }

  function notify(download: Download) {
    if (!contents.isDestroyed()) contents.send('tsubasa:download-updated', download.summary);
  }

  function finish(download: Download, state: 'failed' | 'cancelled' | 'completed') {
    const { summary, item } = download;
    if (summary.state !== 'preparing' && summary.state !== 'progressing') return;
    if (item) {
      summary.receivedBytes = item.getReceivedBytes();
      summary.totalBytes = item.getTotalBytes();
      if (state === 'completed') download.savePath = item.getSavePath();
      download.item = undefined;
    }
    summary.state = state;
    if (state === 'failed') summary.error = 'Download failed';
    notify(download);
  }

  ipcMain.handle('tsubasa:download-start', (event, request: unknown) => {
    if (!authorized(event) || !isDownloadRequest(request) || downloads.has(request.id)) return false;
    const { id, filename } = request;
    const download: Download = {
      url: downloadUrl(host.serverUrl, request),
      summary: { id, filename, state: 'preparing', receivedBytes: 0, totalBytes: 0 },
    };
    downloads.set(id, download);
    try {
      contents.downloadURL(download.url);
      return true;
    } catch {
      downloads.delete(id);
      return false;
    }
  });

  ipcMain.handle('tsubasa:download-cancel', (event, id: unknown) => {
    if (!authorized(event) || typeof id !== 'string') return false;
    const download = downloads.get(id);
    if (!download || !['preparing', 'progressing'].includes(download.summary.state)) return false;
    const item = download.item;
    finish(download, 'cancelled');
    item?.cancel();
    return true;
  });

  ipcMain.handle('tsubasa:download-reveal', (event, id: unknown) => {
    if (!authorized(event) || typeof id !== 'string') return false;
    const savePath = downloads.get(id)?.savePath;
    if (!savePath) return false;
    shell.showItemInFolder(savePath);
    return true;
  });

  ipcMain.handle('tsubasa:download-dismiss', (event, id: unknown) => {
    if (!authorized(event) || typeof id !== 'string') return false;
    const download = downloads.get(id);
    if (!download || ['preparing', 'progressing'].includes(download.summary.state)) return false;
    return downloads.delete(id);
  });

  function pendingRequest(url: string) {
    const parsed = new URL(url);
    const id = parsed.searchParams.get('desktopDownloadId');
    if (!id || parsed.origin !== serverOrigin) return;
    const download = downloads.get(id);
    if (download?.url === url && download.summary.state === 'preparing') return download;
  }

  const filter = { urls: [`${serverOrigin}/api/files/*`, `${serverOrigin}/api/items/download/*`] };
  session.webRequest.onHeadersReceived(filter, (details, respond) => {
    const download = pendingRequest(details.url);
    if (download && details.statusCode !== 200) {
      finish(download, 'failed');
      respond({ cancel: true });
      return;
    }
    respond({});
  });
  session.webRequest.onErrorOccurred(filter, ({ url }) => {
    const download = pendingRequest(url);
    if (download) finish(download, 'failed');
  });

  function bindDownload(event: Event, item: DownloadItem, sender: WebContents) {
    if (sender !== contents || !isMainWindowSender(sender)) return;
    const url = item.getURL();
    const download = pendingRequest(url);
    const initiator = item.getInitiatorOrigin();
    if (
      !download || item.getURLChain().length !== 1 ||
      (initiator && initiator !== rendererOrigin) ||
      !item.getContentDisposition().startsWith('attachment;')
    ) {
      if (new URL(url).searchParams.has('desktopDownloadId')) event.preventDefault();
      if (download) finish(download, 'failed');
      return;
    }

    download.item = item;
    const { summary } = download;
    summary.state = 'progressing';
    summary.totalBytes = item.getTotalBytes();
    notify(download);

    let lastUpdate = performance.now();
    item.on('updated', (_event, state) => {
      if (download.item !== item) return;
      if (state === 'interrupted') {
        finish(download, 'failed');
        item.cancel();
        return;
      }
      const now = performance.now();
      if (now - lastUpdate < PROGRESS_INTERVAL_MS) return;
      lastUpdate = now;
      summary.receivedBytes = item.getReceivedBytes();
      summary.totalBytes = item.getTotalBytes();
      notify(download);
    });
    item.once('done', (_event, state) => {
      if (download.item === item) finish(download, state === 'interrupted' ? 'failed' : state);
    });
  }

  session.on('will-download', bindDownload);
  return () => {
    session.off('will-download', bindDownload);
    session.webRequest.onHeadersReceived(null);
    session.webRequest.onErrorOccurred(null);
    for (const action of ['start', 'cancel', 'reveal', 'dismiss']) {
      ipcMain.removeHandler(`tsubasa:download-${action}`);
    }
    for (const download of downloads.values()) {
      const item = download.item;
      download.item = undefined;
      item?.cancel();
    }
    downloads.clear();
  };
}
