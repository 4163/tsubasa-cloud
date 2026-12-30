import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import type { drive_v3 } from 'googleapis';
import { CodeChallengeMethod, type OAuth2Client, type Credentials } from 'google-auth-library';
import { resolveSourceTokensDir } from '../../paths.js';
import { ImportDriveError, isAuthInvalidError, UploadValidationError, withDriveRetry } from './errors.js';
import { createDriveClient, createOAuth2Client } from './endpoint.js';

export type SourceAuthScopeMode = 'drive' | 'drive.readonly';

export interface SourceOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUris: string[];
  sourceFile: string;
}

export interface CachedSourceTokenRecord {
  cacheKey: string;
  clientId: string;
  scopeMode: SourceAuthScopeMode;
  email: string | null;
  sourcePermissionId: string | null;
  tokens: Credentials;
  updatedAtMs: number;
}

export interface CachedSourceTokenSummary {
  cacheKey: string;
  tokenPath: string;
  clientId: string;
  scopeMode: SourceAuthScopeMode;
  email: string | null;
  expiryDate: number | null;
  hasRefreshToken: boolean;
  updatedAtMs: number;
}

export interface AcquireSourceDriveClientOptions {
  credPath: string;
  scopeMode?: SourceAuthScopeMode;
  noBrowser?: boolean;
  interactive?: boolean;
  expectedSourcePermissionId?: string | null;
  expectedEmail?: string | null;
  signal?: AbortSignal;
  homeDir?: string;
  timeoutMs?: number;
  onAuthUrl?: (url: string) => void;
}

export interface AcquiredSourceDriveClient {
  client: OAuth2Client;
  drive: drive_v3.Drive;
  email: string | null;
  cacheKey: string;
  tokenPath: string;
  sourcePermissionId: string | null;
  reusedCache: boolean;
}

function getScopesForMode(scopeMode: SourceAuthScopeMode): string[] {
  const driveScope =
    scopeMode === 'drive.readonly'
      ? 'https://www.googleapis.com/auth/drive.readonly'
      : 'https://www.googleapis.com/auth/drive';
  return [driveScope, 'https://www.googleapis.com/auth/userinfo.email'];
}

