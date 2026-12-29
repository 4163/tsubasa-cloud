import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { CodeChallengeMethod, type OAuth2Client, type Credentials } from 'google-auth-library';
import dotenv from 'dotenv';
import { isLoopbackHostname } from '../../../shared/lanAccess.js';
import { renameAccountInDb } from '../../db/index.js';
import { resolveOAuthsDir } from '../../paths.js';
import { getDefaultAuthCallbackUrl } from '../../ports.js';
import { buildOAuth2DesktopProbeUrl, createOAuth2Client } from './endpoint.js';

export function safeRenameFile(srcPath: string, destPath: string): void {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedDest = path.resolve(destPath);

  if (resolvedSrc === resolvedDest || !fs.existsSync(resolvedSrc)) {
    return;
  }

  if (resolvedSrc.toLowerCase() === resolvedDest.toLowerCase()) {
    const tempPath = `${resolvedSrc}.${Date.now()}.tmp`;
    fs.renameSync(resolvedSrc, tempPath);
    fs.renameSync(tempPath, resolvedDest);
    return;
  }

  if (fs.existsSync(resolvedDest)) {
    const destStat = fs.statSync(resolvedDest);
    if (destStat.size > 0) {
      throw new Error(`Refusing to overwrite non-empty destination file: ${resolvedDest}`);
    }
    fs.unlinkSync(resolvedDest);
  }
  fs.renameSync(resolvedSrc, resolvedDest);
}

function extractBaseName(filePath: string): string {
  const fileName = path.basename(filePath);
  return path.basename(fileName, path.extname(fileName));
}

function buildFileSignature(stat: fs.Stats, tokenSig: string): string {
  return `${stat.mtimeMs}:${stat.size}:${tokenSig}`;
}

export function extractEmailFromIdToken(idToken?: string | null): string | null {
  if (!idToken) return null;
  try {
    const parts = idToken.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (typeof payload.email === 'string' && payload.email.includes('@')) {
      return payload.email.toLowerCase().trim();
    }
  } catch {}
  return null;
}

export interface AccountCredentials {
  accountId: string;
  clientId: string;
  clientSecret: string;
  redirectUris: string[];
  tokens?: Credentials;
  sourceFile: string;
  mtimeMs?: number;
  preferredPoolId?: number;
}

export interface AccountAuthRecord {
  config: AccountCredentials;
  client: OAuth2Client;
  authorized: boolean;
}

export interface AuthPoolDebugSnapshot {
  accountIds: string[];
  authorizedAccountIds: string[];
  hasScanned: boolean;
  watching: boolean;
}

const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
];

export class InvalidOAuthStateError extends Error {
  constructor() {
    super('Invalid or expired OAuth state. Request a new authorization link.');
  }
}

interface PendingAuthorization {
  accountId: string;
  record: AccountAuthRecord;
  redirectUri: string;
  codeVerifier: string;
  expiresAt: number;
}

class AuthPool {
  private readonly pendingAuth = new Map<string, PendingAuthorization>();
  private pool = new Map<string, AccountAuthRecord>();
  private preferredPools = new Map<string, number>();
  private fileCache = new Map<string, { signature: string; accountId: string }>();
  private explicitOauthDir: string | null;
  private hasScanned = false;
  private readOnlyMode = false;
  private watcher: fs.FSWatcher | null = null;
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenWriteQueues = new WeakMap<AccountAuthRecord, Promise<void>>();
  private handlingCallbackRecords = new WeakSet<AccountAuthRecord>();

  constructor(oauthDir?: string) {
    this.explicitOauthDir = oauthDir ? path.resolve(oauthDir) : null;
  }

  private get oauthDir(): string {
    return this.explicitOauthDir ?? resolveOAuthsDir();
  }

  public getDirectory(): string {
    return this.oauthDir;
  }

  public setReadOnlyMode(enabled: boolean): void {
    this.readOnlyMode = enabled;
    if (enabled) {
      this.stopWatching();
    }
  }

  private getTokenFileSignature(baseName: string): string {
    const tokenPath = path.join(this.oauthDir, `${baseName}.tokens.json`);
    try {
      const tokenStat = fs.statSync(tokenPath);
      if (tokenStat.isFile()) {
        return `${tokenStat.mtimeMs}:${tokenStat.size}`;
      }
    } catch {}
    return 'none';
  }

