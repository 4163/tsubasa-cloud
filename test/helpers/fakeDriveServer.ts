import crypto from 'node:crypto';
import http from 'node:http';

const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DEFAULT_QUOTA_LIMIT_BYTES = 15 * 1024 * 1024 * 1024;
const DEFAULT_TOKEN_EXPIRES_IN_SECONDS = 3600;
const DEFAULT_OAUTH_SCOPE =
  'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email';

export type FakeOAuthClientType = 'desktop' | 'web' | 'invalid';

export interface FakeDrivePermission {
  id: string;
  type: 'user' | 'anyone' | 'group' | 'domain';
  role: 'owner' | 'organizer' | 'fileOrganizer' | 'writer' | 'reader' | 'commenter';
  emailAddress?: string;
  deleted?: boolean;
  expirationTime?: string;
  permissionDetails?: Array<{ role?: string; inherited?: boolean; inheritedFrom?: string; permissionType?: string }>;
}

export interface FakeDriveFileCapabilities {
  canCopy?: boolean;
  canShare?: boolean;
}

export interface FakeDriveFileRecord {
  id: string;
  ownerEmail: string;
  name: string;
  mimeType: string;
  parents: string[];
  content: Buffer;
  sizeOverride?: number;
  md5Override?: string;
  sha256Override?: string;
  trashed: boolean;
  appProperties: Record<string, string>;
  permissions: FakeDrivePermission[];
  writersCanShare: boolean;
  capabilities: FakeDriveFileCapabilities;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
  webViewLink: string;
  modifiedTime: string;
}

export interface FakeDriveChangeRecord {
  token: number;
  fileId: string;
  removed: boolean;
  snapshot?: Record<string, unknown>;
}

export interface FakeDriveAccountInput {
  accountId?: string;
  email: string;
  displayName?: string;
  permissionId?: string;
  accessToken?: string;
  refreshToken?: string;
  quotaLimitBytes?: number;
  quotaUsedBytes?: number;
  rootFolderId?: string;
  clientId?: string;
  clientSecret?: string;
  clientType?: FakeOAuthClientType;
}

export interface FakeDriveAccountHandle {
  accountId: string;
  email: string;
  displayName: string;
  permissionId: string;
  rootFolderId: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
  clientId: string;
  clientSecret: string;
  quotaLimitBytes: number;
}

export interface FakeDriveOAuthClientInput {
  clientId: string;
  clientSecret?: string;
  type?: FakeOAuthClientType;
  defaultEmail?: string;
}

export interface FakeDriveAuthCodeInput {
  codeChallenge?: string;
  email: string;
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  scope?: string;
}

export interface SeedFakeFileInput {
  id?: string;
  name: string;
  mimeType?: string;
  parents?: string[];
  content?: Buffer | string;
  sizeBytes?: number;
  md5Checksum?: string;
  sha256Checksum?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
  permissions?: Array<Omit<FakeDrivePermission, 'id'> & { id?: string }>;
  writersCanShare?: boolean;
  capabilities?: FakeDriveFileCapabilities;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
  modifiedTime?: string;
  recordChange?: boolean;
}

export interface SeedFakeFolderInput {
  id?: string;
  name: string;
  parents?: string[];
  trashed?: boolean;
  appProperties?: Record<string, string>;
  permissions?: Array<Omit<FakeDrivePermission, 'id'> & { id?: string }>;
  writersCanShare?: boolean;
  capabilities?: FakeDriveFileCapabilities;
  recordChange?: boolean;
}

export interface MutateFakeFilePatch {
  name?: string;
  mimeType?: string;
  parents?: string[];
  addParents?: string[];
  removeParents?: string[];
  content?: Buffer | string;
  sizeBytes?: number;
  md5Checksum?: string;
  trashed?: boolean;
  appProperties?: Record<string, string | null>;
  writersCanShare?: boolean;
  capabilities?: FakeDriveFileCapabilities;
  recordChange?: boolean;
}

export interface FakeDriveFaultRule {
  id?: string;
  method?: string;
  pathPrefix?: string;
  pathRegex?: string;
  account?: string;
  queryMatch?: Record<string, string>;
  once?: boolean;
  remaining?: number;
  delayMs?: number;
  abortSocket?: 'beforeHeaders' | 'midStream';
  status?: number;
  reason?: string;
  message?: string;
  retryAfter?: string | number;
  headers?: Record<string, string>;
  body?: unknown;
  corruptMd5?: string;
  corruptSize?: number | string;
  omitMd5?: boolean;
  omitSize?: boolean;
  failAfterSideEffect?: {
    status?: number;
    reason?: string;
    message?: string;
    abortSocket?: 'beforeHeaders';
  };
}

export interface FakeDriveBarrierRule {
  id?: string;
  method?: string;
  pathPrefix?: string;
  pathRegex?: string;
  account?: string;
  queryMatch?: Record<string, string>;
  once?: boolean;
}

export interface RecordedDriveRequest {
  seq: number;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body?: string;
  accountEmail: string | null;
  status: number;
  timestamp: number;
}

export interface FakeDriveStateSnapshot {
  accounts: Array<{
    accountId: string;
    email: string;
    displayName: string;
    permissionId: string;
    rootFolderId: string;
    quotaLimitBytes: number;
    quotaUsedBytes: number;
    startPageToken: string;
    minValidChangeToken: number;
    changeCount: number;
  }>;
  files: Array<{
    id: string;
    ownerEmail: string;
    name: string;
    mimeType: string;
    parents: string[];
    size: number;
    md5Checksum?: string;
    trashed: boolean;
    appProperties: Record<string, string>;
    permissions: FakeDrivePermission[];
    writersCanShare: boolean;
  }>;
  uploadSessions: Array<{
    uploadId: string;
    ownerEmail: string;
    name: string;
    receivedBytes: number;
    totalBytes: number | null;
    status: string;
    completedFileId?: string;
  }>;
  faults: Array<FakeDriveFaultRule & { id: string }>;
  barriers: Array<{ id: string; hitCount: number; released: boolean; once: boolean }>;
}

export interface FakeDriveServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  reset: () => void;
  addAccount: (input: FakeDriveAccountInput) => FakeDriveAccountHandle;
  registerOAuthClient: (input: FakeDriveOAuthClientInput) => void;
  issueAuthCode: (code: string, input: FakeDriveAuthCodeInput) => void;
  revokeAccountTokens: (emailOrAccountId: string) => void;
  expireAccessToken: (token: string) => void;
  seedFile: (accountKey: string, input: SeedFakeFileInput) => FakeDriveFileRecord;
  seedFolder: (accountKey: string, input: SeedFakeFolderInput) => FakeDriveFileRecord;
  mutateFile: (accountKey: string, fileId: string, patch: MutateFakeFilePatch) => FakeDriveFileRecord;
  deleteFile: (accountKey: string, fileId: string, recordChange?: boolean) => void;
  grantPermission: (
    accountKey: string,
    fileId: string,
    perm: Omit<FakeDrivePermission, 'id'> & { id?: string }
  ) => FakeDrivePermission;
  revokePermission: (accountKey: string, fileId: string, permissionId: string) => void;
  expireChangeToken: (accountKey: string, upToToken?: number) => void;
  expireUploadSession: (uploadId: string, status?: 404 | 410) => void;
  addFault: (rule: FakeDriveFaultRule) => string;
  removeFault: (id: string) => boolean;
  clearFaults: () => void;
  addBarrier: (rule: FakeDriveBarrierRule) => string;
  waitForBarrierHit: (id: string, timeoutMs?: number) => Promise<void>;
  releaseBarrier: (id: string) => boolean;
  releaseAllBarriers: () => void;
  getRequests: (filter?: { method?: string; pathPrefix?: string; account?: string }) => RecordedDriveRequest[];
  clearRequests: () => void;
  getState: () => FakeDriveStateSnapshot;
  getFile: (fileId: string) => FakeDriveFileRecord | undefined;
}

interface InternalAccount {
  accountId: string;
  email: string;
  displayName: string;
  permissionId: string;
  rootFolderId: string;
  quotaLimitBytes: number;
  quotaUsedOverrideBytes: number | null;
  clientId: string;
  clientSecret: string;
  accessTokens: Set<string>;
  refreshTokens: Set<string>;
  revokedTokens: Set<string>;
  changeLog: FakeDriveChangeRecord[];
  minValidChangeToken: number;
}

interface InternalOAuthClient {
  clientId: string;
  clientSecret: string;
  type: FakeOAuthClientType;
  defaultEmail?: string;
}

interface InternalAuthCode {
  codeChallenge?: string;
  code: string;
  email: string;
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  scope: string;
  used: boolean;
}

interface InternalUploadSession {
  uploadId: string;
  ownerEmail: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  fields: string | null;
  declaredTotalBytes: number | null;
  buffer: Buffer;
  receivedBytes: number;
  status: 'open' | 'completed' | 'cancelled' | 'expired';
  expiredStatus: 404 | 410;
  completedFileId?: string;
}

interface InternalFault extends FakeDriveFaultRule {
  id: string;
  remaining?: number;
  compiledPathRegex?: RegExp;
}

interface InternalBarrier extends FakeDriveBarrierRule {
  id: string;
  once: boolean;
  hitCount: number;
  released: boolean;
  releasePromise: Promise<void>;
  resolveRelease: () => void;
  hitWaiters: Array<() => void>;
  compiledPathRegex?: RegExp;
}

class ControlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlValidationError';
  }
}

const BARRIER_RULE_KEYS = new Set([
  'id',
  'method',
  'pathPrefix',
  'pathRegex',
  'account',
  'queryMatch',
  'once',
]);

const FAULT_RULE_KEYS = new Set([
  ...BARRIER_RULE_KEYS,
  'remaining',
  'delayMs',
  'abortSocket',
  'status',
  'reason',
  'message',
  'retryAfter',
  'headers',
  'body',
  'corruptMd5',
  'corruptSize',
  'omitMd5',
  'omitSize',
  'failAfterSideEffect',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateStringRecord(value: unknown, fieldName: string, ruleLabel: string): Record<string, string> {
  if (!isPlainObject(value)) {
    throw new ControlValidationError(`${ruleLabel}.${fieldName} must be a plain object of strings`);
  }
  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new ControlValidationError(`${ruleLabel}.${fieldName}.${key} must be a string`);
    }
    normalized[key] = entry;
  }
  return normalized;
}