export function parseSourceCredentialFile(credPath: string): SourceOAuthClientConfig {
  const resolvedPath = path.resolve(credPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Source OAuth credential file not found: ${resolvedPath}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Invalid JSON in source OAuth credential file ${resolvedPath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  if (parsed.type === 'service_account') {
    throw new Error(
      `Source credential file ${resolvedPath} is a Google service account key ("type": "service_account"), which is not supported. Pass an OAuth desktop or web application client credentials JSON containing an "installed" or "web" block.`
    );
  }

  const hasClientBlock =
    (typeof parsed.installed === 'object' && parsed.installed !== null) ||
    (typeof parsed.web === 'object' && parsed.web !== null);

  if (
    parsed.type === 'authorized_user' ||
    (!hasClientBlock &&
      typeof parsed.refresh_token === 'string' &&
      (!Array.isArray(parsed.redirect_uris) || parsed.redirect_uris.length === 0))
  ) {
    throw new Error(
      `Source credential file ${resolvedPath} appears to be a saved OAuth user token file ("authorized_user" / refresh_token) rather than OAuth client credentials. Pass an OAuth client JSON (such as credentials.json or client_secret_*.json) with an "installed" or "web" block.`
    );
  }

  const section =
    (parsed.installed as Record<string, unknown> | undefined) ??
    (parsed.web as Record<string, unknown> | undefined) ??
    parsed;

  const clientId = typeof section.client_id === 'string' ? section.client_id.trim() : '';
  const clientSecret =
    typeof section.client_secret === 'string' ? section.client_secret.trim() : '';
  const redirectUris = Array.isArray(section.redirect_uris)
    ? section.redirect_uris.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
    : [];

  if (!clientId || !clientSecret) {
    throw new Error(
      `Source OAuth credential file ${resolvedPath} is missing client_id or client_secret`
    );
  }

  return {
    clientId,
    clientSecret,
    redirectUris,
    sourceFile: resolvedPath,
  };
}

export function getSourceTokenCacheKey(
  clientId: string,
  scopeMode: SourceAuthScopeMode
): string {
  const digest = createHash('sha256')
    .update(`${clientId.trim()}|${scopeMode}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  const prefix = scopeMode === 'drive.readonly' ? 'readonly' : 'drive';
  return `${prefix}_${digest}`;
}

export function getSourceTokenPath(
  clientId: string,
  scopeMode: SourceAuthScopeMode,
  homeDir?: string
): string {
  const dir = resolveSourceTokensDir(homeDir);
  const key = getSourceTokenCacheKey(clientId, scopeMode);
  return path.join(dir, `${key}.json`);
}

function writeTokenRecordAtomic(tokenPath: string, record: CachedSourceTokenRecord): void {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  const tmpPath = `${tokenPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, tokenPath);
}

function readTokenRecord(tokenPath: string): CachedSourceTokenRecord | null {
  if (!fs.existsSync(tokenPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8')) as Partial<CachedSourceTokenRecord>;
    if (
      typeof parsed.cacheKey !== 'string' ||
      typeof parsed.clientId !== 'string' ||
      (parsed.scopeMode !== 'drive' && parsed.scopeMode !== 'drive.readonly') ||
      !parsed.tokens ||
      typeof parsed.tokens !== 'object'
    ) {
      return null;
    }
    return {
      cacheKey: parsed.cacheKey,
      clientId: parsed.clientId,
      scopeMode: parsed.scopeMode,
      email: typeof parsed.email === 'string' ? parsed.email : null,
      sourcePermissionId: typeof parsed.sourcePermissionId === 'string' ? parsed.sourcePermissionId : null,
      tokens: parsed.tokens,
      updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : Date.now(),
    };
  } catch {
    return null;
  }
}

export function listCachedSourceTokens(homeDir?: string): CachedSourceTokenSummary[] {
  const dir = resolveSourceTokensDir(homeDir);
  if (!fs.existsSync(dir)) {
    return [];
  }

  const summaries: CachedSourceTokenSummary[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name.endsWith('.tmp')) {
      continue;
    }
    const tokenPath = path.join(dir, name);
    const record = readTokenRecord(tokenPath);
    if (!record) {
      continue;
    }
    summaries.push({
      cacheKey: record.cacheKey,
      tokenPath,
      clientId: record.clientId,
      scopeMode: record.scopeMode,
      email: record.email,
      expiryDate: typeof record.tokens.expiry_date === 'number' ? record.tokens.expiry_date : null,
      hasRefreshToken: Boolean(record.tokens.refresh_token),
      updatedAtMs: record.updatedAtMs,
    });
  }

  summaries.sort((a, b) => a.cacheKey.localeCompare(b.cacheKey));
  return summaries;
}

export function clearSourceTokens(filter?: {
  cacheKey?: string;
  clientId?: string;
  scopeMode?: SourceAuthScopeMode;
  homeDir?: string;
}): { deletedCount: number; deletedKeys: string[] } {
  const cached = listCachedSourceTokens(filter?.homeDir);
  const deletedKeys: string[] = [];

  for (const item of cached) {
    if (filter?.cacheKey && item.cacheKey !== filter.cacheKey) {
      continue;
    }
    if (filter?.clientId && item.clientId !== filter.clientId) {
      continue;
    }
    if (filter?.scopeMode && item.scopeMode !== filter.scopeMode) {
      continue;
    }
    try {
      fs.unlinkSync(item.tokenPath);
      deletedKeys.push(item.cacheKey);
    } catch {
    }
  }

  return {
    deletedCount: deletedKeys.length,
    deletedKeys,
  };
}

function tryOpenBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
  }
}

export async function verifySourceDriveIdentity(
  drive: drive_v3.Drive,
  expectedSourcePermissionId?: string | null,
  expectedEmail?: string | null,
  signal?: AbortSignal
): Promise<{ permissionId: string | null; email: string | null }> {
  const { data } = await withDriveRetry(
    () => drive.about.get({ fields: 'user(permissionId,emailAddress)' }, { signal }),
    { signal }
  );
  const permissionId = data.user?.permissionId?.trim() || null;
  const email = data.user?.emailAddress?.trim().toLowerCase() || null;
  const mismatch = expectedSourcePermissionId
    ? permissionId !== expectedSourcePermissionId
    : expectedEmail && email !== expectedEmail.trim().toLowerCase();
  if (mismatch || (!permissionId && !email)) {
    throw new ImportDriveError('SOURCE_IDENTITY_MISMATCH', 'Could not confirm the expected source Drive account.');
  }
  return { permissionId, email };
}

function sourceAuthRequired(): ImportDriveError {
  return new ImportDriveError('SOURCE_AUTH_REQUIRED', 'Source Drive authorization is required.', {
    hint: 'Run tsubasa import auth with the source credentials and matching scope, then retry.',
  });
}

function sourceContext(options: AcquireSourceDriveClientOptions) {
  const { clientId, clientSecret } = parseSourceCredentialFile(options.credPath);
  const scopeMode = options.scopeMode ?? 'drive';
  const cacheKey = getSourceTokenCacheKey(clientId, scopeMode);
  const tokenPath = getSourceTokenPath(clientId, scopeMode, options.homeDir);
  return { clientId, clientSecret, scopeMode, cacheKey, tokenPath };
}

type SourceContext = ReturnType<typeof sourceContext>;

function matchesSourceContext(record: CachedSourceTokenRecord, context: SourceContext): boolean {
  return record.cacheKey === context.cacheKey && record.clientId === context.clientId &&
    record.scopeMode === context.scopeMode;
}

function hasUsableTokens(tokens: Credentials): boolean {
  return Boolean((typeof tokens.refresh_token === 'string' && tokens.refresh_token.trim()) ||
    (typeof tokens.access_token === 'string' && tokens.access_token.trim() &&
      typeof tokens.expiry_date === 'number' && tokens.expiry_date > Date.now() + 60_000));
}

function hasSourceScope(tokens: Credentials, scopeMode: SourceAuthScopeMode): boolean {
  if (tokens.scope === undefined) return true;
  if (typeof tokens.scope !== 'string') return false;
  const granted = tokens.scope.split(' ');
  return granted.includes(getScopesForMode(scopeMode)[0]) ||
    (scopeMode === 'drive.readonly' && granted.includes(getScopesForMode('drive')[0]));
}

async function bindSourceClient(
  client: OAuth2Client,
  context: SourceContext,
  options: AcquireSourceDriveClientOptions,
  cached?: CachedSourceTokenRecord
): Promise<AcquiredSourceDriveClient> {
  const { clientId, scopeMode, cacheKey, tokenPath } = context;
  if (!hasSourceScope(client.credentials, scopeMode)) throw sourceAuthRequired();
  const drive = createDriveClient(client);
  const { permissionId, email } = await verifySourceDriveIdentity(
    drive,
    options.expectedSourcePermissionId ?? (options.expectedEmail ? null : cached?.sourcePermissionId),
    options.expectedEmail ?? cached?.email,
    options.signal
  );
  options.signal?.throwIfAborted();
  const record: CachedSourceTokenRecord = {
    cacheKey, clientId, scopeMode, email, sourcePermissionId: permissionId,
    tokens: { ...cached?.tokens, ...client.credentials },
    updatedAtMs: Date.now(),
  };
  if (!cached || cached.sourcePermissionId !== permissionId || cached.email !== email ||
      cached.tokens.access_token !== record.tokens.access_token) {
    writeTokenRecordAtomic(tokenPath, record);
  }
  client.on('tokens', (tokens) => {
    const current = readTokenRecord(tokenPath);
    if (!current || !matchesSourceContext(current, context) ||
        current.sourcePermissionId !== permissionId || current.email !== email ||
        current.tokens.refresh_token !== record.tokens.refresh_token) return;
    record.tokens = {
      ...record.tokens, ...tokens, refresh_token: tokens.refresh_token || record.tokens.refresh_token,
    };
    record.updatedAtMs = Date.now();
    try {
      writeTokenRecordAtomic(tokenPath, record);
    } catch {
      return;
    }
  });
  return { client, drive, email, sourcePermissionId: permissionId, cacheKey, tokenPath, reusedCache: Boolean(cached) };
}

async function acquireCachedSource(
  context: SourceContext,
  options: AcquireSourceDriveClientOptions
): Promise<AcquiredSourceDriveClient | null> {
  const cached = readTokenRecord(context.tokenPath);
  if (!cached || !matchesSourceContext(cached, context) || !hasUsableTokens(cached.tokens)) return null;
  const client = createOAuth2Client(context.clientId, context.clientSecret);
  client.setCredentials({ ...cached.tokens });
  try {
    const access = await client.getAccessToken();
    if (!access.token) return null;
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
  try {
    return await bindSourceClient(client, context, options, cached);
  } catch (err) {
    options.signal?.throwIfAborted();
    if (isAuthInvalidError(err) || (err instanceof ImportDriveError && err.code === 'SOURCE_AUTH_REQUIRED')) return null;
    throw err;
  }
}

function parseCallbackCode(input: string, redirectUri: string, state: string): string {
  const value = input.trim();
  if (value && !value.includes('://')) return value;
  const url = URL.canParse(value) ? new URL(value) : null;
  const code = url?.searchParams.get('code');
  if (!url || !code || url.origin + url.pathname !== redirectUri || url.username || url.password ||
      url.searchParams.get('state') !== state || url.searchParams.has('error')) {
    throw new UploadValidationError('Invalid source Drive authorization callback.');
  }
  return code;
}

async function beginAuthorization(context: SourceContext, options: AcquireSourceDriveClientOptions) {
  const state = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  signal.throwIfAborted();
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string' || signal.aborted) {
    server.close();
    signal.throwIfAborted();
    throw new Error('Could not bind source Drive authorization listener.');
  }
  const redirectUri = `http://127.0.0.1:${address.port}/callback`;
  const client = createOAuth2Client(context.clientId, context.clientSecret, redirectUri);
  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: getScopesForMode(context.scopeMode),
    state,
    code_challenge_method: CodeChallengeMethod.S256,
    code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
  });
  const timeoutMs = Math.min(600_000, Math.max(1, options.timeoutMs ?? 300_000));
  const expiresAt = Date.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(new Error('Source Drive authorization timed out.')), timeoutMs);
  timer.unref();
  let submitted = false;
  const exchange = Promise.withResolvers<AcquiredSourceDriveClient>();
  const close = () => controller.abort();
  const onAbort = () => {
    server.close();
    exchange.reject(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const result = exchange.promise.finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    server.closeAllConnections();
  });
  function submit(codeOrUrl: string) {
    if (submitted || signal.aborted || Date.now() >= expiresAt) {
      throw new UploadValidationError('Source authorization session is no longer pending.');
    }
    const code = parseCallbackCode(codeOrUrl, redirectUri, state);
    submitted = true;
    server.close();
    void client.getToken({ code, codeVerifier, redirect_uri: redirectUri })
      .then(({ tokens }) => {
        signal.throwIfAborted();
        client.setCredentials(tokens);
        return bindSourceClient(client, context, { ...options, signal });
      })
      .then(exchange.resolve, exchange.reject);
  }
  server.on('error', (err) => controller.abort(err));
  server.on('request', (req, res) => {
    const url = URL.parse(req.url || '/', redirectUri);
    if (!url || req.method !== 'GET' || url.origin + url.pathname !== redirectUri ||
        url.searchParams.get('state') !== state || submitted) {
      res.writeHead(400).end('Invalid source Drive callback.');
      return;
    }
    if (url.searchParams.has('error')) {
      res.writeHead(400).end('Source Drive authorization denied.');
      controller.abort(sourceAuthRequired());
      return;
    }
    try {
      submit(url.href);
      res.writeHead(200).end('Authorization received. Return to your terminal.');
    } catch {
      res.writeHead(400).end('Invalid source Drive callback.');
    }
  });
  return { authUrl, expiresAt, result, submit, close };
}