  private async getTokenFileSignatureAsync(baseName: string): Promise<string> {
    const tokenPath = path.join(this.oauthDir, `${baseName}.tokens.json`);
    try {
      const tokenStat = await fs.promises.stat(tokenPath);
      if (tokenStat.isFile()) {
        return `${tokenStat.mtimeMs}:${tokenStat.size}`;
      }
    } catch {}
    return 'none';
  }

  private refreshFileCacheSignature(sourceFile: string, accountId: string): void {
    const fileName = path.basename(sourceFile);
    const baseName = extractBaseName(fileName);
    try {
      const stat = fs.statSync(sourceFile);
      if (stat.isFile()) {
        const signature = buildFileSignature(stat, this.getTokenFileSignature(baseName));
        this.fileCache.set(fileName, { signature, accountId });
      }
    } catch {}
  }

  private async refreshFileCacheSignatureAsync(sourceFile: string, accountId: string): Promise<void> {
    const fileName = path.basename(sourceFile);
    const baseName = extractBaseName(fileName);
    try {
      const stat = await fs.promises.stat(sourceFile);
      if (!stat.isFile()) return;
      const tokenSig = await this.getTokenFileSignatureAsync(baseName);
      this.fileCache.set(fileName, {
        signature: buildFileSignature(stat, tokenSig),
        accountId,
      });
    } catch {}
  }

