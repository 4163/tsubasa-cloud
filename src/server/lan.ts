import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import {
  LAN_SESSION_COOKIE, LAN_SESSION_TTL_MS, PAIRING_CODE_TTL_MS,
  TSUBASA_ELECTRON_HEADER, type LanPairingCode, type LanStatus,
} from '../shared/lanAccess.js';
import { resolveLanAccessPath } from './paths.js';
import { DEFAULT_WEB_DEV_PORT } from './ports.js';

declare module 'hono' {
  interface ContextVariableMap {
    lanAccess: LanAccess;
    uploadInstanceId?: string;
  }
}

function incoming(c: Context): IncomingMessage | undefined {
  return c.env?.incoming;
}

function peerAddress(c: Context): string {
  return incoming(c)?.socket?.remoteAddress?.replace(/^::ffff:/i, '') ?? '';
}

export function isRemoteRequest(c: Context): boolean {
  if (incoming(c) === undefined) return false;
  const address = peerAddress(c);
  return address !== '::1' && !(isIPv4(address) && address.startsWith('127.'));
}

export function acceptsOrigin(c: Context): boolean {
  const url = new URL(c.req.url);
  const socket = incoming(c)?.socket;
  const remote = isRemoteRequest(c);
  if (incoming(c) !== undefined) {
    if (!peerAddress(c)) return false;
    const host = url.hostname;
    if (remote ? host !== socket?.localAddress?.replace(/^::ffff:/i, '')
      : !['127.0.0.1', 'localhost', '[::1]'].includes(host)) return false;
    if (socket?.localPort && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) !== socket.localPort) return false;
  }
  const origin = c.req.header('Origin');
  if (origin === undefined) {
    return c.req.header('Sec-Fetch-Site') !== 'cross-site' ||
      (c.req.method === 'GET' && (c.req.path === '/api/auth/callback' || c.req.path === '/' || c.req.path === '/index.html'));
  }
  return origin === url.origin || (!remote && (
    origin === `http://localhost:${DEFAULT_WEB_DEV_PORT}` ||
    origin === `http://127.0.0.1:${DEFAULT_WEB_DEV_PORT}`
  ));
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function lanAccess(c: Context): LanAccess {
  return c.get('lanAccess');
}

export interface LanListener {
  port: number;
  close(): void;
}

export class LanAccess {
  private listener: LanListener | null = null;
  private pairing: { code: string; expiresAt: number } | null = null;
  private readonly sessions = new Map<string, number>();
  private readonly desktops = new Map<string, boolean>();
  private failures: { ip: string; at: number }[] = [];
  private pending = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly listen?: () => Promise<LanListener>,
    private readonly configPath = resolveLanAccessPath(),
  ) {}

  get enabled(): boolean {
    return this.listener !== null;
  }

  get available(): boolean {
    return Boolean(this.listen) && !this.stopped;
  }

  private addresses(): string[] {
    if (!this.listener) return [];
    const port = this.listener.port;
    return Object.values(networkInterfaces()).flatMap((entries) =>
      (entries ?? []).filter((item) => item.family === 'IPv4' && !item.internal)
        .map((item) => `http://${item.address}:${port}`));
  }

  status(c: Context): LanStatus {
    const isLoopback = !isRemoteRequest(c);
    this.pruneSessions();
    return {
      enabled: this.enabled,
      lanAvailable: this.available,
      port: isLoopback && this.listener ? this.listener.port : null,
      isLoopback,
      paired: isLoopback || Boolean(this.session(c)),
      addresses: isLoopback ? this.addresses() : [],
      sessionCount: isLoopback ? this.sessions.size : 0,
    };
  }

  async restore(): Promise<void> {
    if (!this.listen) return;
    try {
      if (JSON.parse(fs.readFileSync(this.configPath, 'utf8'))?.enabled !== true) return;
    } catch {
      return;
    }
    await this.configure(true, async () => {}, false);
  }

  configure(enabled: boolean, release: () => Promise<void>, persist = true): Promise<void> {
    const run = this.pending.then(async () => {
      if (this.stopped || (enabled && !this.listen)) throw new Error('LAN unavailable');
      const opened = enabled && !this.listener ? await this.listen?.() : undefined;
      try {
        if (this.stopped) throw new Error('Server closing');
        if (persist) {
          fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
          const tmp = this.configPath + '.' + randomUUID() + '.tmp';
          try {
            fs.writeFileSync(tmp, JSON.stringify({ enabled }), { flag: 'wx', mode: 0o600 });
            fs.renameSync(tmp, this.configPath);
          } finally {
            fs.rmSync(tmp, { force: true });
          }
        }
      } catch (err) {
        opened?.close();
        throw err;
      }
      if (opened) this.listener = opened;
      if (!enabled) {
        this.listener?.close();
        this.listener = null;
        this.revoke();
        await release();
      }
    });
    this.pending = run.catch(() => {});
    return run;
  }

  stop(): void {
    this.stopped = true;
    this.listener?.close();
    this.listener = null;
    this.revoke();
    this.desktops.clear();
  }

  issueCode(): LanPairingCode {
    const code = randomInt(100_000_000).toString().padStart(8, '0');
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    this.pairing = { code, expiresAt };
    return { code, expiresAt, links: this.addresses().map((url) => url + '/#pair=' + code) };
  }

  pair(c: Context, code: unknown) {
    const now = Date.now();
    const ip = peerAddress(c);
    this.failures = this.failures.filter((entry) => entry.at + PAIRING_CODE_TTL_MS > now);
    const local = this.failures.filter((entry) => entry.ip === ip);
    const blocked = this.failures.length >= 30 ? this.failures[0] : local.length >= 5 ? local[0] : null;
    if (blocked) return { retryAfter: Math.ceil((blocked.at + PAIRING_CODE_TTL_MS - now) / 1000) };
    if (!this.enabled || !this.pairing || this.pairing.expiresAt <= now || this.pairing.code !== code) {
      this.failures.push({ ip, at: now });
      return null;
    }
    this.pairing = null;
    this.pruneSessions();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + LAN_SESSION_TTL_MS;
    this.sessions.set(tokenHash(token), expiresAt);
    return { token, expiresAt };
  }

  private pruneSessions(): void {
    for (const [key, expiresAt] of this.sessions) {
      if (expiresAt <= Date.now()) this.sessions.delete(key);
    }
  }

  session(c: Context): string | undefined {
    const token = getCookie(c, LAN_SESSION_COOKIE);
    if (!token || !this.enabled) return;
    const key = tokenHash(token);
    if ((this.sessions.get(key) ?? 0) > Date.now()) return key;
  }

  logout(key: string): void {
    this.sessions.delete(key);
  }

  revoke(): void {
    this.pairing = null;
    this.sessions.clear();
  }

  createDesktop(visible: boolean): string {
    const proof = randomBytes(32).toString('base64url');
    this.desktops.set(tokenHash(proof), visible);
    return proof;
  }

  desktop(c: Context, allowHidden = false): string | undefined {
    const proof = c.req.header(TSUBASA_ELECTRON_HEADER);
    if (!proof || isRemoteRequest(c)) return;
    const key = tokenHash(proof);
    if (allowHidden ? this.desktops.has(key) : this.desktops.get(key)) return key;
  }

  setDesktopVisibility(key: string, visible: boolean | null): void {
    if (visible === null) this.desktops.delete(key);
    else this.desktops.set(key, visible);
  }
}