export async function acquireSourceOAuthClient(
  options: AcquireSourceDriveClientOptions
): Promise<AcquiredSourceDriveClient> {
  options.signal?.throwIfAborted();
  const context = sourceContext(options);
  const cached = await acquireCachedSource(context, options);
  if (cached) return cached;
  if (options.interactive === false) throw sourceAuthRequired();

  const flow = await beginAuthorization(context, options);
  try {
    if (options.onAuthUrl) options.onAuthUrl(flow.authUrl);
    else process.stderr.write(`Open this URL to authorize the source Drive account:\n${flow.authUrl}\n`);
    if (!options.noBrowser) tryOpenBrowser(flow.authUrl);
    if (options.noBrowser && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const manual = rl.question('Paste the authorization code or callback URL: ')
          .then((input) => {
            flow.submit(input);
            return flow.result;
          });
        return await Promise.race([flow.result, manual]);
      } finally {
        rl.close();
      }
    }
    return await flow.result;
  } finally {
    flow.close();
    await flow.result.catch(() => {});
  }
}

export type SourceAuthSessionStartResult =
  | { sessionId: ''; status: 'authorized'; reused: true; email: string | null; sourcePermissionId: string | null; cacheKey: string }
  | { sessionId: string; status: 'pending'; authUrl: string; reused: false; cacheKey: string; expiresAt: number };

