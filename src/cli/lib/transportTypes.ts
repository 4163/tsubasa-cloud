export interface TransportOptions {
  homeDir?: string;
  server?: string;
  local?: boolean;
  write?: boolean;
  recoverOrphanedJobs?: boolean;
  noWaitOutbox?: boolean;
  outboxTimeoutMs?: number;
  json?: boolean;
  quiet?: boolean;
  signal?: AbortSignal;
}

export interface OAuthCallbackResult {
  accountId: string;
}

export interface CliTransport {
  readonly mode: 'http' | 'local';
  readonly serverUrl: string | null;
  readonly homeDir: string;
  readonly dbPath: string;
  readonly oauthsDir: string;
  readonly dbFingerprint: string;
  request(path: string, init?: RequestInit): Promise<Response>;
  requestJson<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  handleOAuthCallback(
    accountId: string,
    code: string,
    redirectUri: string,
    state: string
  ): Promise<OAuthCallbackResult>;
  backupDatabase(destPath: string): Promise<void>;
  quiesceJobs?(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}