function validateMatcherRuleFields(
  raw: unknown,
  allowedKeys: Set<string>,
  ruleLabel: string
): { record: Record<string, unknown>; compiledPathRegex?: RegExp } {
  if (!isPlainObject(raw)) {
    throw new ControlValidationError(`${ruleLabel} must be a plain object`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new ControlValidationError(
        `Unknown ${ruleLabel} key "${key}" (allowed: ${Array.from(allowedKeys).join(', ')})`
      );
    }
  }

  for (const strKey of ['id', 'method', 'pathPrefix', 'pathRegex', 'account'] as const) {
    if (raw[strKey] !== undefined && typeof raw[strKey] !== 'string') {
      throw new ControlValidationError(`${ruleLabel}.${strKey} must be a string`);
    }
  }

  let compiledPathRegex: RegExp | undefined;
  if (typeof raw.pathRegex === 'string' && raw.pathRegex.length > 0) {
    try {
      compiledPathRegex = new RegExp(raw.pathRegex);
    } catch (err) {
      throw new ControlValidationError(
        `${ruleLabel}.pathRegex is invalid: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (raw.queryMatch !== undefined) {
    validateStringRecord(raw.queryMatch, 'queryMatch', ruleLabel);
  }
  if (raw.once !== undefined && typeof raw.once !== 'boolean') {
    throw new ControlValidationError(`${ruleLabel}.once must be a boolean`);
  }

  return { record: raw, compiledPathRegex };
}

function validateBarrierRule(raw: unknown): { rule: FakeDriveBarrierRule; compiledPathRegex?: RegExp } {
  const { record, compiledPathRegex } = validateMatcherRuleFields(raw, BARRIER_RULE_KEYS, 'FakeDriveBarrierRule');
  return {
    rule: {
      ...(record.id !== undefined ? { id: record.id as string } : {}),
      ...(record.method !== undefined ? { method: record.method as string } : {}),
      ...(record.pathPrefix !== undefined ? { pathPrefix: record.pathPrefix as string } : {}),
      ...(record.pathRegex !== undefined ? { pathRegex: record.pathRegex as string } : {}),
      ...(record.account !== undefined ? { account: record.account as string } : {}),
      ...(record.queryMatch !== undefined
        ? { queryMatch: validateStringRecord(record.queryMatch, 'queryMatch', 'FakeDriveBarrierRule') }
        : {}),
      ...(record.once !== undefined ? { once: record.once as boolean } : {}),
    },
    compiledPathRegex,
  };
}

function validateFaultRule(raw: unknown): { rule: FakeDriveFaultRule; compiledPathRegex?: RegExp } {
  const { record, compiledPathRegex } = validateMatcherRuleFields(raw, FAULT_RULE_KEYS, 'FakeDriveFaultRule');

  if (
    record.remaining !== undefined &&
    (typeof record.remaining !== 'number' || !Number.isInteger(record.remaining) || record.remaining < 0)
  ) {
    throw new ControlValidationError('FakeDriveFaultRule.remaining must be a non-negative integer');
  }
  if (
    record.delayMs !== undefined &&
    (typeof record.delayMs !== 'number' || !Number.isFinite(record.delayMs) || record.delayMs < 0)
  ) {
    throw new ControlValidationError('FakeDriveFaultRule.delayMs must be a non-negative finite number');
  }
  if (
    record.abortSocket !== undefined &&
    record.abortSocket !== 'beforeHeaders' &&
    record.abortSocket !== 'midStream'
  ) {
    throw new ControlValidationError("FakeDriveFaultRule.abortSocket must be 'beforeHeaders' or 'midStream'");
  }
  if (
    record.status !== undefined &&
    (typeof record.status !== 'number' || !Number.isInteger(record.status) || record.status < 100 || record.status > 599)
  ) {
    throw new ControlValidationError('FakeDriveFaultRule.status must be an HTTP status integer between 100 and 599');
  }
  for (const strKey of ['reason', 'message', 'corruptMd5'] as const) {
    if (record[strKey] !== undefined && typeof record[strKey] !== 'string') {
      throw new ControlValidationError(`FakeDriveFaultRule.${strKey} must be a string`);
    }
  }
  for (const strOrNumKey of ['retryAfter', 'corruptSize'] as const) {
    const val = record[strOrNumKey];
    if (
      val !== undefined &&
      typeof val !== 'string' &&
      (typeof val !== 'number' || !Number.isFinite(val))
    ) {
      throw new ControlValidationError(`FakeDriveFaultRule.${strOrNumKey} must be a string or finite number`);
    }
  }
  if (record.headers !== undefined) {
    validateStringRecord(record.headers, 'headers', 'FakeDriveFaultRule');
  }
  for (const boolKey of ['omitMd5', 'omitSize'] as const) {
    if (record[boolKey] !== undefined && typeof record[boolKey] !== 'boolean') {
      throw new ControlValidationError(`FakeDriveFaultRule.${boolKey} must be a boolean`);
    }
  }
  if (record.failAfterSideEffect !== undefined) {
    if (!isPlainObject(record.failAfterSideEffect)) {
      throw new ControlValidationError('FakeDriveFaultRule.failAfterSideEffect must be a plain object');
    }
  }

  return {
    rule: {
      ...(record.id !== undefined ? { id: record.id as string } : {}),
      ...(record.method !== undefined ? { method: record.method as string } : {}),
      ...(record.pathPrefix !== undefined ? { pathPrefix: record.pathPrefix as string } : {}),
      ...(record.pathRegex !== undefined ? { pathRegex: record.pathRegex as string } : {}),
      ...(record.account !== undefined ? { account: record.account as string } : {}),
      ...(record.queryMatch !== undefined
        ? { queryMatch: validateStringRecord(record.queryMatch, 'queryMatch', 'FakeDriveFaultRule') }
        : {}),
      ...(record.once !== undefined ? { once: record.once as boolean } : {}),
      ...(record.remaining !== undefined ? { remaining: record.remaining as number } : {}),
      ...(record.delayMs !== undefined ? { delayMs: record.delayMs as number } : {}),
      ...(record.abortSocket !== undefined
        ? { abortSocket: record.abortSocket as 'beforeHeaders' | 'midStream' }
        : {}),
      ...(record.status !== undefined ? { status: record.status as number } : {}),
      ...(record.reason !== undefined ? { reason: record.reason as string } : {}),
      ...(record.message !== undefined ? { message: record.message as string } : {}),
      ...(record.retryAfter !== undefined ? { retryAfter: record.retryAfter as string | number } : {}),
      ...(record.headers !== undefined
        ? { headers: validateStringRecord(record.headers, 'headers', 'FakeDriveFaultRule') }
        : {}),
      ...(record.body !== undefined ? { body: record.body } : {}),
      ...(record.corruptMd5 !== undefined ? { corruptMd5: record.corruptMd5 as string } : {}),
      ...(record.corruptSize !== undefined ? { corruptSize: record.corruptSize as number | string } : {}),
      ...(record.omitMd5 !== undefined ? { omitMd5: record.omitMd5 as boolean } : {}),
      ...(record.omitSize !== undefined ? { omitSize: record.omitSize as boolean } : {}),
      ...(record.failAfterSideEffect !== undefined
        ? { failAfterSideEffect: record.failAfterSideEffect as FakeDriveFaultRule['failAfterSideEffect'] }
        : {}),
    },
    compiledPathRegex,
  };
}

function serializeFaultRule(fault: InternalFault): FakeDriveFaultRule & { id: string } {
  const { compiledPathRegex: _compiled, ...publicRule } = fault;
  return publicRule;
}

async function parseControlJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRequestBody(req)).toString('utf8');
  let parsed: unknown;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    throw new ControlValidationError(
      `Invalid JSON request body: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new ControlValidationError('Control request body must be a JSON object');
  }
  return parsed;
}

interface QueryToken {
  type: 'ident' | 'string' | 'op' | 'lparen' | 'rparen' | 'lbrace' | 'rbrace';
  value: string;
}

type QueryNode =
  | { kind: 'and'; left: QueryNode; right: QueryNode }
  | { kind: 'or'; left: QueryNode; right: QueryNode }
  | { kind: 'not'; expr: QueryNode }
  | { kind: 'in'; value: string; field: string }
  | { kind: 'compare'; field: string; op: '=' | '!=' | 'contains'; value: string | boolean }
  | { kind: 'has'; field: string; key: string; value: string };

function createMockJwtIdToken(email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      email,
      email_verified: true,
      sub: `sub_${email}`,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + DEFAULT_TOKEN_EXPIRES_IN_SECONDS,
    }),
    'utf8'
  ).toString('base64url');
  return `${header}.${payload}.fake-sig`;
}

function computeMd5(buf: Buffer): string {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function computeSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toBuffer(content?: Buffer | string): Buffer {
  if (content === undefined) return Buffer.alloc(0);
  return Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
}

function tokenizeDriveQuery(input: string): QueryToken[] {
  const tokens: QueryToken[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === '{') {
      tokens.push({ type: 'lbrace', value: '{' });
      i++;
      continue;
    }
    if (ch === '}') {
      tokens.push({ type: 'rbrace', value: '}' });
      i++;
      continue;
    }
    if (ch === '!' && input[i + 1] === '=') {
      tokens.push({ type: 'op', value: '!=' });
      i += 2;
      continue;
    }
    if (ch === '=') {
      tokens.push({ type: 'op', value: '=' });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let out = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          out += input[i + 1];
          i += 2;
        } else {
          out += input[i];
          i++;
        }
      }
      if (input[i] !== quote) {
        throw new Error('Unterminated string in Drive query');
      }
      i++;
      tokens.push({ type: 'string', value: out });
      continue;
    }

    let word = '';
    while (i < input.length && /[a-zA-Z0-9_.-]/.test(input[i])) {
      word += input[i];
      i++;
    }
    if (!word) {
      throw new Error(`Unexpected character '${ch}' in Drive query`);
    }
    tokens.push({ type: 'ident', value: word });
  }

  return tokens;
}

function parseDriveQuery(raw: string): QueryNode | null {
  const tokens = tokenizeDriveQuery(raw);
  if (tokens.length === 0) return null;
  let pos = 0;

  const peek = (): QueryToken | undefined => tokens[pos];
  const consume = (): QueryToken => tokens[pos++];

  function expect(type: QueryToken['type'], value?: string): string {
    const token = consume();
    if (token?.type !== type || (value !== undefined && token.value.toLowerCase() !== value)) {
      throw new Error(`Expected ${value ?? type} in Drive query: ${raw}`);
    }
    return token.value;
  }

  function parseOr(): QueryNode {
    let left = parseAnd();
    while (peek()?.type === 'ident' && peek()!.value.toLowerCase() === 'or') {
      consume();
      const right = parseAnd();
      left = { kind: 'or', left, right };
    }
    return left;
  }

  function parseAnd(): QueryNode {
    let left = parseNot();
    while (peek()?.type === 'ident' && peek()!.value.toLowerCase() === 'and') {
      consume();
      const right = parseNot();
      left = { kind: 'and', left, right };
    }
    return left;
  }

  function parseNot(): QueryNode {
    if (peek()?.type === 'ident' && peek()!.value.toLowerCase() === 'not') {
      consume();
      return { kind: 'not', expr: parseNot() };
    }
    return parsePrimary();
  }

  function parsePrimary(): QueryNode {
    const tok = peek();
    if (!tok) {
      throw new Error('Unexpected end of Drive query');
    }
    if (tok.type === 'lparen') {
      consume();
      const inner = parseOr();
      expect('rparen');
      return inner;
    }

    if (tok.type === 'string') {
      const value = consume().value;
      expect('ident', 'in');
      const field = expect('ident');
      if (!['parents', 'owners', 'readers', 'writers'].includes(field)) {
        throw new Error(`Unsupported collection '${field}' in Drive query`);
      }
      return { kind: 'in', value, field };
    }

    if (tok.type === 'ident') {
      const field = consume().value;
      if (field === 'appProperties') {
        expect('ident', 'has');
        expect('lbrace');
        expect('ident', 'key');
        expect('op', '=');
        const key = expect('string');
        expect('ident', 'and');
        expect('ident', 'value');
        expect('op', '=');
        const value = expect('string');
        expect('rbrace');
        return { kind: 'has', field, key, value };
      }

      if (field !== 'name' && field !== 'mimeType' && field !== 'trashed') {
        throw new Error(`Unsupported field '${field}' in Drive query`);
      }
      if (field !== 'trashed' && peek()?.type === 'ident') {
        expect('ident', 'contains');
        return { kind: 'compare', field, op: 'contains', value: expect('string') };
      }
      const op = expect('op');
      if (op !== '=' && op !== '!=') throw new Error(`Unsupported operator '${op}' in Drive query`);
      if (field !== 'trashed') {
        return { kind: 'compare', field, op, value: expect('string') };
      }
      const value = expect('ident').toLowerCase();
      if (value !== 'true' && value !== 'false') throw new Error('Expected a boolean for trashed');
      return { kind: 'compare', field, op, value: value === 'true' };
    }

    throw new Error(`Unexpected token '${tok.value}' in Drive query: ${raw}`);
  }

  const query = parseOr();
  if (peek()) throw new Error(`Unexpected trailing tokens in Drive query: ${raw}`);
  return query;
}

function evaluateDriveQuery(
  node: QueryNode | null,
  file: FakeDriveFileRecord,
  requester: InternalAccount
): boolean {
  if (!node) return true;

  switch (node.kind) {
    case 'and':
      return evaluateDriveQuery(node.left, file, requester) && evaluateDriveQuery(node.right, file, requester);
    case 'or':
      return evaluateDriveQuery(node.left, file, requester) || evaluateDriveQuery(node.right, file, requester);
    case 'not':
      return !evaluateDriveQuery(node.expr, file, requester);
    case 'in': {
      if (node.field === 'parents') {
        const targetParent = node.value === 'root' ? requester.rootFolderId : node.value;
        return file.parents.includes(targetParent);
      }
      if (node.field === 'owners') {
        return file.ownerEmail === node.value.toLowerCase();
      }
      if (node.field === 'readers') {
        const target = node.value.toLowerCase();
        return (
          file.ownerEmail === target ||
          file.permissions.some(
            (p) => p.type === 'anyone' || (p.type === 'user' && p.emailAddress?.toLowerCase() === target)
          )
        );
      }
      if (node.field === 'writers') {
        const target = node.value.toLowerCase();
        return (
          file.ownerEmail === target ||
          file.permissions.some(
            (p) =>
              (p.role === 'writer' || p.role === 'owner') &&
              (p.type === 'anyone' || (p.type === 'user' && p.emailAddress?.toLowerCase() === target))
          )
        );
      }
      return false;
    }
    case 'has': {
      if (node.field === 'appProperties') {
        return file.appProperties[node.key] === node.value;
      }
      return false;
    }
    case 'compare': {
      const valStr = String(node.value);
      if (node.field === 'mimeType') {
        if (node.op === '=') return file.mimeType === valStr;
        if (node.op === '!=') return file.mimeType !== valStr;
        return file.mimeType.toLowerCase().includes(valStr.toLowerCase());
      }
      if (node.field === 'name') {
        if (node.op === '=') return file.name === valStr;
        if (node.op === '!=') return file.name !== valStr;
        return file.name.toLowerCase().includes(valStr.toLowerCase());
      }
      if (node.field === 'trashed') {
        const boolVal = node.value === true || valStr.toLowerCase() === 'true';
        return node.op === '!=' ? file.trashed !== boolVal : file.trashed === boolVal;
      }
      return false;
    }
  }
}

