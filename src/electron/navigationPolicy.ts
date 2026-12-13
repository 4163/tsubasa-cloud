import { shell, type WebContents } from 'electron';

export function tryParseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function isHttpProtocol(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

export function isDownloadApiPath(pathname: string): boolean {
  return (
    /^\/api\/files\/[^/]+\/download(?:\/|$)/.test(pathname) ||
    /^\/api\/items\/download\/[^/]+(?:\/|$)/.test(pathname)
  );
}

function openExternalSafely(url: string): void {
  void shell.openExternal(url).catch((err: unknown) => {
    console.warn(
      'Failed to open external URL:',
      err instanceof Error ? err.message : String(err)
    );
  });
}

export function attachNavigationPolicy(
  webContents: WebContents,
  urls: { rendererUrl: string; serverUrl: string }
): void {
  const allowedOrigins = new Set<string>();
  const rendererOrigin = tryParseUrl(urls.rendererUrl)?.origin;
  const serverOrigin = tryParseUrl(urls.serverUrl)?.origin;
  if (rendererOrigin) allowedOrigins.add(rendererOrigin);
  if (serverOrigin) allowedOrigins.add(serverOrigin);

  webContents.setWindowOpenHandler(({ url }) => {
    const parsed = tryParseUrl(url);
    if (parsed && isHttpProtocol(parsed)) {
      const isInternal = allowedOrigins.has(parsed.origin);
      if (isInternal && isDownloadApiPath(parsed.pathname)) {
        return { action: 'deny' };
      }
      if (!isInternal) {
        openExternalSafely(url);
      }
    }
    return { action: 'deny' };
  });

  webContents.on('will-navigate', (event, url) => {
    const parsed = tryParseUrl(url);
    if (parsed && isHttpProtocol(parsed) && !allowedOrigins.has(parsed.origin)) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });
}