  private persistTokensAsync(
    accountId: string,
    merged: Credentials,
    recordRef?: AccountAuthRecord
  ): Promise<void> {
    if (this.readOnlyMode) {
      return Promise.resolve();
    }

    const record = recordRef ?? this.pool.get(accountId);
    if (!record) {
      return Promise.resolve();
    }

    const prev = this.tokenWriteQueues.get(record) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const currentAccountId = record.config.accountId;
        if (this.pool.get(currentAccountId) !== record) {
          return;
        }

        const tokenFilePath = path.join(this.oauthDir, `${currentAccountId}.tokens.json`);
        const tmpPath = `${tokenFilePath}.${process.pid}.${Date.now()}.tmp`;

        await fs.promises.mkdir(this.oauthDir, { recursive: true });
        await fs.promises.writeFile(tmpPath, JSON.stringify(merged, null, 2), 'utf8');
        await fs.promises.rename(tmpPath, tokenFilePath);

        if (record.config.sourceFile) {
          await this.refreshFileCacheSignatureAsync(record.config.sourceFile, currentAccountId);
        }
      })
      .finally(() => {
        if (this.tokenWriteQueues.get(record) === next) {
          this.tokenWriteQueues.delete(record);
        }
      });

    this.tokenWriteQueues.set(record, next);
    return next;
  }

  public ensureScanned(options?: { readOnly?: boolean }): Map<string, AccountAuthRecord> {
    if (!this.hasScanned) {
      return this.scan(options);
    }
    return this.pool;
  }

  public startWatching(): void {
    if (this.watcher || this.readOnlyMode) {
      return;
    }

    try {
      if (!fs.existsSync(this.oauthDir)) {
        fs.mkdirSync(this.oauthDir, { recursive: true });
      }
      this.watcher = fs.watch(this.oauthDir, (_eventType, filename) => {
        if (filename && filename.endsWith('.tmp')) {
          return;
        }
        if (this.watchDebounceTimer) {
          clearTimeout(this.watchDebounceTimer);
        }
        this.watchDebounceTimer = setTimeout(() => {
          this.watchDebounceTimer = null;
          try {
            this.scan();
          } catch (err) {
            console.warn('OAuth directory rescan failed:', err);
          }
        }, 150);
        this.watchDebounceTimer.unref?.();
      });
      this.watcher.unref?.();
      this.watcher.on('error', (err) => {
        console.warn('OAuth directory watcher error:', err);
        this.stopWatching();
      });
    } catch (err) {
      console.warn('Failed to start OAuth directory watcher:', err);
    }
  }

  public stopWatching(): void {
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  public getDebugSnapshot(): AuthPoolDebugSnapshot {
    const accountIds = Array.from(this.pool.keys()).sort();
    const authorizedAccountIds = accountIds.filter((id) => this.pool.get(id)?.authorized);
    return {
      accountIds,
      authorizedAccountIds,
      hasScanned: this.hasScanned,
      watching: this.watcher !== null,
    };
  }

  public resetForTests(): void {
    this.pendingAuth.clear();
    this.stopWatching();
    this.pool.clear();
    this.preferredPools.clear();
    this.fileCache.clear();
    this.hasScanned = false;
    this.readOnlyMode = false;
    this.tokenWriteQueues = new WeakMap();
    this.handlingCallbackRecords = new WeakSet();
  }

  public scan(options?: { readOnly?: boolean }): Map<string, AccountAuthRecord> {
    const isReadOnly = options?.readOnly ?? this.readOnlyMode;
    this.hasScanned = true;
    if (!fs.existsSync(this.oauthDir)) {
      this.fileCache.clear();
      this.pool.clear();
      return this.pool;
    }

    const files = fs.readdirSync(this.oauthDir);
    const seenFiles = new Set<string>();
    const seenAccountIds = new Set<string>();

    for (const file of files) {
      if (file.startsWith('.') || file.endsWith('.tokens.json') || file.endsWith('.tmp')) {
        continue;
      }

      const filePath = path.join(this.oauthDir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }

      const baseName = extractBaseName(file);
      const signature = buildFileSignature(stat, this.getTokenFileSignature(baseName));
      const cached = this.fileCache.get(file);
      if (cached && cached.signature === signature && this.pool.has(cached.accountId)) {
        seenFiles.add(file);
        seenAccountIds.add(cached.accountId);
        continue;
      }

      const parsed = this.parseCredentialFile(filePath);
      if (!parsed) {
        this.fileCache.delete(file);
        continue;
      }
      parsed.mtimeMs = stat.mtimeMs;

      if (!isReadOnly && parsed.tokens?.id_token) {
        const email = extractEmailFromIdToken(parsed.tokens.id_token);
        if (email && email.toLowerCase() !== parsed.accountId.toLowerCase()) {
          const oldId = parsed.accountId;
          const targetExt = path.extname(parsed.sourceFile).toLowerCase() || '.json';
          const newSourceFile = path.join(this.oauthDir, `${email}${targetExt}`);
          const oldTokenFile = path.join(this.oauthDir, `${oldId}.tokens.json`);
          const newTokenFile = path.join(this.oauthDir, `${email}.tokens.json`);

          try {
            safeRenameFile(parsed.sourceFile, newSourceFile);
            parsed.sourceFile = newSourceFile;
            if (fs.existsSync(oldTokenFile)) {
              safeRenameFile(oldTokenFile, newTokenFile);
            }
          } catch (err) {
            console.warn(`Skipping account rename from ${oldId} to ${email}:`, err);
            continue;
          }

          const prevPreferred =
            this.preferredPools.get(oldId) ??
            this.pool.get(oldId)?.config.preferredPoolId;
          if (prevPreferred !== undefined && !this.preferredPools.has(email)) {
            this.preferredPools.set(email, prevPreferred);
          }
          this.preferredPools.delete(oldId);
          this.pool.delete(oldId);

          parsed.accountId = email;

          try {
            renameAccountInDb(oldId, email);
          } catch (err) {
            console.warn(`Failed to update database account ID from ${oldId} to ${email}:`, err);
          }
        }
      }

      const finalFileName = path.basename(parsed.sourceFile);
      let finalSignature = signature;
      if (finalFileName !== file) {
        this.fileCache.delete(file);
        try {
          const renamedStat = fs.statSync(parsed.sourceFile);
          finalSignature = buildFileSignature(renamedStat, this.getTokenFileSignature(parsed.accountId));
        } catch {}
      }

      const existing = this.pool.get(parsed.accountId);
      if (existing && existing.config.clientId === parsed.clientId && existing.config.clientSecret === parsed.clientSecret) {
        existing.config.mtimeMs = stat.mtimeMs;
        existing.config.sourceFile = parsed.sourceFile;
        if (!parsed.tokens) {
          existing.config.tokens = undefined;
          existing.client.setCredentials({});
          existing.authorized = false;
        } else if (JSON.stringify(parsed.tokens) !== JSON.stringify(existing.config.tokens)) {
          existing.config.tokens = parsed.tokens;
          existing.client.setCredentials(parsed.tokens);
          existing.authorized = Boolean(parsed.tokens.refresh_token || parsed.tokens.access_token);
        }
      } else {
        this.registerAccount(parsed);
      }

      this.fileCache.set(finalFileName, { signature: finalSignature, accountId: parsed.accountId });
      seenFiles.add(finalFileName);
      seenAccountIds.add(parsed.accountId);
    }

    for (const cachedFile of Array.from(this.fileCache.keys())) {
      if (!seenFiles.has(cachedFile)) {
        this.fileCache.delete(cachedFile);
      }
    }

    for (const accountId of Array.from(this.pool.keys())) {
      if (!seenAccountIds.has(accountId)) {
        this.pool.delete(accountId);
      }
    }

    return this.pool;
  }

  private readTokenFile(baseName: string): Credentials | undefined {
    const tokenFile = path.join(this.oauthDir, `${baseName}.tokens.json`);
    if (!fs.existsSync(tokenFile)) {
      return undefined;
    }
    try {
      return JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as Credentials;
    } catch (err) {
      console.warn(`Failed to parse token file ${tokenFile}:`, err);
      return undefined;
    }
  }

  private parseCredentialFile(filePath: string): AccountCredentials | null {
    const ext = path.extname(filePath).toLowerCase();
    const baseName = extractBaseName(filePath);

    if (ext === '.json') {
      try {
        const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const target = content.web || content.installed || content;

        if (!target.client_id || !target.client_secret) {
          return null;
        }

        let tokens = this.readTokenFile(baseName);
        if (!tokens && target.refresh_token) {
          tokens = {
            refresh_token: target.refresh_token,
            access_token: target.access_token,
            expiry_date: target.expiry_date,
          };
        }

        const isInstalled = Boolean(content.installed);
        let redirectUris = target.redirect_uris || [getDefaultAuthCallbackUrl()];
        if (isInstalled && (!redirectUris.length || redirectUris[0] === 'http://localhost' || redirectUris[0] === 'urn:ietf:wg:oauth:2.0:oob')) {
          redirectUris = [getDefaultAuthCallbackUrl()];
        }

        return {
          accountId: baseName,
          clientId: target.client_id,
          clientSecret: target.client_secret,
          redirectUris,
          tokens,
          sourceFile: filePath,
        };
      } catch {
        return null;
      }
    }

    if (ext === '.env') {
      try {
        const envContent = fs.readFileSync(filePath, 'utf8');
        const env = dotenv.parse(envContent);

        const clientId = env.GOOGLE_CLIENT_ID || env.CLIENT_ID;
        const clientSecret = env.GOOGLE_CLIENT_SECRET || env.CLIENT_SECRET;
        if (!clientId || !clientSecret) {
          return null;
        }

        const refreshToken = env.GOOGLE_REFRESH_TOKEN || env.REFRESH_TOKEN;
        const redirectUri = env.GOOGLE_REDIRECT_URI || env.REDIRECT_URI || getDefaultAuthCallbackUrl();

        let tokens = this.readTokenFile(baseName);
        if (!tokens && refreshToken) {
          tokens = { refresh_token: refreshToken };
        }

        return {
          accountId: baseName,
          clientId,
          clientSecret,
          redirectUris: [redirectUri],
          tokens,
          sourceFile: filePath,
        };
      } catch {
        return null;
      }
    }

    return null;
  }

  private registerAccount(cred: AccountCredentials): AccountAuthRecord {
    const defaultRedirect = cred.redirectUris[0] || getDefaultAuthCallbackUrl();
    const oauth2Client = createOAuth2Client(cred.clientId, cred.clientSecret, defaultRedirect);

    const record: AccountAuthRecord = {
      config: cred,
      client: oauth2Client,
      authorized: false,
    };

    if (cred.tokens?.refresh_token || cred.tokens?.access_token) {
      oauth2Client.setCredentials(cred.tokens);
      record.authorized = Boolean(cred.tokens.refresh_token || cred.tokens.access_token);
    }

    oauth2Client.on('tokens', (newTokens) => {
      const merged: Credentials = {
        ...(record.config.tokens || {}),
        ...newTokens,
      };
      record.config.tokens = merged;
      record.authorized = true;

      if (this.handlingCallbackRecords.has(record)) {
        return;
      }

      const currentAccountId = record.config.accountId;
      void this.persistTokensAsync(currentAccountId, merged, record).catch((err) => {
        console.warn(`Failed to persist refreshed tokens for ${currentAccountId}:`, err);
      });
    });

    this.pool.set(cred.accountId, record);
    return record;
  }

  public setPreferredPool(accountId: string, poolId: number): void {
    this.preferredPools.set(accountId, poolId);
    const record = this.pool.get(accountId);
    if (record) {
      record.config.preferredPoolId = poolId;
    }
  }

  public hasPreferredPool(accountId: string): boolean {
    return (
      this.preferredPools.has(accountId) ||
      this.pool.get(accountId)?.config.preferredPoolId !== undefined
    );
  }

  public getPreferredPool(accountId: string): number {
    return this.preferredPools.get(accountId) ?? this.pool.get(accountId)?.config.preferredPoolId ?? 1;
  }

  public renameAccount(oldAccountId: string, newAccountId: string): string {
    if (!oldAccountId || !newAccountId || oldAccountId === newAccountId) {
      return oldAccountId;
    }

    const record = this.pool.get(oldAccountId);
    if (!record) {
      return oldAccountId;
    }

    if (this.preferredPools.has(oldAccountId)) {
      const pref = this.preferredPools.get(oldAccountId)!;
      this.preferredPools.set(newAccountId, pref);
      this.preferredPools.delete(oldAccountId);
    }

    const oldSourceFile = record.config.sourceFile;
    const oldFileName = path.basename(oldSourceFile);
    const ext = path.extname(oldSourceFile).toLowerCase() || '.json';
    const newSourceFile = path.join(this.oauthDir, `${newAccountId}${ext}`);

    const oldTokenFile = path.join(this.oauthDir, `${oldAccountId}.tokens.json`);
    const newTokenFile = path.join(this.oauthDir, `${newAccountId}.tokens.json`);

    try {
      if (fs.existsSync(oldSourceFile) && path.resolve(oldSourceFile) !== path.resolve(newSourceFile)) {
        safeRenameFile(oldSourceFile, newSourceFile);
        record.config.sourceFile = newSourceFile;
      }

      if (fs.existsSync(oldTokenFile) && path.resolve(oldTokenFile) !== path.resolve(newTokenFile)) {
        safeRenameFile(oldTokenFile, newTokenFile);
      }
    } catch (err) {
      console.warn(`Failed to rename oauth files from ${oldAccountId} to ${newAccountId}:`, err);
    }

    record.config.accountId = newAccountId;
    this.pool.delete(oldAccountId);
    this.pool.set(newAccountId, record);
    if (path.basename(record.config.sourceFile) !== oldFileName) {
      this.fileCache.delete(oldFileName);
    }
    this.refreshFileCacheSignature(record.config.sourceFile, newAccountId);

    try {
      renameAccountInDb(oldAccountId, newAccountId);
    } catch (err) {
      console.warn(`Failed to update database account ID from ${oldAccountId} to ${newAccountId}:`, err);
    }

    return newAccountId;
  }

  public removeAccount(accountId: string): boolean {
    const record = this.pool.get(accountId);
    let removedAny = false;

    if (record?.config.sourceFile && fs.existsSync(record.config.sourceFile)) {
      try {
        fs.unlinkSync(record.config.sourceFile);
        removedAny = true;
      } catch (err) {
        console.warn(`Failed to unlink source credential file ${record.config.sourceFile}:`, err);
      }
    }

    const tokenFile = path.join(this.oauthDir, `${accountId}.tokens.json`);
    if (fs.existsSync(tokenFile)) {
      try {
        fs.unlinkSync(tokenFile);
        removedAny = true;
      } catch (err) {
        console.warn(`Failed to unlink token file ${tokenFile}:`, err);
      }
    }

    if (record) {
      this.pool.delete(accountId);
      this.preferredPools.delete(accountId);
      removedAny = true;
    }

    return removedAny;
  }

  public getRecord(accountId: string): AccountAuthRecord | undefined {
    return this.pool.get(accountId);
  }

  public getClient(accountId: string): OAuth2Client | undefined {
    return this.pool.get(accountId)?.client;
  }

  public getAll(): AccountAuthRecord[] {
    return Array.from(this.pool.values());
  }

  public generateAuthUrl(accountId: string, redirectUri: string): { url: string; expiresAt: number } {
    const record = this.pool.get(accountId);
    if (!record) {
      throw new Error(`Account ${accountId} not registered`);
    }

    const redirect = new URL(redirectUri);
    if (redirect.protocol !== 'http:' || !isLoopbackHostname(redirect.hostname) ||
      redirect.username || redirect.password || redirect.search || redirect.hash ||
      !['/api/auth/callback', '/callback'].includes(redirect.pathname)) {
      throw new Error('A loopback OAuth redirect is required');
    }
    const now = Date.now();
    const forAccount: string[] = [];
    for (const [key, pending] of this.pendingAuth) {
      if (pending.expiresAt <= now || pending.record !== this.pool.get(pending.accountId)) {
        this.pendingAuth.delete(key);
      } else if (pending.accountId === accountId) {
        forAccount.push(key);
      }
    }
    if (forAccount.length >= 8) this.pendingAuth.delete(forAccount[0]);
    const oldest = this.pendingAuth.keys().next().value;
    if (this.pendingAuth.size >= 256 && oldest) this.pendingAuth.delete(oldest);
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const expiresAt = now + 10 * 60_000;
    const client = createOAuth2Client(record.config.clientId, record.config.clientSecret, redirectUri);
    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'select_account',
      scope: SCOPES,
      state,
      code_challenge_method: CodeChallengeMethod.S256,
      code_challenge: createHash('sha256').update(codeVerifier).digest('base64url'),
    });
    this.pendingAuth.set(state, { accountId, record, redirectUri, codeVerifier, expiresAt });
    return { url, expiresAt };
  }

  public getPendingAccountId(state: string): string | undefined {
    return this.pendingAuth.get(state)?.accountId;
  }

  public async handleCallback(
    accountId: string,
    code: string,
    redirectUri: string,
    state: string
  ): Promise<{ tokens: Credentials; accountId: string }> {
    const pending = this.pendingAuth.get(state);
    this.pendingAuth.delete(state);
    const record = this.pool.get(accountId);
    if (!record || !pending || pending.record !== record || pending.accountId !== accountId ||
      pending.expiresAt <= Date.now() || pending.redirectUri !== redirectUri) {
      throw new InvalidOAuthStateError();
    }

    const client = createOAuth2Client(record.config.clientId, record.config.clientSecret, redirectUri);

    this.handlingCallbackRecords.add(record);
    try {
      const { tokens } = await client.getToken({ code, codeVerifier: pending.codeVerifier });
      if (record !== this.pool.get(accountId)) throw new InvalidOAuthStateError();
      const merged: Credentials = {
        ...(record.config.tokens || {}),
        ...tokens,
      };

      record.client.setCredentials(merged);
      record.config.tokens = merged;
      record.authorized = true;

      let targetAccountId = accountId;
      const email = extractEmailFromIdToken(tokens.id_token);
      if (email && email.toLowerCase() !== accountId.toLowerCase()) {
        targetAccountId = this.renameAccount(accountId, email.toLowerCase());
      }

      await this.persistTokensAsync(targetAccountId, merged, record);

      return { tokens: merged, accountId: targetAccountId };
    } finally {
      this.handlingCallbackRecords.delete(record);
    }
  }

  public async importCredentials(
    rawFilename: string,
    rawContent: string,
    poolId = 1
  ): Promise<{
    success: boolean;
    accountId?: string;
    authorized?: boolean;
    error?: string;
  }> {
    if (!rawContent || !rawContent.trim()) {
      return { success: false, error: 'The uploaded file is empty.' };
    }

    const trimmed = rawContent.trim();
    const isJson = rawFilename.toLowerCase().endsWith('.json') || trimmed.startsWith('{');
    const ext = isJson ? '.json' : '.env';

    let baseName = rawFilename;
    if (baseName.toLowerCase().endsWith('.json')) {
      baseName = baseName.slice(0, -5);
    } else if (baseName.toLowerCase().endsWith('.env')) {
      baseName = baseName.slice(0, -4);
    }

    baseName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    if (!baseName || baseName === 'env') {
      baseName = `account_${Date.now()}`;
    }

    if (isJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawContent);
      } catch {
        return { success: false, error: 'Invalid JSON format in uploaded file.' };
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { success: false, error: 'Invalid JSON format in uploaded file.' };
      }

      interface UploadedOAuthJson {
        web?: unknown;
        installed?: { client_id?: unknown; client_secret?: unknown };
        client_id?: unknown;
        client_secret?: unknown;
      }

      const json = parsed as UploadedOAuthJson;
      if (json.web && !json.installed) {
        return {
          success: false,
          error: "The uploaded file has Application Type 'web'. Tsubasa requires credentials created with Application Type: 'Desktop app' (see Setup in README.md) to support loopback authentication without pre-registered redirect URIs.",
        };
      }

      const target = json.installed && typeof json.installed === 'object' ? json.installed : json;
      const clientId = typeof target.client_id === 'string' ? target.client_id : '';
      const clientSecret = typeof target.client_secret === 'string' ? target.client_secret : '';

      if (!clientId || !clientSecret) {
        return {
          success: false,
          error: "Missing 'client_id' or 'client_secret' in credential JSON.",
        };
      }

      if (!json.installed) {
        const probe = await verifyDesktopAppClientId(clientId);
        if (!probe.isDesktop) {
          return { success: false, error: probe.error };
        }
      }
    } else {
      let env: Record<string, string>;
      try {
        env = dotenv.parse(rawContent);
      } catch {
        return { success: false, error: 'Failed to parse .env file format.' };
      }

      const clientId = env.GOOGLE_CLIENT_ID || env.CLIENT_ID;
      const clientSecret = env.GOOGLE_CLIENT_SECRET || env.CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        return {
          success: false,
          error: 'Missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET in .env file.',
        };
      }

      const declaredType = (env.TYPE || env.APPLICATION_TYPE || env.CLIENT_TYPE || '').toLowerCase();
      if (declaredType === 'web' || declaredType === 'web_app' || declaredType === 'web_application') {
        return {
          success: false,
          error: "The .env file specifies Application Type: 'web'. Tsubasa requires a 'Desktop app' credential (see Setup in README.md).",
        };
      }

      const envRedirect = env.GOOGLE_REDIRECT_URI || env.REDIRECT_URI;
      if (envRedirect) {
        try {
          const u = new URL(envRedirect);
          if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
            return {
              success: false,
              error: `The .env specifies a non-loopback redirect URI (${envRedirect}). Desktop apps must use loopback (http://localhost or http://127.0.0.1).`,
            };
          }
        } catch {
          return { success: false, error: 'Invalid redirect URI in .env file.' };
        }
      }

      const probe = await verifyDesktopAppClientId(clientId);
      if (!probe.isDesktop) {
        return { success: false, error: probe.error };
      }

      if (env.ACCOUNT_ID || env.EMAIL) {
        const preferredId = (env.ACCOUNT_ID || env.EMAIL).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (preferredId) baseName = preferredId;
      }
    }

    if (!fs.existsSync(this.oauthDir)) {
      fs.mkdirSync(this.oauthDir, { recursive: true });
    }

    const targetFilePath = path.join(this.oauthDir, `${baseName}${ext}`);
    fs.writeFileSync(targetFilePath, rawContent, 'utf8');

    this.scan();

    const record = this.pool.get(baseName) || this.getAll().find((r) => r.config.sourceFile === targetFilePath);
    const finalAccountId = record ? record.config.accountId : baseName;
    this.setPreferredPool(finalAccountId, poolId);
    if (record) {
      record.config.preferredPoolId = poolId;
    }
    return {
      success: true,
      accountId: finalAccountId,
      authorized: record?.authorized ?? false,
    };
  }
}