interface FieldMask {
  all?: boolean;
  fields: Map<string, FieldMask>;
}

function parseFieldMask(spec: string): FieldMask {
  const root: FieldMask = { fields: new Map() };
  let i = 0;

  function parseList(target: FieldMask): void {
    while (i < spec.length) {
      while (i < spec.length && (spec[i] === ' ' || spec[i] === ',' || spec[i] === '\t' || spec[i] === '\n')) {
        i++;
      }
      if (i >= spec.length || spec[i] === ')') {
        return;
      }
      if (spec[i] === '*') {
        target.all = true;
        i++;
        continue;
      }
      let name = '';
      while (i < spec.length && /[a-zA-Z0-9_/.-]/.test(spec[i])) {
        name += spec[i];
        i++;
      }
      if (!name) {
        i++;
        continue;
      }
      const segments = name.split('/');
      let cursor = target;
      for (const seg of segments) {
        let child = cursor.fields.get(seg);
        if (!child) {
          child = { fields: new Map() };
          cursor.fields.set(seg, child);
        }
        cursor = child;
      }
      while (i < spec.length && spec[i] === ' ') i++;
      if (spec[i] === '(') {
        i++;
        parseList(cursor);
        if (spec[i] === ')') i++;
      } else {
        cursor.all = true;
      }
    }
  }

  parseList(root);
  return root;
}

function applyFieldMask(value: unknown, mask: FieldMask): unknown {
  if (mask.all || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => applyFieldMask(item, mask));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, subMask] of mask.fields) {
    if (Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined) {
      out[key] = applyFieldMask(src[key], subMask);
    }
  }
  return out;
}

function projectFields(obj: Record<string, unknown>, fieldsParam: string | null): Record<string, unknown> {
  if (!fieldsParam || fieldsParam.trim() === '*' || fieldsParam.trim() === '') {
    return obj;
  }
  const mask = parseFieldMask(fieldsParam);
  return applyFieldMask(obj, mask) as Record<string, unknown>;
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipartRelated(
  body: Buffer,
  contentType: string
): { metadata: Record<string, unknown>; mediaMimeType: string; mediaBuffer: Buffer } {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch) {
    throw new Error(`Missing multipart boundary in Content-Type: ${contentType}`);
  }
  const boundary = boundaryMatch[1] ?? boundaryMatch[2];
  const delim = Buffer.from(`--${boundary}`, 'utf8');
  const headerSep = Buffer.from('\r\n\r\n', 'utf8');

  const partStarts: number[] = [];
  let searchPos = 0;
  while (searchPos < body.length) {
    const idx = body.indexOf(delim, searchPos);
    if (idx === -1) break;
    partStarts.push(idx);
    searchPos = idx + delim.length;
  }

  if (partStarts.length < 3) {
    throw new Error('Invalid multipart/related upload body: expected metadata and media parts');
  }

  const extractPart = (startIdx: number, endIdx: number): { headers: string; payload: Buffer } => {
    let offset = startIdx + delim.length;
    if (body[offset] === 0x0d && body[offset + 1] === 0x0a) {
      offset += 2;
    } else if (body[offset] === 0x0a) {
      offset += 1;
    }
    const sepIdx = body.indexOf(headerSep, offset);
    if (sepIdx === -1 || sepIdx >= endIdx) {
      throw new Error('Malformed multipart part headers');
    }
    const headers = body.subarray(offset, sepIdx).toString('utf8');
    let payloadEnd = endIdx;
    if (payloadEnd >= 2 && body[payloadEnd - 2] === 0x0d && body[payloadEnd - 1] === 0x0a) {
      payloadEnd -= 2;
    } else if (payloadEnd >= 1 && body[payloadEnd - 1] === 0x0a) {
      payloadEnd -= 1;
    }
    return {
      headers,
      payload: Buffer.from(body.subarray(sepIdx + 4, payloadEnd)),
    };
  };

  const metaPart = extractPart(partStarts[0], partStarts[1]);
  const mediaPart = extractPart(partStarts[1], partStarts[2]);
  const metadata = JSON.parse(metaPart.payload.toString('utf8')) as Record<string, unknown>;
  const mediaTypeMatch = /^content-type:\s*([^\r\n;]+)/im.exec(mediaPart.headers);
  const mediaMimeType = mediaTypeMatch?.[1]?.trim() || 'application/octet-stream';

  return {
    metadata,
    mediaMimeType,
    mediaBuffer: mediaPart.payload,
  };
}

function parseByteRanges(
  rangeHeader: string,
  totalBytes: number
): Array<{ start: number; end: number }> | null {
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return null;
  }
  const spec = trimmed.slice(6);
  const parts = spec.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0 || totalBytes <= 0) {
    return null;
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const part of parts) {
    const dashIdx = part.indexOf('-');
    if (dashIdx === -1) return null;
    const startStr = part.slice(0, dashIdx).trim();
    const endStr = part.slice(dashIdx + 1).trim();

    if (!startStr && !endStr) return null;

    if (!startStr) {
      const suffix = Number(endStr);
      if (!Number.isInteger(suffix) || suffix <= 0) continue;
      const start = Math.max(0, totalBytes - suffix);
      ranges.push({ start, end: totalBytes - 1 });
    } else {
      const start = Number(startStr);
      if (!Number.isInteger(start) || start < 0 || start >= totalBytes) continue;
      if (!endStr) {
        ranges.push({ start, end: totalBytes - 1 });
      } else {
        const rawEnd = Number(endStr);
        if (!Number.isInteger(rawEnd) || rawEnd < start) continue;
        ranges.push({ start, end: Math.min(rawEnd, totalBytes - 1) });
      }
    }
  }

  return ranges.length > 0 ? ranges : null;
}

