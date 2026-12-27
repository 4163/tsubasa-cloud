import http from 'node:http';
import type { WebContents } from 'electron';
import {
  TSUBASA_ELECTRON_BOOTSTRAP_HEADER,
  TSUBASA_ELECTRON_HEADER,
  type DesktopControlEvent,
  type LanStatus,
} from '../shared/lanAccess.js';

const DEFAULT_RECONNECT_BASE_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 2_000;

function isLoopbackHttpUrl(target: URL): boolean {
  return target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
}

function parseControlEvent(raw: string): DesktopControlEvent | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.type === 'open-lan-window') {
      return { type: 'open-lan-window' };
    }
    if (
      parsed.type === 'lan-status' &&
      typeof parsed.enabled === 'boolean' &&
      typeof parsed.lanAvailable === 'boolean'
    ) {
      return {
        type: 'lan-status',
        enabled: parsed.enabled,
        lanAvailable: parsed.lanAvailable,
      };
    }
  } catch {
  }
  return null;
}

export interface DesktopEventSubscriptionOptions {
  onReady?: () => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export function requestDesktopApi<T>(serverUrl: string, pathname: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const target = new URL(pathname, serverUrl);
    if (!isLoopbackHttpUrl(target)) {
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
  let closed = false;
  const activeSubscriptions = new Set<() => void>();

  return {
    attach(contents: WebContents, rendererUrl: string): () => void {
      const origins = new Set([serverUrl, rendererUrl].map((value) => new URL(value)).filter(isLoopbackHttpUrl).map((url) => url.origin));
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
    subscribe(
      onEvent: (event: DesktopControlEvent) => void,
      options: DesktopEventSubscriptionOptions = {}
    ): () => void {
      const target = new URL('/api/lan/desktop-session/events', serverUrl);
      if (!isLoopbackHttpUrl(target)) {
        throw new Error('Desktop API requires loopback HTTP');
      }
      const reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
      const reconnectMaxMs = Math.max(reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
      let unsubscribed = false;
      let activeReq: http.ClientRequest | null = null;
      let activeRes: http.IncomingMessage | null = null;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let backoffMs = reconnectBaseMs;

      const clearTimer = () => {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      };

      const stop = () => {
        if (unsubscribed) return;
        unsubscribed = true;
        clearTimer();
        activeSubscriptions.delete(stop);
        const res = activeRes;
        activeRes = null;
        const req = activeReq;
        activeReq = null;
        res?.destroy();
        req?.destroy();
      };

      const scheduleReconnect = () => {
        if (closed || unsubscribed || reconnectTimer) return;
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, reconnectMaxMs);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
        reconnectTimer.unref?.();
      };

      const connect = () => {
        if (closed || unsubscribed) return;
        const req = http.request(
          target,
          {
            method: 'GET',
            headers: {
              ...headers,
              Accept: 'text/event-stream',
            },
          },
          (res) => {
            if (closed || unsubscribed || activeReq !== req) {
              res.destroy();
              return;
            }
            if (res.statusCode === 403) {
              res.resume();
              stop();
              return;
            }
            if (res.statusCode !== 200) {
              res.resume();
              activeReq = null;
              scheduleReconnect();
              return;
            }

            activeRes = res;
            backoffMs = reconnectBaseMs;
            let buffer = '';
            let eventName = 'message';
            let dataLines: string[] = [];

            const dispatch = () => {
              if (dataLines.length === 0) {
                eventName = 'message';
                return;
              }
              const payload = dataLines.join('\n');
              const currentEvent = eventName;
              eventName = 'message';
              dataLines = [];
              if (closed || unsubscribed) return;
              if (currentEvent === 'ready') {
                try {
                  options.onReady?.();
                } catch (err) {
                  console.error('Desktop control ready handler failed:', err);
                }
                return;
              }
              if (currentEvent !== 'message') return;
              const event = parseControlEvent(payload);
              if (!event) return;
              try {
                onEvent(event);
              } catch (err) {
                console.error('Desktop control event handler failed:', err);
              }
            };

            const processLine = (rawLine: string) => {
              const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
              if (line === '') {
                dispatch();
                return;
              }
              if (line.startsWith(':')) return;
              if (line.startsWith('event:')) {
                eventName = line.slice('event:'.length).trim();
                return;
              }
              if (line.startsWith('data:')) {
                dataLines.push(line.slice('data:'.length).trimStart());
              }
            };

            res.setEncoding('utf8');
            res.on('data', (chunk: string) => {
              buffer += chunk;
              let newlineIndex = buffer.indexOf('\n');
              while (newlineIndex !== -1) {
                processLine(buffer.slice(0, newlineIndex));
                buffer = buffer.slice(newlineIndex + 1);
                newlineIndex = buffer.indexOf('\n');
              }
            });

            const onDisconnect = () => {
              if (activeRes === res) activeRes = null;
              if (activeReq === req) activeReq = null;
              scheduleReconnect();
            };

            res.once('end', onDisconnect);
            res.once('close', onDisconnect);
            res.once('error', onDisconnect);
          }
        );

        activeReq = req;
        req.once('error', () => {
          if (activeReq === req) activeReq = null;
          scheduleReconnect();
        });
        req.end();
      };

      activeSubscriptions.add(stop);
      if (!closed) {
        connect();
      }
      return stop;
    },
    setVisible(visible: boolean): Promise<void> {
      const next = pending.catch(() => {}).then(async () => {
        await requestDesktopApi(serverUrl, '/api/lan/desktop-session', 'PATCH', { visible }, headers);
      });
      pending = next;
      return next;
    },
    async close(): Promise<void> {
      closed = true;
      for (const stop of Array.from(activeSubscriptions)) {
        stop();
      }
      await pending.catch(() => {});
      await requestDesktopApi(serverUrl, '/api/lan/desktop-session', 'DELETE', undefined, headers);
    },
    status: () => requestDesktopApi<LanStatus>(serverUrl, '/api/lan/status'),
    configure: (enabled: boolean) => requestDesktopApi<LanStatus>(serverUrl, '/api/lan/config', 'POST', { enabled }),
  };
}
