import http from 'node:http';
import type { WebContents } from 'electron';
import { TSUBASA_ELECTRON_BOOTSTRAP_HEADER, TSUBASA_ELECTRON_HEADER, type LanStatus } from '../shared/lanAccess.js';

export function requestDesktopApi<T>(serverUrl: string, pathname: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, serverUrl);
    if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
      reject(new Error('Desktop API requires loopback HTTP'));
      return;
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(target, {
      method,
      headers: { ...headers, ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }) },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) res.destroy(new Error('Desktop API response too large'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`Desktop API returned HTTP ${res.statusCode}`)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T); }
        catch (err) { reject(err); }
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error('Desktop API timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

export async function createDesktopSession(serverUrl: string) {
  const { proof } = await requestDesktopApi<{ proof: string }>(serverUrl, '/api/lan/desktop-session', 'POST', { visible: false }, { [TSUBASA_ELECTRON_BOOTSTRAP_HEADER]: '1' });
  if (typeof proof !== 'string' || !proof) throw new Error('Desktop enrollment failed');
  const headers = { [TSUBASA_ELECTRON_HEADER]: proof };
  let pending: Promise<unknown> = Promise.resolve();
  return {
    attach(contents: WebContents, rendererUrl: string): () => void {
      const origins = new Set([serverUrl, rendererUrl].map((value) => new URL(value)).filter((url) =>
        url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      ).map((url) => url.origin));
      contents.session.webRequest.onBeforeSendHeaders((details, respond) => {
        const requestHeaders = { ...details.requestHeaders };
        for (const key of Object.keys(requestHeaders)) {
          if (key.toLowerCase() === TSUBASA_ELECTRON_HEADER) delete requestHeaders[key];
        }
        const url = new URL(details.url);
        if (details.webContentsId === contents.id && origins.has(url.origin) && url.pathname.startsWith('/api/instance/')) {
          requestHeaders[TSUBASA_ELECTRON_HEADER] = proof;
        }
        respond({ requestHeaders });
      });
      return () => contents.session.webRequest.onBeforeSendHeaders(null);
    },
    setVisible(visible: boolean): Promise<void> {
      const next = pending.catch(() => {}).then(async () => {
        await requestDesktopApi(serverUrl, '/api/lan/desktop-session', 'PATCH', { visible }, headers);
      });
      pending = next;
      return next;
    },
    async close(): Promise<void> {
      await pending.catch(() => {});
      await requestDesktopApi(serverUrl, '/api/lan/desktop-session', 'DELETE', undefined, headers);
    },
    status: () => requestDesktopApi<LanStatus>(serverUrl, '/api/lan/status'),
    configure: (enabled: boolean) => requestDesktopApi<LanStatus>(serverUrl, '/api/lan/config', 'POST', { enabled }),
  };
}
