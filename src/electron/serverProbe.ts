import path from 'node:path';
import { resolveDbPath } from '../server/paths.js';
import { getDefaultWebDevUrl } from '../server/ports.js';

interface HealthProbeResponse {
  service?: unknown;
  dbFingerprint?: unknown;
}

export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_HTML_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_VITE_DEV_URL = `${getDefaultWebDevUrl()}/`;

const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export type BackendProbeResult =
  | { status: 'attach'; serverUrl: string }
  | { status: 'occupied' }
  | { status: 'timeout' }
  | { status: 'free' };

export function resolveProbeTimeoutMs(override: number | undefined, fallback: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return fallback;
}

function classifyProbeFetchError(err: unknown): 'free' | 'timeout' | 'occupied' {
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  const codes: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) {
      continue;
    }
    seen.add(current);

    const record = current as {
      name?: unknown;
      code?: unknown;
      cause?: unknown;
      errors?: unknown;
    };

    if (record.name === 'TimeoutError' || record.name === 'AbortError') {
      return 'timeout';
    }

    if (typeof record.code === 'string') {
      if (TIMEOUT_ERROR_CODES.has(record.code)) {
        return 'timeout';
      }
      codes.push(record.code);
    }

    if (record.cause !== undefined) {
      queue.push(record.cause);
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        queue.push(nested);
      }
    }
  }

  if (codes.length > 0 && codes.every((code) => UNREACHABLE_ERROR_CODES.has(code))) {
    return 'free';
  }

  return 'occupied';
}

export function resolveHostDbPath(homeDir: string): string {
  const envDbPath = process.env.TSUBASA_DB_PATH?.trim();
  if (envDbPath) {
    return envDbPath === ':memory:' ? ':memory:' : path.resolve(envDbPath);
  }
  return resolveDbPath(homeDir);
}

export async function probeExistingBackend(
  port: number,
  expectedFingerprint: string,
  timeoutMs: number = DEFAULT_HEALTH_PROBE_TIMEOUT_MS
): Promise<BackendProbeResult> {
  const serverUrl = `http://127.0.0.1:${port}`;
  const effectiveTimeoutMs = resolveProbeTimeoutMs(timeoutMs, DEFAULT_HEALTH_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${serverUrl}/api/health`, {
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { status: 'occupied' };
    }
    try {
      const body = (await res.json()) as HealthProbeResponse;
      if (body.service === 'tsubasa-backend' && body.dbFingerprint === expectedFingerprint) {
        return { status: 'attach', serverUrl };
      }
    } catch (err) {
      if (classifyProbeFetchError(err) === 'timeout') {
        return { status: 'timeout' };
      }
    }
    return { status: 'occupied' };
  } catch (err) {
    return { status: classifyProbeFetchError(err) };
  }
}

async function isHtmlEndpointAvailable(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = res.headers.get('content-type') ?? '';
    const available = res.ok && contentType.toLowerCase().includes('text/html');
    await res.body?.cancel().catch(() => {});
    return available;
  } catch {
    return false;
  }
}

export async function resolveAttachedRendererUrl(
  serverUrl: string,
  options: {
    viteDevUrl?: string;
    probeTimeoutMs?: number;
  } = {}
): Promise<string> {
  const envRendererUrl = process.env.TSUBASA_RENDERER_URL?.trim();
  if (envRendererUrl) {
    return envRendererUrl;
  }

  const timeoutMs = resolveProbeTimeoutMs(options.probeTimeoutMs, DEFAULT_HTML_PROBE_TIMEOUT_MS);
  const staticRootUrl = `${serverUrl}/`;
  if (await isHtmlEndpointAvailable(staticRootUrl, timeoutMs)) {
    return staticRootUrl;
  }

  const viteDevUrl = options.viteDevUrl?.trim() || DEFAULT_VITE_DEV_URL;
  if (await isHtmlEndpointAvailable(viteDevUrl, timeoutMs)) {
    return viteDevUrl;
  }

  return staticRootUrl;
}
