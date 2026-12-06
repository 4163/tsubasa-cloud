import { google, type drive_v3 } from 'googleapis';
import { OAuth2Client, type OAuth2ClientOptions } from 'google-auth-library';

const DEFAULT_DRIVE_API_ORIGIN = 'https://www.googleapis.com';
const DEFAULT_OAUTH_AUTH_BASE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

export function getDriveEndpointBaseUrl(): string | null {
  const raw = process.env.TSUBASA_DRIVE_ENDPOINT?.trim();
  if (!raw) {
    return null;
  }
  return raw.replace(/\/+$/, '');
}

export function getDriveRetryScale(): number {
  const raw = process.env.TSUBASA_DRIVE_RETRY_SCALE?.trim();
  if (!raw) {
    return 1;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 1;
}

export function scaleDriveDelayMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  const scale = getDriveRetryScale();
  if (scale === 1) {
    return ms;
  }
  if (scale === 0) {
    return 0;
  }
  return Math.max(1, Math.round(ms * scale));
}

export function createDriveClient(auth: OAuth2Client): drive_v3.Drive {
  const endpoint = getDriveEndpointBaseUrl();
  if (!endpoint) {
    return google.drive({ version: 'v3', auth });
  }
  return google.drive({ version: 'v3', auth, rootUrl: endpoint });
}

export function createOAuth2Client(
  clientId: string,
  clientSecret: string,
  redirectUri?: string
): OAuth2Client {
  const endpoint = getDriveEndpointBaseUrl();
  const options: OAuth2ClientOptions = {
    clientId,
    clientSecret,
    ...(redirectUri ? { redirectUri } : {}),
  };

  if (endpoint) {
    options.endpoints = {
      oauth2AuthBaseUrl: `${endpoint}/o/oauth2/v2/auth`,
      oauth2TokenUrl: `${endpoint}/token`,
      tokenInfoUrl: `${endpoint}/tokeninfo`,
      oauth2RevokeUrl: `${endpoint}/revoke`,
    };
  }

  return new OAuth2Client(options);
}

export function buildDriveUploadFilesUrl(
  uploadType: 'resumable' | 'multipart',
  fields: string
): string {
  const base = getDriveEndpointBaseUrl() ?? DEFAULT_DRIVE_API_ORIGIN;
  return `${base}/upload/drive/v3/files?uploadType=${uploadType}&fields=${fields}`;
}

export function buildDriveMediaDownloadUrl(
  driveFileId: string,
  options?: { supportsAllDrives?: boolean }
): string {
  const base = getDriveEndpointBaseUrl() ?? DEFAULT_DRIVE_API_ORIGIN;
  const suffix = options?.supportsAllDrives ? '&supportsAllDrives=true' : '';
  return `${base}/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media${suffix}`;
}

export function buildOAuth2DesktopProbeUrl(clientId: string, redirectUri: string): string {
  const endpoint = getDriveEndpointBaseUrl();
  const authBase = endpoint ? `${endpoint}/o/oauth2/v2/auth` : DEFAULT_OAUTH_AUTH_BASE_URL;
  return `${authBase}?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=email`;
}