export async function verifyDesktopAppClientId(clientId: string): Promise<{ isDesktop: boolean; error?: string }> {
  const probeUri = 'http://127.0.0.1:54321/tsubasa-probe';
  const probeUrl = buildOAuth2DesktopProbeUrl(clientId, probeUri);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(probeUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
    });

    const finalUrl = res.url || '';
    const text = await res.text();

    if (
      finalUrl.includes('signin/oauth/error') ||
      text.includes('redirect_uri_mismatch') ||
      finalUrl.includes('authError=ChVyZWRpcmVjdF91cmlfbWlzbWF0Y2g')
    ) {
      return {
        isDesktop: false,
        error: "Google rejected the loopback redirect URI: this Client ID is registered as a 'Web application' in Google Cloud Console. Please create credentials with Application Type set to 'Desktop app' (see Setup in README.md).",
      };
    }

    if (text.includes('invalid_client') || text.includes('deleted_client') || finalUrl.includes('error=invalid_client')) {
      return {
        isDesktop: false,
        error: 'Google reported this Client ID is invalid or deleted. Please verify your client credentials.',
      };
    }

    return { isDesktop: true };
  } catch (err) {
    console.warn('Google Desktop OAuth probe network check skipped:', err);
    return { isDesktop: true };
  } finally {
    clearTimeout(timer);
  }
}

export const authPool = new AuthPool();

export function getAuthPoolDebugSnapshot(): AuthPoolDebugSnapshot {
  return authPool.getDebugSnapshot();
}

export function resetAuthPoolForTests(): void {
  authPool.resetForTests();
}

