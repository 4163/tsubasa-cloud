export type LeaseTier = 'electron' | 'desktop-web' | 'mobile';
export type InstanceOwnerKind = 'electron' | 'browser';
export type LanFrontend = 'dev' | 'static' | 'none';
export type DesktopControlEvent =
  | { type: 'open-lan-window' }
  | { type: 'lan-status'; enabled: boolean; lanAvailable: boolean };

export interface LanWindowResult {
  opened: boolean;
}

export const LAN_CONTROL_PATH = '/lan';

export function isLanControlPath(pathname: string): boolean {
  return pathname === LAN_CONTROL_PATH || pathname === LAN_CONTROL_PATH + '/';
}

export function buildLanControlUrl(baseUrl: string): string {
  return new URL(LAN_CONTROL_PATH, baseUrl).href;
}

export function isLanControlUrl(url: string): boolean {
  try {
    return isLanControlPath(new URL(url).pathname);
  } catch {
    return false;
  }
}

export const TSUBASA_INSTANCE_HEADER = 'x-tsubasa-instance-id';
export const TSUBASA_ELECTRON_HEADER = 'x-tsubasa-electron-proof';
export const TSUBASA_ELECTRON_BOOTSTRAP_HEADER = 'sec-tsubasa-electron';
export const LAN_SESSION_COOKIE = 'tsubasa_lan_session';
export const MAX_OAUTH_IMPORT_BYTES = 64 * 1024;
export const INSTANCE_LEASE_TTL_MS = 15_000;
export const INSTANCE_HEARTBEAT_MS = 5_000;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const LAN_SESSION_TTL_MS = 24 * 60 * 60_000;

export interface LanStatus {
  enabled: boolean;
  lanAvailable: boolean;
  port: number | null;
  isLoopback: boolean;
  paired: boolean;
  addresses: string[];
  sessionCount: number;
}

export interface LanPairingCode {
  code: string;
  expiresAt: number;
  links: string[];
}

export interface LanPairResult {
  paired: true;
  expiresAt: number;
}

export type LanErrorCode =
  | 'VALIDATION_ERROR' | 'INVALID_OAUTH_STATE'
  | 'PAIRING_REQUIRED' | 'INVALID_PAIRING_CODE'
  | 'LAN_ACCESS_DISABLED' | 'LOOPBACK_ONLY' | 'OAUTH_DESKTOP_ONLY'
  | 'ORIGIN_DENIED' | 'INVALID_ELECTRON_PROOF'
  | 'INSTANCE_NOT_ACTIVE' | 'INSTANCE_CONFLICT'
  | 'PAYLOAD_TOO_LARGE' | 'PAIRING_RATE_LIMITED'
  | 'LAN_BIND_FAILED' | 'LAN_FRONTEND_UNAVAILABLE';