export interface SourceAuthSessionStatus {
  sessionId: string;
  status: 'pending' | 'authorized' | 'failed' | 'expired';
  cacheKey: string;
  expiresAt: number;
  email: string | null;
  sourcePermissionId: string | null;
  errorCode?: 'SOURCE_AUTH_REQUIRED';
}

interface SourceAuthSession {
  status: SourceAuthSessionStatus;
  flow?: Awaited<ReturnType<typeof beginAuthorization>>;
  cleanup?: NodeJS.Timeout;
}

const sourceAuthSessions = new Map<string, SourceAuthSession>();

export async function startSourceAuthSession(options: {
  credPath: string;
  scopeMode: SourceAuthScopeMode;
  homeDir?: string;
  timeoutMs?: number;
}): Promise<SourceAuthSessionStartResult> {
  const context = sourceContext(options);
  const { cacheKey } = context;
  const cached = await acquireCachedSource(context, options);
  if (cached) {
    return {
      sessionId: '', status: 'authorized', reused: true, cacheKey,
      email: cached.email, sourcePermissionId: cached.sourcePermissionId,
    };
  }
  const sessionId = randomBytes(32).toString('base64url');
  const flow = await beginAuthorization(context, options);
  const { expiresAt, authUrl } = flow;
  const session: SourceAuthSession = {
    flow,
    status: { sessionId, status: 'pending', cacheKey, expiresAt, email: null, sourcePermissionId: null },
  };
  sourceAuthSessions.set(sessionId, session);
  function finish(source?: AcquiredSourceDriveClient) {
    if (!sourceAuthSessions.has(sessionId)) return;
    session.flow = undefined;
    if (source) {
      session.status.status = 'authorized';
      session.status.email = source.email;
      session.status.sourcePermissionId = source.sourcePermissionId;
    } else {
      session.status.status = Date.now() >= expiresAt ? 'expired' : 'failed';
      session.status.errorCode = 'SOURCE_AUTH_REQUIRED';
    }
    session.cleanup = setTimeout(() => sourceAuthSessions.delete(sessionId), 60_000);
    session.cleanup.unref();
  }
  void flow.result.then(finish, () => finish());
  return { sessionId, status: 'pending', authUrl, reused: false, cacheKey, expiresAt };
}