export async function startFakeDriveServer(): Promise<FakeDriveServer> {
  const accountsByEmail = new Map<string, InternalAccount>();
  const accountsById = new Map<string, InternalAccount>();
  const tokenToEmail = new Map<string, string>();
  const refreshTokenToEmail = new Map<string, string>();
  const oauthClients = new Map<string, InternalOAuthClient>();
  const authCodes = new Map<string, InternalAuthCode>();
  const files = new Map<string, FakeDriveFileRecord>();
  const uploadSessions = new Map<string, InternalUploadSession>();
  const faults: InternalFault[] = [];
  const barriers = new Map<string, InternalBarrier>();
  const requests: RecordedDriveRequest[] = [];

  let nextIdSeq = 1;
  let nextReqSeq = 1;
  let baseUrl = '';

  function allocId(prefix: string): string {
    return `${prefix}_${nextIdSeq++}`;
  }

  function resolveAccount(accountKey: string): InternalAccount {
    const normalized = accountKey.toLowerCase().trim();
    const acc = accountsByEmail.get(normalized) ?? accountsById.get(accountKey);
    if (!acc) {
      throw new Error(`Fake Drive account not found: ${accountKey}`);
    }
    return acc;
  }

  function computeQuotaUsed(account: InternalAccount): number {
    if (account.quotaUsedOverrideBytes !== null) {
      return account.quotaUsedOverrideBytes;
    }
    let total = 0;
    for (const file of files.values()) {
      if (file.ownerEmail === account.email && file.mimeType !== GOOGLE_FOLDER_MIME) {
        total += file.sizeOverride ?? file.content.byteLength;
      }
    }
    return total;
  }

  function serializeFileResource(file: FakeDriveFileRecord): Record<string, unknown> {
    const isFolder = file.mimeType === GOOGLE_FOLDER_MIME;
    const sizeBytes = file.sizeOverride ?? file.content.byteLength;
    const md5 = isFolder ? undefined : (file.md5Override ?? computeMd5(file.content));
    const sha256 = isFolder ? undefined : (file.sha256Override ?? computeSha256(file.content));

    const resource: Record<string, unknown> = {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      parents: [...file.parents],
      trashed: file.trashed,
      appProperties: Object.keys(file.appProperties).length > 0 ? { ...file.appProperties } : undefined,
      writersCanShare: file.writersCanShare,
      capabilities: {
        canCopy: file.capabilities.canCopy ?? !isFolder,
        canShare: file.capabilities.canShare ?? true,
      },
      webViewLink: file.webViewLink,
      modifiedTime: file.modifiedTime,
    };

    if (!isFolder) {
      resource.size = String(sizeBytes);
      resource.md5Checksum = md5;
      resource.sha256Checksum = sha256;
    }
    if (file.shortcutDetails) {
      resource.shortcutDetails = { ...file.shortcutDetails };
    }
    return resource;
  }

  function recordAccountChange(
    account: InternalAccount,
    fileId: string,
    removed: boolean,
    file?: FakeDriveFileRecord
  ): void {
    const token = account.changeLog.length + 1;
    account.changeLog.push({
      token,
      fileId,
      removed,
      snapshot: !removed && file ? serializeFileResource(file) : undefined,
    });
  }

  function getDirectRole(file: FakeDriveFileRecord, email: string): 'owner' | 'writer' | 'reader' | null {
    const lower = email.toLowerCase();
    if (file.ownerEmail === lower) {
      return 'owner';
    }
    let best: 'writer' | 'reader' | null = null;
    for (const perm of file.permissions) {
      const matches =
        perm.type === 'anyone' ||
        (perm.type === 'user' && perm.emailAddress?.toLowerCase() === lower);
      if (!matches) continue;
      if (perm.role === 'owner' || perm.role === 'writer') {
        best = 'writer';
      } else if (!best && (perm.role === 'reader' || perm.role === 'commenter')) {
        best = 'reader';
      }
    }
    return best;
  }

  function getEffectiveRole(
    file: FakeDriveFileRecord,
    requesterEmail: string,
    visited = new Set<string>()
  ): 'owner' | 'writer' | 'reader' | null {
    if (visited.has(file.id)) return null;
    visited.add(file.id);

    const direct = getDirectRole(file, requesterEmail);
    if (direct === 'owner' || direct === 'writer') {
      return direct;
    }

    let best: 'writer' | 'reader' | null = direct;
    for (const parentId of file.parents) {
      const parentFile = files.get(parentId);
      if (!parentFile) continue;
      const parentRole = getEffectiveRole(parentFile, requesterEmail, visited);
      if (parentRole === 'owner' || parentRole === 'writer') {
        return 'writer';
      }
      if (parentRole === 'reader') {
        best = 'reader';
      }
    }
    return best;
  }

  function resolveParents(account: InternalAccount, parents?: string[]): string[] {
    if (!parents || parents.length === 0) {
      return [account.rootFolderId];
    }
    return parents.map((p) => (p === 'root' ? account.rootFolderId : p));
  }

  function normalizePermissions(
    perms?: Array<Omit<FakeDrivePermission, 'id'> & { id?: string }>
  ): FakeDrivePermission[] {
    if (!perms) return [];
    return perms.map((p) => ({
      id: p.id ?? allocId('perm'),
      type: p.type,
      role: p.role,
      emailAddress: p.emailAddress?.toLowerCase(),
      ...(p.deleted !== undefined ? { deleted: p.deleted } : {}),
      ...(p.expirationTime !== undefined ? { expirationTime: p.expirationTime } : {}),
      ...(p.permissionDetails !== undefined ? { permissionDetails: p.permissionDetails } : {}),
    }));
  }

  function buildErrorPayload(
    status: number,
    message: string,
    reason: string,
    isOAuth = false
  ): Record<string, unknown> {
    if (isOAuth) {
      return {
        error: reason,
        error_description: message,
      };
    }
    return {
      error: {
        code: status,
        message,
        errors: [
          {
            domain: 'global',
            reason,
            message,
          },
        ],
      },
    };
  }

  function sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=UTF-8',
      'Content-Length': String(body.byteLength),
      ...extraHeaders,
    });
    res.end(body);
  }

  function sendDriveError(
    res: http.ServerResponse,
    status: number,
    message: string,
    reason = 'invalid',
    extraHeaders?: Record<string, string>,
    isOAuth = false
  ): void {
    sendJson(res, status, buildErrorPayload(status, message, reason, isOAuth), extraHeaders);
  }

  function matchesRule(
    rule: {
      method?: string;
      pathPrefix?: string;
      pathRegex?: string;
      compiledPathRegex?: RegExp;
      account?: string;
      queryMatch?: Record<string, string>;
    },
    method: string,
    reqUrl: URL,
    account: InternalAccount | null
  ): boolean {
    if (rule.method && rule.method.toUpperCase() !== method.toUpperCase()) {
      return false;
    }
    if (rule.pathPrefix && !reqUrl.pathname.startsWith(rule.pathPrefix)) {
      return false;
    }
    if (rule.compiledPathRegex) {
      if (!rule.compiledPathRegex.test(`${reqUrl.pathname}${reqUrl.search}`)) {
        return false;
      }
    } else if (rule.pathRegex) {
      const re = new RegExp(rule.pathRegex);
      if (!re.test(`${reqUrl.pathname}${reqUrl.search}`)) {
        return false;
      }
    }
    if (rule.account) {
      const target = rule.account.toLowerCase();
      if (!account || (account.email !== target && account.accountId.toLowerCase() !== target)) {
        return false;
      }
    }
    if (rule.queryMatch) {
      for (const [k, v] of Object.entries(rule.queryMatch)) {
        if (reqUrl.searchParams.get(k) !== v) {
          return false;
        }
      }
    }
    return true;
  }

  function consumeMatchingFault(
    method: string,
    reqUrl: URL,
    account: InternalAccount | null
  ): InternalFault | null {
    for (let idx = 0; idx < faults.length; idx++) {
      const rule = faults[idx];
      if (!matchesRule(rule, method, reqUrl, account)) {
        continue;
      }
      if (rule.remaining !== undefined) {
        rule.remaining -= 1;
        if (rule.remaining <= 0) {
          faults.splice(idx, 1);
        }
      }
      return rule;
    }
    return null;
  }

  async function waitMatchingBarriers(
    method: string,
    reqUrl: URL,
    account: InternalAccount | null
  ): Promise<void> {
    const matched: InternalBarrier[] = [];
    for (const barrier of barriers.values()) {
      if (barrier.released) continue;
      if (matchesRule(barrier, method, reqUrl, account)) {
        matched.push(barrier);
      }
    }

    for (const barrier of matched) {
      if (barrier.released) continue;
      barrier.hitCount += 1;
      const waiters = barrier.hitWaiters.splice(0, barrier.hitWaiters.length);
      for (const wake of waiters) {
        wake();
      }
      await barrier.releasePromise;
      if (barrier.once) {
        barriers.delete(barrier.id);
      }
    }
  }

  function authenticateBearer(req: http.IncomingMessage): {
    account: InternalAccount | null;
    token: string | null;
    hasAuthHeader: boolean;
  } {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') {
      return { account: null, token: null, hasAuthHeader: false };
    }
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) {
      return { account: null, token: null, hasAuthHeader: true };
    }
    const token = match[1].trim();
    const email = tokenToEmail.get(token);
    if (!email) {
      return { account: null, token, hasAuthHeader: true };
    }
    const account = accountsByEmail.get(email) ?? null;
    if (!account || account.revokedTokens.has(token) || !account.accessTokens.has(token)) {
      return { account: null, token, hasAuthHeader: true };
    }
    return { account, token, hasAuthHeader: true };
  }

  function computeUserPermissionId(email: string): string {
    return `perm_user_${crypto.createHash('sha256').update(email.toLowerCase().trim()).digest('hex').slice(0, 12)}`;
  }

  function resolveGranteePermissionId(
    type: FakeDrivePermission['type'],
    emailAddress: string | undefined,
    explicitId?: string
  ): string {
    if (explicitId) return explicitId;
    if (type === 'user' && emailAddress) {
      const normalized = emailAddress.toLowerCase().trim();
      return accountsByEmail.get(normalized)?.permissionId ?? computeUserPermissionId(normalized);
    }
    return allocId('perm');
  }

  function addAccount(input: FakeDriveAccountInput): FakeDriveAccountHandle {
    const email = input.email.toLowerCase().trim();
    const accountId = input.accountId?.trim() || email;
    const displayName = input.displayName ?? email.split('@')[0];
    const permissionId = input.permissionId?.trim() || computeUserPermissionId(email);
    const rootFolderId = input.rootFolderId ?? `root_${accountId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const accessToken = input.accessToken ?? `fake_access_${allocId('tok')}`;
    const refreshToken = input.refreshToken ?? `fake_refresh_${allocId('ref')}`;
    const clientId = input.clientId ?? `fake-client-${accountId}.apps.googleusercontent.com`;
    const clientSecret = input.clientSecret ?? 'fake-client-secret';
    const quotaLimitBytes = input.quotaLimitBytes ?? DEFAULT_QUOTA_LIMIT_BYTES;

    const existing = accountsByEmail.get(email);
    if (existing) {
      for (const t of existing.accessTokens) tokenToEmail.delete(t);
      for (const r of existing.refreshTokens) refreshTokenToEmail.delete(r);
      accountsById.delete(existing.accountId);
    }

    const account: InternalAccount = {
      accountId,
      email,
      displayName,
      permissionId,
      rootFolderId,
      quotaLimitBytes,
      quotaUsedOverrideBytes: input.quotaUsedBytes ?? null,
      clientId,
      clientSecret,
      accessTokens: new Set([accessToken]),
      refreshTokens: new Set([refreshToken]),
      revokedTokens: new Set(),
      changeLog: [],
      minValidChangeToken: 1,
    };

    accountsByEmail.set(email, account);
    accountsById.set(accountId, account);
    tokenToEmail.set(accessToken, email);
    refreshTokenToEmail.set(refreshToken, email);

    if (!oauthClients.has(clientId)) {
      oauthClients.set(clientId, {
        clientId,
        clientSecret,
        type: input.clientType ?? 'desktop',
        defaultEmail: email,
      });
    }

    return {
      accountId,
      email,
      displayName,
      permissionId,
      rootFolderId,
      accessToken,
      refreshToken,
      idToken: createMockJwtIdToken(email),
      clientId,
      clientSecret,
      quotaLimitBytes,
    };
  }

  function registerOAuthClient(input: FakeDriveOAuthClientInput): void {
    oauthClients.set(input.clientId, {
      clientId: input.clientId,
      clientSecret: input.clientSecret ?? 'fake-client-secret',
      type: input.type ?? 'desktop',
      defaultEmail: input.defaultEmail?.toLowerCase().trim(),
    });
  }

  function issueAuthCode(code: string, input: FakeDriveAuthCodeInput): void {
    authCodes.set(code, {
      code,
      codeChallenge: input.codeChallenge,
      email: input.email.toLowerCase().trim(),
      clientId: input.clientId,
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      scope: input.scope ?? DEFAULT_OAUTH_SCOPE,
      used: false,
    });
  }

  function revokeAccountTokens(emailOrAccountId: string): void {
    const account = resolveAccount(emailOrAccountId);
    for (const t of account.accessTokens) {
      account.revokedTokens.add(t);
      tokenToEmail.delete(t);
    }
    account.accessTokens.clear();
    for (const r of account.refreshTokens) {
      account.revokedTokens.add(r);
      refreshTokenToEmail.delete(r);
    }
    account.refreshTokens.clear();
  }

  function expireAccessToken(token: string): void {
    const email = tokenToEmail.get(token);
    if (!email) return;
    const account = accountsByEmail.get(email);
    if (account) {
      account.accessTokens.delete(token);
      account.revokedTokens.add(token);
    }
    tokenToEmail.delete(token);
  }

  function seedFile(accountKey: string, input: SeedFakeFileInput): FakeDriveFileRecord {
    const account = resolveAccount(accountKey);
    const id = input.id ?? allocId('file');
    const content = toBuffer(input.content);
    const mimeType = input.mimeType ?? 'application/octet-stream';
    const isFolder = mimeType === GOOGLE_FOLDER_MIME;

    const record: FakeDriveFileRecord = {
      id,
      ownerEmail: account.email,
      name: input.name,
      mimeType,
      parents: resolveParents(account, input.parents),
      content,
      sizeOverride: input.sizeBytes,
      md5Override: input.md5Checksum,
      sha256Override: input.sha256Checksum,
      trashed: Boolean(input.trashed),
      appProperties: { ...(input.appProperties ?? {}) },
      permissions: normalizePermissions(input.permissions),
      writersCanShare: input.writersCanShare ?? true,
      capabilities: {
        canCopy: input.capabilities?.canCopy ?? !isFolder,
        canShare: input.capabilities?.canShare ?? true,
      },
      shortcutDetails: input.shortcutDetails,
      webViewLink: isFolder
        ? `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`
        : `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`,
      modifiedTime: input.modifiedTime ?? new Date().toISOString(),
    };

    files.set(id, record);
    if (input.recordChange !== false) {
      recordAccountChange(account, id, false, record);
    }
    return record;
  }

  function seedFolder(accountKey: string, input: SeedFakeFolderInput): FakeDriveFileRecord {
    return seedFile(accountKey, {
      id: input.id,
      name: input.name,
      mimeType: GOOGLE_FOLDER_MIME,
      parents: input.parents,
      trashed: input.trashed,
      appProperties: input.appProperties,
      permissions: input.permissions,
      writersCanShare: input.writersCanShare,
      capabilities: input.capabilities,
      recordChange: input.recordChange,
    });
  }

  function mutateFile(
    accountKey: string,
    fileId: string,
    patch: MutateFakeFilePatch
  ): FakeDriveFileRecord {
    const account = resolveAccount(accountKey);
    const file = files.get(fileId);
    if (!file) {
      throw new Error(`Fake Drive file not found: ${fileId}`);
    }
    if (patch.name !== undefined) file.name = patch.name;
    if (patch.mimeType !== undefined) file.mimeType = patch.mimeType;
    if (patch.parents !== undefined) {
      file.parents = resolveParents(account, patch.parents);
    }
    if (patch.removeParents?.length) {
      const toRemove = new Set(resolveParents(account, patch.removeParents));
      file.parents = file.parents.filter((p) => !toRemove.has(p));
    }
    if (patch.addParents?.length) {
      for (const p of resolveParents(account, patch.addParents)) {
        if (!file.parents.includes(p)) {
          file.parents.push(p);
        }
      }
    }
    if (patch.content !== undefined) {
      file.content = toBuffer(patch.content);
      file.sizeOverride = undefined;
      file.md5Override = undefined;
      file.sha256Override = undefined;
    }
    if (patch.sizeBytes !== undefined) file.sizeOverride = patch.sizeBytes;
    if (patch.md5Checksum !== undefined) file.md5Override = patch.md5Checksum;
    if (patch.trashed !== undefined) file.trashed = patch.trashed;
    if (patch.appProperties !== undefined) {
      for (const [k, v] of Object.entries(patch.appProperties)) {
        if (v === null) {
          delete file.appProperties[k];
        } else {
          file.appProperties[k] = v;
        }
      }
    }
    if (patch.writersCanShare !== undefined) file.writersCanShare = patch.writersCanShare;
    if (patch.capabilities !== undefined) {
      file.capabilities = { ...file.capabilities, ...patch.capabilities };
    }
    file.modifiedTime = new Date().toISOString();

    const owner = accountsByEmail.get(file.ownerEmail) ?? account;
    if (patch.recordChange !== false) {
      recordAccountChange(owner, file.id, false, file);
    }
    return file;
  }

  function deleteFile(accountKey: string, fileId: string, recordChange = true): void {
    const account = resolveAccount(accountKey);
    const file = files.get(fileId);
    if (!file) {
      throw new Error(`Fake Drive file not found: ${fileId}`);
    }
    files.delete(fileId);
    const owner = accountsByEmail.get(file.ownerEmail) ?? account;
    if (recordChange) {
      recordAccountChange(owner, fileId, true);
    }
  }

  function grantPermission(
    accountKey: string,
    fileId: string,
    perm: Omit<FakeDrivePermission, 'id'> & { id?: string }
  ): FakeDrivePermission {
    resolveAccount(accountKey);
    const file = files.get(fileId);
    if (!file) {
      throw new Error(`Fake Drive file not found: ${fileId}`);
    }
    const emailAddress = perm.emailAddress?.toLowerCase().trim();
    if (perm.type === 'user' && emailAddress) {
      const existing = file.permissions.find(
        (p) => p.type === 'user' && p.emailAddress?.toLowerCase() === emailAddress
      );
      if (existing) {
        existing.role = perm.role;
        return existing;
      }
    }
    const created: FakeDrivePermission = {
      ...perm,
      id: resolveGranteePermissionId(perm.type, emailAddress, perm.id),
      emailAddress,
    };
    file.permissions.push(created);
    return created;
  }

  function revokePermission(accountKey: string, fileId: string, permissionId: string): void {
    resolveAccount(accountKey);
    const file = files.get(fileId);
    if (!file) {
      throw new Error(`Fake Drive file not found: ${fileId}`);
    }
    file.permissions = file.permissions.filter((p) => p.id !== permissionId);
  }

  function expireChangeToken(accountKey: string, upToToken?: number): void {
    const account = resolveAccount(accountKey);
    const nextMin =
      upToToken !== undefined
        ? Math.max(account.minValidChangeToken, upToToken + 1)
        : account.changeLog.length + 2;
    account.minValidChangeToken = nextMin;
  }

  function expireUploadSession(uploadId: string, status: 404 | 410 = 410): void {
    const session = uploadSessions.get(uploadId);
    if (!session) return;
    session.status = 'expired';
    session.expiredStatus = status;
  }

  function addFault(rule: FakeDriveFaultRule): string {
    const { rule: validated, compiledPathRegex } = validateFaultRule(rule);
    const id = validated.id ?? allocId('fault');
    const remaining = validated.remaining ?? (validated.once ? 1 : undefined);
    faults.push({ ...validated, id, remaining, compiledPathRegex });
    return id;
  }

  function removeFault(id: string): boolean {
    const idx = faults.findIndex((f) => f.id === id);
    if (idx === -1) return false;
    faults.splice(idx, 1);
    return true;
  }

  function clearFaults(): void {
    faults.length = 0;
  }

  function addBarrier(rule: FakeDriveBarrierRule): string {
    const { rule: validated, compiledPathRegex } = validateBarrierRule(rule);
    const id = validated.id ?? allocId('barrier');
    let resolveRelease!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    barriers.set(id, {
      ...validated,
      id,
      once: validated.once ?? true,
      hitCount: 0,
      released: false,
      releasePromise,
      resolveRelease,
      hitWaiters: [],
      compiledPathRegex,
    });
    return id;
  }

  function waitForBarrierHit(id: string, timeoutMs = 5000): Promise<void> {
    const barrier = barriers.get(id);
    if (!barrier) {
      return Promise.reject(new Error(`Barrier not found: ${id}`));
    }
    if (barrier.hitCount > 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = barrier.hitWaiters.indexOf(onHit);
        if (idx !== -1) barrier.hitWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for barrier hit: ${id}`));
      }, timeoutMs);
      timer.unref?.();
      const onHit = () => {
        clearTimeout(timer);
        resolve();
      };
      barrier.hitWaiters.push(onHit);
    });
  }

  function releaseBarrier(id: string): boolean {
    const barrier = barriers.get(id);
    if (!barrier) return false;
    barrier.released = true;
    barrier.resolveRelease();
    barriers.delete(id);
    return true;
  }

  function releaseAllBarriers(): void {
    for (const barrier of Array.from(barriers.values())) {
      barrier.released = true;
      barrier.resolveRelease();
    }
    barriers.clear();
  }

  function getRequests(filter?: {
    method?: string;
    pathPrefix?: string;
    account?: string;
  }): RecordedDriveRequest[] {
    return requests.filter((r) => {
      if (filter?.method && r.method.toUpperCase() !== filter.method.toUpperCase()) return false;
      if (filter?.pathPrefix && !r.path.startsWith(filter.pathPrefix)) return false;
      if (filter?.account && r.accountEmail !== filter.account.toLowerCase()) return false;
      return true;
    });
  }

  function clearRequests(): void {
    requests.length = 0;
  }

  function getState(): FakeDriveStateSnapshot {
    return {
      accounts: Array.from(accountsByEmail.values()).map((a) => ({
        accountId: a.accountId,
        email: a.email,
        displayName: a.displayName,
        permissionId: a.permissionId,
        rootFolderId: a.rootFolderId,
        quotaLimitBytes: a.quotaLimitBytes,
        quotaUsedBytes: computeQuotaUsed(a),
        startPageToken: String(a.changeLog.length + 1),
        minValidChangeToken: a.minValidChangeToken,
        changeCount: a.changeLog.length,
      })),
      files: Array.from(files.values()).map((f) => ({
        id: f.id,
        ownerEmail: f.ownerEmail,
        name: f.name,
        mimeType: f.mimeType,
        parents: [...f.parents],
        size: f.sizeOverride ?? f.content.byteLength,
        md5Checksum: f.mimeType === GOOGLE_FOLDER_MIME ? undefined : (f.md5Override ?? computeMd5(f.content)),
        trashed: f.trashed,
        appProperties: { ...f.appProperties },
        permissions: f.permissions.map((p) => ({ ...p })),
        writersCanShare: f.writersCanShare,
      })),
      uploadSessions: Array.from(uploadSessions.values()).map((s) => ({
        uploadId: s.uploadId,
        ownerEmail: s.ownerEmail,
        name: s.name,
        receivedBytes: s.receivedBytes,
        totalBytes: s.declaredTotalBytes,
        status: s.status,
        completedFileId: s.completedFileId,
      })),
      faults: faults.map(serializeFaultRule),
      barriers: Array.from(barriers.values()).map((b) => ({
        id: b.id,
        hitCount: b.hitCount,
        released: b.released,
        once: b.once,
      })),
    };
  }

  function reset(): void {
    releaseAllBarriers();
    accountsByEmail.clear();
    accountsById.clear();
    tokenToEmail.clear();
    refreshTokenToEmail.clear();
    oauthClients.clear();
    authCodes.clear();
    files.clear();
    uploadSessions.clear();
    faults.length = 0;
    requests.length = 0;
    nextIdSeq = 1;
    nextReqSeq = 1;
  }

  async function handleControlRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL
  ): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = reqUrl.pathname;

    if (pathname === '/_control/reset' && method === 'POST') {
      reset();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/_control/state' && method === 'GET') {
      sendJson(res, 200, getState());
      return;
    }

    if (pathname === '/_control/requests') {
      if (method === 'GET') {
        const list = getRequests({
          method: reqUrl.searchParams.get('method') ?? undefined,
          pathPrefix: reqUrl.searchParams.get('pathPrefix') ?? undefined,
          account: reqUrl.searchParams.get('account') ?? undefined,
        });
        sendJson(res, 200, { requests: list });
        return;
      }
      if (method === 'DELETE') {
        clearRequests();
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (pathname === '/_control/accounts' && method === 'POST') {
      const body = await parseControlJsonObject(req);
      let handled = false;
      if (body.oauthClient !== undefined) {
        if (!isPlainObject(body.oauthClient) || typeof body.oauthClient.clientId !== 'string' || !body.oauthClient.clientId.trim()) {
          throw new ControlValidationError('oauthClient must be an object with a non-empty clientId string');
        }
        registerOAuthClient(body.oauthClient as unknown as FakeDriveOAuthClientInput);
        handled = true;
      }
      if (body.authCode !== undefined) {
        if (
          !isPlainObject(body.authCode) ||
          typeof body.authCode.code !== 'string' ||
          !body.authCode.code.trim() ||
          typeof body.authCode.email !== 'string' ||
          !body.authCode.email.trim()
        ) {
          throw new ControlValidationError('authCode must be an object with non-empty code and email strings');
        }
        const ac = body.authCode as unknown as FakeDriveAuthCodeInput & { code: string };
        issueAuthCode(ac.code, ac);
        handled = true;
      }
      let account: FakeDriveAccountHandle | undefined;
      if (body.email !== undefined) {
        if (typeof body.email !== 'string' || !body.email.trim()) {
          throw new ControlValidationError('email must be a non-empty string');
        }
        account = addAccount(body as unknown as FakeDriveAccountInput);
        handled = true;
      }
      if (!handled) {
        throw new ControlValidationError('/_control/accounts requires email, oauthClient, or authCode');
      }
      sendJson(res, 200, { ok: true, account });
      return;
    }

    if (pathname === '/_control/faults') {
      if (method === 'GET') {
        sendJson(res, 200, { faults: faults.map(serializeFaultRule) });
        return;
      }
      if (method === 'POST') {
        const rule = await parseControlJsonObject(req);
        const id = addFault(rule as unknown as FakeDriveFaultRule);
        sendJson(res, 200, { ok: true, id });
        return;
      }
      if (method === 'DELETE') {
        clearFaults();
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    const faultIdMatch = /^\/_control\/faults\/([^/]+)$/.exec(pathname);
    if (faultIdMatch && method === 'DELETE') {
      const removed = removeFault(decodeURIComponent(faultIdMatch[1]));
      sendJson(res, removed ? 200 : 404, { ok: removed });
      return;
    }

    if (pathname === '/_control/barriers') {
      if (method === 'GET') {
        sendJson(res, 200, {
          barriers: Array.from(barriers.values()).map((b) => ({
            id: b.id,
            hitCount: b.hitCount,
            released: b.released,
            once: b.once,
          })),
        });
        return;
      }
      if (method === 'POST') {
        const rule = await parseControlJsonObject(req);
        const id = addBarrier(rule as unknown as FakeDriveBarrierRule);
        sendJson(res, 200, { ok: true, id });
        return;
      }
      if (method === 'DELETE') {
        releaseAllBarriers();
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    const releaseMatch = /^\/_control\/barriers\/([^/]+)\/release$/.exec(pathname);
    if (releaseMatch && method === 'POST') {
      const released = releaseBarrier(decodeURIComponent(releaseMatch[1]));
      sendJson(res, released ? 200 : 404, { ok: released });
      return;
    }

    if (pathname === '/_control/mutate' && method === 'POST') {
      const body = await parseControlJsonObject(req);
      const action = String(body.action ?? '');
      const accountKey = typeof body.account === 'string' ? body.account : '';

      switch (action) {
        case 'seed_file': {
          const rawContent =
            typeof body.contentBase64 === 'string'
              ? Buffer.from(body.contentBase64, 'base64')
              : (body.content as string | undefined);
          const created = seedFile(accountKey, {
            ...(body as unknown as SeedFakeFileInput),
            content: rawContent,
          });
          sendJson(res, 200, { ok: true, file: serializeFileResource(created) });
          return;
        }
        case 'seed_folder': {
          const created = seedFolder(accountKey, body as unknown as SeedFakeFolderInput);
          sendJson(res, 200, { ok: true, file: serializeFileResource(created) });
          return;
        }
        case 'update_file': {
          const fileId = String(body.fileId ?? '');
          const patch = (body.patch ?? body) as MutateFakeFilePatch;
          const updated = mutateFile(accountKey, fileId, patch);
          sendJson(res, 200, { ok: true, file: serializeFileResource(updated) });
          return;
        }
        case 'delete_file': {
          deleteFile(accountKey, String(body.fileId ?? ''), body.recordChange !== false);
          sendJson(res, 200, { ok: true });
          return;
        }
        case 'grant_permission': {
          const perm = grantPermission(
            accountKey,
            String(body.fileId ?? ''),
            body.permission as Omit<FakeDrivePermission, 'id'> & { id?: string }
          );
          sendJson(res, 200, { ok: true, permission: perm });
          return;
        }
        case 'revoke_permission': {
          revokePermission(accountKey, String(body.fileId ?? ''), String(body.permissionId ?? ''));
          sendJson(res, 200, { ok: true });
          return;
        }
        case 'expire_change_token': {
          expireChangeToken(
            accountKey,
            typeof body.upToToken === 'number' ? body.upToToken : undefined
          );
          sendJson(res, 200, { ok: true });
          return;
        }
        case 'expire_upload_session': {
          expireUploadSession(
            String(body.uploadId ?? ''),
            body.status === 404 ? 404 : 410
          );
          sendJson(res, 200, { ok: true });
          return;
        }
        case 'revoke_token': {
          if (typeof body.token === 'string') {
            expireAccessToken(body.token);
          } else {
            revokeAccountTokens(accountKey);
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        default:
          sendJson(res, 400, { error: `Unknown mutate action: ${action}` });
          return;
      }
    }

    sendJson(res, 404, { error: `Unknown control route: ${method} ${pathname}` });
  }

  async function handleOAuthRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL
  ): Promise<boolean> {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = reqUrl.pathname;

    if (pathname === '/o/oauth2/v2/auth' || pathname === '/oauth2/v2/auth') {
      const clientId = reqUrl.searchParams.get('client_id') ?? '';
      const client = oauthClients.get(clientId);
      if (client?.type === 'web') {
        res.writeHead(302, {
          Location: `${baseUrl}/signin/oauth/error?authError=ChVyZWRpcmVjdF91cmlfbWlzbWF0Y2g`,
        });
        res.end();
        return true;
      }
      if (client?.type === 'invalid') {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=UTF-8' });
        res.end('<html><body>Error: invalid_client</body></html>');
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' });
      res.end('<html><body>Fake Google OAuth consent screen</body></html>');
      return true;
    }

    if (pathname === '/signin/oauth/error') {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=UTF-8' });
      res.end('<html><body>Error 400: redirect_uri_mismatch</body></html>');
      return true;
    }

    if (pathname === '/token' && method === 'POST') {
      const rawBody = (await readRequestBody(req)).toString('utf8');
      const params = new URLSearchParams(rawBody);
      const grantType = params.get('grant_type');
      let clientId = params.get('client_id') ?? '';
      let clientSecret = params.get('client_secret') ?? '';

      const rawAuth = req.headers.authorization;
      if (typeof rawAuth === 'string' && rawAuth.startsWith('Basic ')) {
        const decoded = Buffer.from(rawAuth.slice(6).trim(), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep !== -1) {
          if (!clientId) clientId = decoded.slice(0, sep);
          if (!clientSecret) clientSecret = decoded.slice(sep + 1);
        }
      }

      const registeredClient = oauthClients.get(clientId);
      if (registeredClient?.type === 'invalid') {
        sendDriveError(res, 401, 'The OAuth client was not found.', 'invalid_client', undefined, true);
        return true;
      }
      if (registeredClient && clientSecret && registeredClient.clientSecret !== clientSecret) {
        sendDriveError(res, 401, 'Unauthorized', 'invalid_client', undefined, true);
        return true;
      }

      if (grantType === 'authorization_code') {
        const code = params.get('code') ?? '';
        const authCode = authCodes.get(code);
        if (!authCode || authCode.used) {
          sendDriveError(res, 400, 'Bad Request: invalid authorization code', 'invalid_grant', undefined, true);
          return true;
        }
        if (authCode.clientId && clientId && authCode.clientId !== clientId) {
          sendDriveError(res, 400, 'Client mismatch for authorization code', 'invalid_grant', undefined, true);
          return true;
        }
        if (authCode.codeChallenge &&
          crypto.createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url') !== authCode.codeChallenge) {
          sendDriveError(res, 400, 'Invalid code verifier', 'invalid_grant', undefined, true);
          return true;
        }
        authCode.used = true;

        let account = accountsByEmail.get(authCode.email);
        if (!account) {
          addAccount({
            email: authCode.email,
            clientId: clientId || undefined,
            clientSecret: clientSecret || undefined,
            accessToken: authCode.accessToken,
            refreshToken: authCode.refreshToken,
          });
          account = accountsByEmail.get(authCode.email)!;
        }

        const accessToken = authCode.accessToken ?? `fake_access_${allocId('tok')}`;
        const refreshToken = authCode.refreshToken ?? `fake_refresh_${allocId('ref')}`;
        account.accessTokens.add(accessToken);
        account.refreshTokens.add(refreshToken);
        tokenToEmail.set(accessToken, account.email);
        refreshTokenToEmail.set(refreshToken, account.email);

        sendJson(res, 200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: DEFAULT_TOKEN_EXPIRES_IN_SECONDS,
          scope: authCode.scope,
          token_type: 'Bearer',
          id_token: createMockJwtIdToken(account.email),
        });
        return true;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = params.get('refresh_token') ?? '';
        const email = refreshTokenToEmail.get(refreshToken);
        const account = email ? accountsByEmail.get(email) : undefined;
        if (!account || account.revokedTokens.has(refreshToken) || !account.refreshTokens.has(refreshToken)) {
          sendDriveError(res, 400, 'Token has been expired or revoked.', 'invalid_grant', undefined, true);
          return true;
        }

        const newAccessToken = `fake_access_${allocId('tok')}`;
        account.accessTokens.add(newAccessToken);
        tokenToEmail.set(newAccessToken, account.email);

        sendJson(res, 200, {
          access_token: newAccessToken,
          expires_in: DEFAULT_TOKEN_EXPIRES_IN_SECONDS,
          scope: DEFAULT_OAUTH_SCOPE,
          token_type: 'Bearer',
          id_token: createMockJwtIdToken(account.email),
        });
        return true;
      }

      sendDriveError(res, 400, `Unsupported grant_type: ${grantType}`, 'unsupported_grant_type', undefined, true);
      return true;
    }

    if (pathname === '/tokeninfo' && (method === 'POST' || method === 'GET')) {
      const auth = authenticateBearer(req);
      let token = auth.token ?? reqUrl.searchParams.get('access_token');
      if (!token && method === 'POST') {
        const rawBody = (await readRequestBody(req)).toString('utf8');
        token = new URLSearchParams(rawBody).get('access_token');
      }
      const email = token ? tokenToEmail.get(token) : undefined;
      const account = email ? accountsByEmail.get(email) : undefined;
      if (!token || !account || account.revokedTokens.has(token) || !account.accessTokens.has(token)) {
        sendDriveError(res, 400, 'Invalid Value', 'invalid_token', undefined, true);
        return true;
      }
      sendJson(res, 200, {
        azp: account.clientId,
        aud: account.clientId,
        sub: `sub_${account.email}`,
        scope: DEFAULT_OAUTH_SCOPE,
        exp: String(Math.floor(Date.now() / 1000) + DEFAULT_TOKEN_EXPIRES_IN_SECONDS),
        expires_in: String(DEFAULT_TOKEN_EXPIRES_IN_SECONDS),
        email: account.email,
        email_verified: 'true',
        access_type: 'offline',
      });
      return true;
    }

    if (pathname === '/revoke' && method === 'POST') {
      const rawBody = (await readRequestBody(req)).toString('utf8');
      const token = reqUrl.searchParams.get('token') ?? new URLSearchParams(rawBody).get('token');
      if (!token) {
        sendDriveError(res, 400, 'Missing token parameter', 'invalid_request', undefined, true);
        return true;
      }
      const accessEmail = tokenToEmail.get(token);
      if (accessEmail) {
        expireAccessToken(token);
        sendJson(res, 200, {});
        return true;
      }
      const refreshEmail = refreshTokenToEmail.get(token);
      if (refreshEmail) {
        const account = accountsByEmail.get(refreshEmail);
        if (account) {
          account.refreshTokens.delete(token);
          account.revokedTokens.add(token);
        }
        refreshTokenToEmail.delete(token);
        sendJson(res, 200, {});
        return true;
      }
      sendDriveError(res, 400, 'Token is not valid', 'invalid_token', undefined, true);
      return true;
    }

    return false;
  }

  function applyUploadResponseOverrides(
    payload: Record<string, unknown>,
    fault: InternalFault | null
  ): Record<string, unknown> {
    if (!fault) return payload;
    const out = { ...payload };
    if (fault.corruptMd5 !== undefined) {
      out.md5Checksum = fault.corruptMd5;
    }
    if (fault.corruptSize !== undefined) {
      out.size = String(fault.corruptSize);
    }
    if (fault.omitMd5) {
      delete out.md5Checksum;
    }
    if (fault.omitSize) {
      delete out.size;
    }
    return out;
  }

  async function handleUploadRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL,
    authAccount: InternalAccount | null,
    responseFault: InternalFault | null
  ): Promise<void> {
    const method = (req.method || 'POST').toUpperCase();
    const uploadType = reqUrl.searchParams.get('uploadType');
    const uploadId = reqUrl.searchParams.get('upload_id');
    const fieldsParam = reqUrl.searchParams.get('fields');

    if (method === 'POST' && uploadType === 'multipart') {
      if (!authAccount) {
        sendDriveError(res, 401, 'Invalid Credentials', 'authError');
        return;
      }
      const contentType = String(req.headers['content-type'] ?? '');
      const rawBody = await readRequestBody(req);
      let parsed: { metadata: Record<string, unknown>; mediaMimeType: string; mediaBuffer: Buffer };
      try {
        parsed = parseMultipartRelated(rawBody, contentType);
      } catch (err) {
        sendDriveError(res, 400, err instanceof Error ? err.message : String(err), 'badRequest');
        return;
      }

      const meta = parsed.metadata;
      const mimeType =
        typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : parsed.mediaMimeType;
      const file = seedFile(authAccount.email, {
        name: typeof meta.name === 'string' && meta.name ? meta.name : 'Untitled',
        mimeType,
        parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : undefined,
        content: parsed.mediaBuffer,
        appProperties:
          meta.appProperties && typeof meta.appProperties === 'object'
            ? (meta.appProperties as Record<string, string>)
            : undefined,
      });

      const projected = projectFields(
        applyUploadResponseOverrides(serializeFileResource(file), responseFault),
        fieldsParam
      );
      sendJson(res, 200, projected);
      return;
    }

    if (method === 'POST' && uploadType === 'resumable') {
      if (!authAccount) {
        sendDriveError(res, 401, 'Invalid Credentials', 'authError');
        return;
      }
      const rawBody = (await readRequestBody(req)).toString('utf8');
      const meta = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const xMime = req.headers['x-upload-content-type'];
      const xLen = req.headers['x-upload-content-length'];
      const mimeType =
        typeof xMime === 'string' && xMime
          ? xMime
          : typeof meta.mimeType === 'string' && meta.mimeType
            ? meta.mimeType
            : 'application/octet-stream';
      const parsedTotal = typeof xLen === 'string' && xLen !== '' ? Number(xLen) : NaN;
      const declaredTotalBytes = Number.isSafeInteger(parsedTotal) && parsedTotal >= 0 ? parsedTotal : null;

      const sessionId = allocId('upload');
      const session: InternalUploadSession = {
        uploadId: sessionId,
        ownerEmail: authAccount.email,
        name: typeof meta.name === 'string' && meta.name ? meta.name : 'Untitled',
        mimeType,
        parents: resolveParents(
          authAccount,
          Array.isArray(meta.parents) ? (meta.parents as string[]) : undefined
        ),
        appProperties:
          meta.appProperties && typeof meta.appProperties === 'object'
            ? { ...(meta.appProperties as Record<string, string>) }
            : {},
        fields: fieldsParam,
        declaredTotalBytes,
        buffer: Buffer.alloc(0),
        receivedBytes: 0,
        status: 'open',
        expiredStatus: 410,
      };
      uploadSessions.set(sessionId, session);

      const location = `${baseUrl}/upload/drive/v3/files?uploadType=resumable&upload_id=${encodeURIComponent(sessionId)}`;
      res.writeHead(200, {
        Location: location,
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    if ((method === 'PUT' || method === 'DELETE') && uploadId) {
      const session = uploadSessions.get(uploadId);
      if (!session) {
        sendDriveError(res, 404, `Upload session not found: ${uploadId}`, 'notFound');
        return;
      }

      if (req.headers.authorization) {
        if (!authAccount || authAccount.email !== session.ownerEmail) {
          sendDriveError(res, 401, 'Invalid Credentials', 'authError');
          return;
        }
      }

      if (method === 'DELETE') {
        session.status = 'cancelled';
        session.expiredStatus = 410;
        res.writeHead(204);
        res.end();
        return;
      }

      if (session.status === 'expired' || session.status === 'cancelled') {
        sendDriveError(res, session.expiredStatus, 'Upload session expired or cancelled', 'notFound');
        return;
      }

      const contentRange =
        typeof req.headers['content-range'] === 'string' ? req.headers['content-range'].trim() : '';

      const probeMatch = /^bytes\s+\*\/(\d+|\*)$/i.exec(contentRange);
      if (probeMatch) {
        await readRequestBody(req);
        if (session.status === 'completed' && session.completedFileId) {
          const completedFile = files.get(session.completedFileId);
          if (completedFile) {
            const projected = projectFields(
              applyUploadResponseOverrides(serializeFileResource(completedFile), responseFault),
              session.fields
            );
            sendJson(res, 200, projected);
            return;
          }
        }
        const headers: Record<string, string> = { 'Content-Length': '0' };
        if (session.receivedBytes > 0) {
          headers.Range = `bytes=0-${session.receivedBytes - 1}`;
        }
        res.writeHead(308, headers);
        res.end();
        return;
      }

      if (session.status === 'completed' && session.completedFileId) {
        await readRequestBody(req);
        const completedFile = files.get(session.completedFileId);
        if (completedFile) {
          const projected = projectFields(
            applyUploadResponseOverrides(serializeFileResource(completedFile), responseFault),
            session.fields
          );
          sendJson(res, 200, projected);
          return;
        }
      }

      const body = await readRequestBody(req);

      const finalizeSession = (finalBuffer: Buffer): void => {
        const created = seedFile(session.ownerEmail, {
          name: session.name,
          mimeType: session.mimeType,
          parents: session.parents,
          content: finalBuffer,
          appProperties: session.appProperties,
        });
        session.buffer = finalBuffer;
        session.receivedBytes = finalBuffer.byteLength;
        session.status = 'completed';
        session.completedFileId = created.id;
        const projected = projectFields(
          applyUploadResponseOverrides(serializeFileResource(created), responseFault),
          session.fields
        );
        sendJson(res, 200, projected);
      };

      if (!contentRange) {
        finalizeSession(body);
        return;
      }

      const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
      if (!rangeMatch) {
        sendDriveError(res, 400, `Invalid Content-Range header: ${contentRange}`, 'badRequest');
        return;
      }

      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const total = rangeMatch[3] === '*' ? session.declaredTotalBytes : Number(rangeMatch[3]);
      const expectedChunkLen = end - start + 1;

      if (body.byteLength !== expectedChunkLen) {
        sendDriveError(
          res,
          400,
          `Chunk body length (${body.byteLength}) does not match Content-Range length (${expectedChunkLen})`,
          'badRequest'
        );
        return;
      }

      if (start > session.receivedBytes) {
        const headers: Record<string, string> = { 'Content-Length': '0' };
        if (session.receivedBytes > 0) {
          headers.Range = `bytes=0-${session.receivedBytes - 1}`;
        }
        res.writeHead(308, headers);
        res.end();
        return;
      }

      const nextEnd = Math.max(session.receivedBytes, end + 1);
      if (session.buffer.byteLength < nextEnd) {
        const grown = Buffer.alloc(nextEnd);
        session.buffer.copy(grown, 0, 0, session.receivedBytes);
        session.buffer = grown;
      }
      body.copy(session.buffer, start);
      session.receivedBytes = nextEnd;

      if (total !== null && session.receivedBytes >= total) {
        finalizeSession(Buffer.from(session.buffer.subarray(0, total)));
        return;
      }

      res.writeHead(308, {
        Range: `bytes=0-${session.receivedBytes - 1}`,
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    sendDriveError(res, 400, `Unsupported upload request: ${method} ${reqUrl.pathname}${reqUrl.search}`, 'badRequest');
  }

  async function handleDriveApiRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    reqUrl: URL,
    account: InternalAccount,
    responseFault: InternalFault | null,
    recordEntry?: RecordedDriveRequest
  ): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = reqUrl.pathname;
    const fieldsParam = reqUrl.searchParams.get('fields');

    if (pathname === '/drive/v3/about' && method === 'GET') {
      const used = computeQuotaUsed(account);
      const aboutData: Record<string, unknown> = {
        kind: 'drive#about',
        user: {
          kind: 'drive#user',
          displayName: account.displayName,
          emailAddress: account.email,
          permissionId: account.permissionId,
          me: true,
        },
        storageQuota: {
          limit: String(account.quotaLimitBytes),
          usage: String(used),
          usageInDrive: String(used),
          usageInDriveTrash: '0',
        },
      };
      sendJson(res, 200, projectFields(aboutData, fieldsParam));
      return;
    }

    if (pathname === '/drive/v3/changes/startPageToken' && method === 'GET') {
      sendJson(res, 200, {
        kind: 'drive#startPageToken',
        startPageToken: String(account.changeLog.length + 1),
      });
      return;
    }

    if (pathname === '/drive/v3/changes' && method === 'GET') {
      const rawPageToken = reqUrl.searchParams.get('pageToken');
      const tokenNum = rawPageToken ? Number(rawPageToken) : NaN;
      if (!Number.isInteger(tokenNum) || tokenNum < 1) {
        sendDriveError(res, 400, 'Invalid pageToken', 'invalid');
        return;
      }
      if (tokenNum < account.minValidChangeToken) {
        sendDriveError(res, 410, 'Start page token is no longer valid.', 'invalid');
        return;
      }

      const rawPageSize = Number(reqUrl.searchParams.get('pageSize') ?? '100');
      const pageSize = Number.isInteger(rawPageSize) && rawPageSize > 0 ? Math.min(rawPageSize, 1000) : 100;
      const startIndex = tokenNum - 1;
      const slice = account.changeLog.slice(startIndex, startIndex + pageSize);
      const nextIndex = startIndex + slice.length;
      const hasMore = nextIndex < account.changeLog.length;

      const payload: Record<string, unknown> = {
        kind: 'drive#changeList',
        changes: slice.map((entry) => ({
          kind: 'drive#change',
          changeType: 'file',
          fileId: entry.fileId,
          removed: entry.removed,
          ...(entry.removed ? {} : { file: entry.snapshot }),
        })),
      };
      if (hasMore) {
        payload.nextPageToken = String(nextIndex + 1);
      } else {
        payload.newStartPageToken = String(account.changeLog.length + 1);
      }
      sendJson(res, 200, projectFields(payload, fieldsParam));
      return;
    }

    if (pathname === '/drive/v3/files') {
      if (method === 'GET') {
        const q = reqUrl.searchParams.get('q') ?? '';
        let ast: QueryNode | null = null;
        try {
          ast = parseDriveQuery(q);
        } catch (err) {
          sendDriveError(res, 400, err instanceof Error ? err.message : String(err), 'invalid');
          return;
        }

        const matched: FakeDriveFileRecord[] = [];
        for (const file of files.values()) {
          if (getEffectiveRole(file, account.email) === null) {
            continue;
          }
          if (evaluateDriveQuery(ast, file, account)) {
            matched.push(file);
          }
        }

        const rawPageSize = Number(reqUrl.searchParams.get('pageSize') ?? '100');
        const pageSize = Number.isInteger(rawPageSize) && rawPageSize > 0 ? Math.min(rawPageSize, 1000) : 100;
        const rawPageToken = reqUrl.searchParams.get('pageToken');
        const offset = rawPageToken ? Number(rawPageToken) : 0;
        if (!Number.isInteger(offset) || offset < 0) {
          sendDriveError(res, 400, 'Invalid pageToken', 'invalid');
          return;
        }

        const page = matched.slice(offset, offset + pageSize);
        const nextOffset = offset + page.length;
        const payload: Record<string, unknown> = {
          kind: 'drive#fileList',
          files: page.map((f) => serializeFileResource(f)),
        };
        if (nextOffset < matched.length) {
          payload.nextPageToken = String(nextOffset);
        }
        sendJson(res, 200, projectFields(payload, fieldsParam));
        return;
      }

      if (method === 'POST') {
        const rawBody = (await readRequestBody(req)).toString('utf8');
        const meta = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const created = seedFile(account.email, {
          name: typeof meta.name === 'string' && meta.name ? meta.name : 'Untitled',
          mimeType: typeof meta.mimeType === 'string' && meta.mimeType ? meta.mimeType : 'application/octet-stream',
          parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : undefined,
          trashed: Boolean(meta.trashed),
          appProperties:
            meta.appProperties && typeof meta.appProperties === 'object'
              ? (meta.appProperties as Record<string, string>)
              : undefined,
        });
        sendJson(res, 200, projectFields(serializeFileResource(created), fieldsParam));
        return;
      }
    }

    const copyMatch = /^\/drive\/v3\/files\/([^/]+)\/copy$/.exec(pathname);
    if (copyMatch && method === 'POST') {
      const sourceId = decodeURIComponent(copyMatch[1]);
      const sourceFile = files.get(sourceId);
      if (!sourceFile) {
        sendDriveError(res, 404, `File not found: ${sourceId}`, 'notFound');
        return;
      }
      const role = getEffectiveRole(sourceFile, account.email);
      if (!role) {
        sendDriveError(res, 404, `File not found: ${sourceId}`, 'notFound');
        return;
      }
      if (sourceFile.capabilities.canCopy === false || sourceFile.mimeType === GOOGLE_FOLDER_MIME) {
        sendDriveError(res, 403, 'This file cannot be copied.', 'cannotCopyFile');
        return;
      }

      const rawBody = (await readRequestBody(req)).toString('utf8');
      const body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const parents = Array.isArray(body.parents) ? (body.parents as string[]) : [account.rootFolderId];
      for (const pid of parents) {
        if (pid === 'root' || pid === account.rootFolderId) continue;
        const destFolder = files.get(pid);
        const destRole = destFolder ? getEffectiveRole(destFolder, account.email) : null;
        if (destRole !== 'owner' && destRole !== 'writer') {
          sendDriveError(res, 404, `Parent folder not found: ${pid}`, 'notFound');
          return;
        }
      }

      const copied = seedFile(account.email, {
        name: typeof body.name === 'string' && body.name ? body.name : `Copy of ${sourceFile.name}`,
        mimeType: sourceFile.mimeType,
        parents,
        content: Buffer.from(sourceFile.content),
        sizeBytes: sourceFile.sizeOverride,
        md5Checksum: sourceFile.md5Override,
        sha256Checksum: sourceFile.sha256Override,
        appProperties:
          body.appProperties && typeof body.appProperties === 'object'
            ? (body.appProperties as Record<string, string>)
            : { ...sourceFile.appProperties },
      });

      if (responseFault?.failAfterSideEffect) {
        if (responseFault.failAfterSideEffect.abortSocket === 'beforeHeaders') {
          req.socket.destroy();
          return;
        }
        sendDriveError(
          res,
          responseFault.failAfterSideEffect.status ?? 500,
          responseFault.failAfterSideEffect.message ?? 'Injected failure after copy side effect',
          responseFault.failAfterSideEffect.reason ?? 'backendError'
        );
        return;
      }

      sendJson(
        res,
        200,
        projectFields(applyUploadResponseOverrides(serializeFileResource(copied), responseFault), fieldsParam)
      );
      return;
    }

    const permCollectionMatch = /^\/drive\/v3\/files\/([^/]+)\/permissions$/.exec(pathname);
    if (permCollectionMatch) {
      const targetId = decodeURIComponent(permCollectionMatch[1]);
      if (targetId === 'root' || targetId === account.rootFolderId) {
        if (method === 'POST') {
          sendDriveError(res, 403, 'Cannot share My Drive root folder', 'cannotShareRoot');
          return;
        }
        if (method === 'GET') {
          sendJson(
            res,
            200,
            projectFields(
              {
                kind: 'drive#permissionList',
                permissions: [{ id: 'owner', type: 'user', role: 'owner', emailAddress: account.email }],
              },
              fieldsParam
            )
          );
          return;
        }
      }

      const file = files.get(targetId);
      if (!file) {
        sendDriveError(res, 404, `File not found: ${targetId}`, 'notFound');
        return;
      }
      const role = getEffectiveRole(file, account.email);
      if (!role) {
        sendDriveError(res, 404, `File not found: ${targetId}`, 'notFound');
        return;
      }

      if (method === 'GET') {
        const ownerPerm: FakeDrivePermission = {
          id: `owner_${file.ownerEmail}`,
          type: 'user',
          role: 'owner',
          emailAddress: file.ownerEmail,
        };
        const allPermissions = [ownerPerm, ...file.permissions];
        const rawPageSize = Number(reqUrl.searchParams.get('pageSize') ?? '100');
        const pageSize = Number.isInteger(rawPageSize) && rawPageSize > 0 ? Math.min(rawPageSize, 100) : 100;
        const rawPageToken = reqUrl.searchParams.get('pageToken');
        const start = rawPageToken && /^\d+$/.test(rawPageToken) ? Number(rawPageToken) : 0;
        const slice = allPermissions.slice(start, start + pageSize);
        const nextPageToken = start + pageSize < allPermissions.length ? String(start + pageSize) : undefined;
        const payload: Record<string, unknown> = {
          kind: 'drive#permissionList',
          permissions: slice,
          ...(nextPageToken ? { nextPageToken } : {}),
        };
        sendJson(res, 200, projectFields(payload, fieldsParam));
        return;
      }

      if (method === 'POST') {
        if (role === 'reader') {
          sendDriveError(res, 403, 'Insufficient permissions to share this file.', 'forbidden');
          return;
        }
        if (role === 'writer' && !file.writersCanShare) {
          sendDriveError(res, 403, 'Writers cannot share this file.', 'forbidden');
          return;
        }
        if (file.capabilities.canShare === false) {
          sendDriveError(res, 403, 'Sharing is disabled for this file.', 'forbidden');
          return;
        }

        const rawBody = (await readRequestBody(req)).toString('utf8');
        if (recordEntry) {
          recordEntry.body = rawBody;
        }
        const body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const permType = (body.type as FakeDrivePermission['type']) ?? 'user';
        const permRole = (body.role as FakeDrivePermission['role']) ?? 'reader';
        const permEmail =
          typeof body.emailAddress === 'string' ? body.emailAddress.toLowerCase().trim() : undefined;
        let resultPerm: FakeDrivePermission;
        if (permType === 'user' && permEmail) {
          const existingPerm = file.permissions.find(
            (p) => p.type === 'user' && p.emailAddress?.toLowerCase() === permEmail
          );
          if (existingPerm) {
            existingPerm.role = permRole;
            resultPerm = existingPerm;
          } else {
            resultPerm = {
              id: resolveGranteePermissionId(permType, permEmail),
              type: permType,
              role: permRole,
              emailAddress: permEmail,
            };
            file.permissions.push(resultPerm);
          }
        } else {
          resultPerm = {
            id: resolveGranteePermissionId(permType, permEmail),
            type: permType,
            role: permRole,
            emailAddress: permEmail,
          };
          file.permissions.push(resultPerm);
        }
        if (responseFault?.failAfterSideEffect) {
          if (responseFault.failAfterSideEffect.abortSocket === 'beforeHeaders') {
            req.socket.destroy();
            return;
          }
          sendDriveError(
            res,
            responseFault.failAfterSideEffect.status ?? 500,
            responseFault.failAfterSideEffect.message ?? 'Injected failure after permission create side effect',
            responseFault.failAfterSideEffect.reason ?? 'backendError'
          );
          return;
        }
        sendJson(res, 200, projectFields(resultPerm as unknown as Record<string, unknown>, fieldsParam));
        return;
      }
    }

    const permItemMatch = /^\/drive\/v3\/files\/([^/]+)\/permissions\/([^/]+)$/.exec(pathname);
    if (permItemMatch && method === 'DELETE') {
      const targetId = decodeURIComponent(permItemMatch[1]);
      const permId = decodeURIComponent(permItemMatch[2]);
      const file = files.get(targetId);
      if (!file) {
        sendDriveError(res, 404, `File not found: ${targetId}`, 'notFound');
        return;
      }
      const role = getEffectiveRole(file, account.email);
      if (!role) {
        sendDriveError(res, 404, `File not found: ${targetId}`, 'notFound');
        return;
      }
      if (role === 'reader' || (role === 'writer' && !file.writersCanShare)) {
        sendDriveError(res, 403, 'Insufficient permissions to modify sharing.', 'forbidden');
        return;
      }
      const idx = file.permissions.findIndex((p) => p.id === permId);
      if (idx === -1) {
        sendDriveError(res, 404, `Permission not found: ${permId}`, 'notFound');
        return;
      }
      file.permissions.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }

    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(pathname);
    if (fileMatch) {
      const rawFileId = decodeURIComponent(fileMatch[1]);

      if ((rawFileId === 'root' || rawFileId === account.rootFolderId) && method === 'GET') {
        const rootPayload: Record<string, unknown> = {
          id: account.rootFolderId,
          name: 'My Drive',
          mimeType: GOOGLE_FOLDER_MIME,
          trashed: false,
          parents: [],
          capabilities: { canCopy: false, canShare: false },
          webViewLink: `https://drive.google.com/drive/folders/${encodeURIComponent(account.rootFolderId)}`,
        };
        sendJson(res, 200, projectFields(rootPayload, fieldsParam));
        return;
      }

      const file = files.get(rawFileId);
      if (!file) {
        sendDriveError(res, 404, `File not found: ${rawFileId}`, 'notFound');
        return;
      }
      const role = getEffectiveRole(file, account.email);
      if (!role) {
        sendDriveError(res, 404, `File not found: ${rawFileId}`, 'notFound');
        return;
      }

      if (method === 'GET') {
        if (reqUrl.searchParams.get('alt') === 'media') {
          if (file.mimeType === GOOGLE_FOLDER_MIME) {
            sendDriveError(res, 403, 'Cannot download folder media.', 'fileNotDownloadable');
            return;
          }

          const content = file.content;
          const total = content.byteLength;
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;

          if (responseFault?.abortSocket === 'midStream') {
            res.writeHead(200, {
              'Content-Type': file.mimeType,
              'Content-Length': String(Math.max(total, 16)),
              'Accept-Ranges': 'bytes',
            });
            const partial = total > 1 ? content.subarray(0, Math.max(1, Math.floor(total / 2))) : Buffer.from('x');
            res.write(partial, () => {
              res.socket?.destroy();
            });
            return;
          }

          if (!rangeHeader) {
            res.writeHead(200, {
              'Content-Type': file.mimeType,
              'Content-Length': String(total),
              'Accept-Ranges': 'bytes',
            });
            res.end(content);
            return;
          }

          const ranges = parseByteRanges(rangeHeader, total);
          if (!ranges) {
            res.writeHead(416, {
              'Content-Range': `bytes */${total}`,
              'Content-Length': '0',
            });
            res.end();
            return;
          }

          if (ranges.length === 1) {
            const { start, end } = ranges[0];
            const slice = content.subarray(start, end + 1);
            res.writeHead(206, {
              'Content-Type': file.mimeType,
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Content-Length': String(slice.byteLength),
              'Accept-Ranges': 'bytes',
            });
            res.end(slice);
            return;
          }

          const boundary = `fake_drive_range_${allocId('b')}`;
          const parts: Buffer[] = [];
          for (const { start, end } of ranges) {
            const header =
              `--${boundary}\r\n` +
              `Content-Type: ${file.mimeType}\r\n` +
              `Content-Range: bytes ${start}-${end}/${total}\r\n\r\n`;
            parts.push(Buffer.from(header, 'utf8'));
            parts.push(content.subarray(start, end + 1));
            parts.push(Buffer.from('\r\n', 'utf8'));
          }
          parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
          const combined = Buffer.concat(parts);
          res.writeHead(206, {
            'Content-Type': `multipart/byteranges; boundary=${boundary}`,
            'Content-Length': String(combined.byteLength),
            'Accept-Ranges': 'bytes',
          });
          res.end(combined);
          return;
        }

        sendJson(res, 200, projectFields(serializeFileResource(file), fieldsParam));
        return;
      }

      if (method === 'PATCH') {
        if (role !== 'owner' && role !== 'writer') {
          sendDriveError(res, 403, 'Insufficient permissions to update this file.', 'forbidden');
          return;
        }
        const rawBody = (await readRequestBody(req)).toString('utf8');
        const body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        const addParentsRaw = reqUrl.searchParams.get('addParents');
        const removeParentsRaw = reqUrl.searchParams.get('removeParents');

        const updated = mutateFile(file.ownerEmail, file.id, {
          name: typeof body.name === 'string' ? body.name : undefined,
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
          trashed: typeof body.trashed === 'boolean' ? body.trashed : undefined,
          writersCanShare: typeof body.writersCanShare === 'boolean' ? body.writersCanShare : undefined,
          appProperties:
            body.appProperties && typeof body.appProperties === 'object'
              ? (body.appProperties as Record<string, string | null>)
              : undefined,
          addParents: addParentsRaw
            ? addParentsRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
          removeParents: removeParentsRaw
            ? removeParentsRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
        });

        sendJson(res, 200, projectFields(serializeFileResource(updated), fieldsParam));
        return;
      }

      if (method === 'DELETE') {
        if (role !== 'owner') {
          sendDriveError(res, 403, 'Only the file owner can permanently delete this file.', 'forbidden');
          return;
        }
        deleteFile(file.ownerEmail, file.id, true);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    sendDriveError(res, 404, `Unhandled Drive route: ${method} ${pathname}`, 'notFound');
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqUrl = new URL(req.url || '/', baseUrl || 'http://127.0.0.1');
      const method = (req.method || 'GET').toUpperCase();

      if (reqUrl.pathname.startsWith('/_control/')) {
        try {
          await handleControlRequest(req, res, reqUrl);
        } catch (err) {
          const status = err instanceof ControlValidationError ? 400 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const auth = authenticateBearer(req);
      let effectiveAccount = auth.account;
      if (!effectiveAccount && reqUrl.pathname.startsWith('/upload/drive/v3/files')) {
        const uploadId = reqUrl.searchParams.get('upload_id');
        const sess = uploadId ? uploadSessions.get(uploadId) : undefined;
        if (sess) {
          effectiveAccount = accountsByEmail.get(sess.ownerEmail) ?? null;
        }
      }

      const recordEntry: RecordedDriveRequest = {
        seq: nextReqSeq++,
        method,
        path: reqUrl.pathname,
        query: Object.fromEntries(reqUrl.searchParams.entries()),
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')])
        ),
        accountEmail: effectiveAccount?.email ?? null,
        status: 0,
        timestamp: Date.now(),
      };
      requests.push(recordEntry);
      res.on('finish', () => {
        recordEntry.status = res.statusCode;
      });

      await waitMatchingBarriers(method, reqUrl, effectiveAccount);

      const matchedFault = consumeMatchingFault(method, reqUrl, effectiveAccount);
      if (matchedFault) {
        if (matchedFault.delayMs && matchedFault.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, matchedFault.delayMs);
            timer.unref?.();
          });
        }
        if (matchedFault.abortSocket === 'beforeHeaders') {
          recordEntry.status = 0;
          req.socket.destroy();
          return;
        }
        const isResponseModifier =
          matchedFault.status === undefined &&
          (matchedFault.abortSocket === 'midStream' ||
            matchedFault.corruptMd5 !== undefined ||
            matchedFault.corruptSize !== undefined ||
            matchedFault.omitMd5 === true ||
            matchedFault.omitSize === true ||
            matchedFault.failAfterSideEffect !== undefined);

        if (!isResponseModifier && matchedFault.status !== undefined) {
          const faultHeaders: Record<string, string> = { ...(matchedFault.headers ?? {}) };
          if (matchedFault.retryAfter !== undefined) {
            faultHeaders['Retry-After'] = String(matchedFault.retryAfter);
          }

          if (matchedFault.status === 308 || matchedFault.status === 204) {
            res.writeHead(matchedFault.status, faultHeaders);
            res.end(typeof matchedFault.body === 'string' ? matchedFault.body : '');
            return;
          }

          if (matchedFault.body !== undefined) {
            if (typeof matchedFault.body === 'string') {
              const buf = Buffer.from(matchedFault.body, 'utf8');
              res.writeHead(matchedFault.status, {
                'Content-Type': 'text/plain; charset=UTF-8',
                'Content-Length': String(buf.byteLength),
                ...faultHeaders,
              });
              res.end(buf);
              return;
            }
            sendJson(res, matchedFault.status, matchedFault.body, faultHeaders);
            return;
          }

          const isOAuthPath =
            reqUrl.pathname === '/token' ||
            reqUrl.pathname === '/tokeninfo' ||
            reqUrl.pathname === '/revoke';
          sendDriveError(
            res,
            matchedFault.status,
            matchedFault.message ?? `Injected fault ${matchedFault.status}`,
            matchedFault.reason ?? (matchedFault.status === 429 ? 'rateLimitExceeded' : 'injectedFault'),
            faultHeaders,
            isOAuthPath
          );
          return;
        }
      }

      if (await handleOAuthRequest(req, res, reqUrl)) {
        return;
      }

      if (reqUrl.pathname === '/upload/drive/v3/files') {
        await handleUploadRequest(req, res, reqUrl, auth.account, matchedFault);
        return;
      }

      if (reqUrl.pathname.startsWith('/drive/v3/')) {
        if (!auth.account) {
          sendDriveError(res, 401, 'Invalid Credentials', 'authError');
          return;
        }
        await handleDriveApiRequest(req, res, reqUrl, auth.account, matchedFault, recordEntry);
        return;
      }

      sendDriveError(res, 404, `Unknown route: ${method} ${reqUrl.pathname}`, 'notFound');
    })().catch((err) => {
      if (!res.headersSent) {
        sendDriveError(res, 500, err instanceof Error ? err.message : String(err), 'internalError');
      } else {
        res.socket?.destroy();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind Fake Drive server');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: baseUrl,
    port: addr.port,
    close: async () => {
      releaseAllBarriers();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
    reset,
    addAccount,
    registerOAuthClient,
    issueAuthCode,
    revokeAccountTokens,
    expireAccessToken,
    seedFile,
    seedFolder,
    mutateFile,
    deleteFile,
    grantPermission,
    revokePermission,
    expireChangeToken,
    expireUploadSession,
    addFault,
    removeFault,
    clearFaults,
    addBarrier,
    waitForBarrierHit,
    releaseBarrier,
    releaseAllBarriers,
    getRequests,
    clearRequests,
    getState,
    getFile: (fileId: string) => files.get(fileId),
  };
}