export function getSourceAuthSessionStatus(sessionId: string): SourceAuthSessionStatus | null {
  const session = sourceAuthSessions.get(sessionId);
  return session ? { ...session.status } : null;
}

export async function completeSourceAuthSession(sessionId: string, codeOrUrl: string): Promise<SourceAuthSessionStatus> {
  const session = sourceAuthSessions.get(sessionId);
  if (!session?.flow) throw new UploadValidationError('Source authorization session is no longer pending.');
  session.flow.submit(codeOrUrl);
  await session.flow.result.catch(() => {});
  if (!sourceAuthSessions.has(sessionId)) throw sourceAuthRequired();
  return { ...session.status };
}

export function closeAllSourceAuthSessions(): void {
  for (const session of sourceAuthSessions.values()) {
    session.flow?.close();
    clearTimeout(session.cleanup);
  }
  sourceAuthSessions.clear();
}

export function tryLoadCachedSourceDriveNonInteractive(
  credPath: string | undefined,
  scopeMode: SourceAuthScopeMode = 'drive',
  homeDir?: string
): { drive: drive_v3.Drive | null; reason?: string } {
  if (!credPath) {
    return { drive: null, reason: 'missing source credential path in job metadata' };
  }

  let context: SourceContext;
  try {
    context = sourceContext({ credPath, scopeMode, homeDir });
  } catch (err) {
    return {
      drive: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const { tokenPath, clientId, clientSecret } = context;
  if (!fs.existsSync(tokenPath)) {
    return { drive: null, reason: 'no cached source OAuth token on disk' };
  }

  const record = readTokenRecord(tokenPath);
  if (!record || !matchesSourceContext(record, context) || !hasSourceScope(record.tokens, scopeMode)) {
    return { drive: null, reason: 'unreadable cached source token' };
  }

  if (!hasUsableTokens(record.tokens)) {
    return { drive: null, reason: 'cached source OAuth token is expired and lacks a refresh token' };
  }

  const client = createOAuth2Client(clientId, clientSecret);
  client.setCredentials(record.tokens);
  return { drive: createDriveClient(client) };
}
