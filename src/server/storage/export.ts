import { sqlite, buildDirectoryPrefixBounds, chunkArray, openReadOnlySnapshot } from '../db/index.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { EXPORT_SCHEMA_VERSION } from '../../shared/exportContract.js';
import { matchPoolsBySlugOrName } from '../../shared/poolSelector.js';
import {
  calculateHeadroom,
  calculateUsableLimit,
} from './quota.js';
import {
  DAILY_UPLOAD_LIMIT_BYTES,
  ROLLING_WINDOW_MS,
} from '../../shared/storageLimits.js';
import {
  AmbiguousAccountSelectorError,
  maskEmail,
  resolveAccountSelector,
  scrubEmailsInString,
  toAccountRef,
} from '../../shared/redact.js';
import { extractJobKnownLocalPaths, redactLocalPathsInError } from './transferJobs.js';

export { EXPORT_SCHEMA_VERSION };

export type ExportPreset = 'minimal' | 'standard' | 'full';
export type ExportTrashedMode = 'exclude' | 'include' | 'only';
export type ExportEntityName =
  | 'pools'
  | 'accounts'
  | 'folders'
  | 'files'
  | 'transferLogs'
  | 'shareLinks'
  | 'outbox'
  | 'transferJobs';

export const ALL_EXPORT_ENTITIES: readonly ExportEntityName[] = [
  'pools',
  'accounts',
  'folders',
  'files',
  'transferLogs',
  'shareLinks',
  'outbox',
  'transferJobs',
];

const BASE_ENTITIES: readonly ExportEntityName[] = ['pools', 'accounts', 'folders', 'files'];
const VALID_ENTITY_SET = new Set<string>(ALL_EXPORT_ENTITIES);

export interface ExportOptions {
  preset?: ExportPreset;
  include?: readonly ExportEntityName[];
  pool?: string | number;
  account?: string;
  path?: string;
  trashed?: ExportTrashedMode;
  showEmails?: boolean;
  redactLocalPaths?: boolean;
}

export class ExportValidationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'ExportValidationError';
    this.code = code;
    this.status = status;
  }
}

export function isExportEntityName(value: string): value is ExportEntityName {
  return VALID_ENTITY_SET.has(value);
}

function scrubEmails(text: string | null, redacted: boolean): string | null {
  if (text === null || !redacted) return text;
  return scrubEmailsInString(text);
}

function scrubExportText(
  text: string | null,
  plan: ResolvedExportPlan,
  knownPaths?: readonly string[]
): string | null {
  if (text === null) return null;
  const pathSafe = plan.redactLocalPaths
    ? (redactLocalPathsInError(text, knownPaths) ?? text)
    : text;
  return scrubEmails(pathSafe, plan.redacted);
}

function secondsToMs(sec: number | null | undefined): number | null {
  if (sec === null || sec === undefined) return null;
  return Math.trunc(Number(sec)) * 1000;
}

interface ResolvedExportPlan {
  preset: ExportPreset;
  entities: ExportEntityName[];
  redacted: boolean;
  redactLocalPaths: boolean;
  poolId: number | null;
  accountId: string | null;
  pathPrefix: string | null;
  trashed: ExportTrashedMode;
  exportedAt: number;
}

function resolveEntities(preset: ExportPreset, include?: readonly ExportEntityName[]): ExportEntityName[] {
  if (include && include.length > 0) {
    const selected = new Set<ExportEntityName>();
    for (const item of include) {
      if (!isExportEntityName(item)) {
        throw new ExportValidationError(
          'VALIDATION_ERROR',
          `Unknown export entity '${String(item)}'. Allowed: ${ALL_EXPORT_ENTITIES.join(', ')}`
        );
      }
      selected.add(item);
    }
    return ALL_EXPORT_ENTITIES.filter((e) => selected.has(e));
  }
  if (preset === 'full') {
    return [...ALL_EXPORT_ENTITIES];
  }
  return [...BASE_ENTITIES];
}

type SqliteConnection = typeof sqlite;

function resolvePoolFilter(conn: SqliteConnection, rawPool?: string | number): number | null {
  if (rawPool === undefined || rawPool === null || String(rawPool).trim() === '') {
    return null;
  }
  const selector = String(rawPool).trim();
  if (/^\d+$/.test(selector)) {
    const id = Number(selector);
    const row = conn.prepare('SELECT id FROM pools WHERE id = ? LIMIT 1').get(id) as
      | { id: number }
      | undefined;
    if (row) return row.id;
  }
  const bySlug = conn.prepare('SELECT id FROM pools WHERE slug = ? LIMIT 1')
    .get(selector.toLowerCase()) as { id: number } | undefined;
  if (bySlug) return bySlug.id;

  const pools = conn.prepare('SELECT id, slug, name FROM pools').all() as Array<{
    id: number;
    slug: string;
    name: string;
  }>;
  const matches = matchPoolsBySlugOrName(pools, selector);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new ExportValidationError(
      'AMBIGUOUS_POOL_SELECTOR',
      `Pool name '${selector}' matches multiple pools. Pass a pool ID or slug.`
    );
  }

  throw new ExportValidationError('POOL_NOT_FOUND', `Pool '${selector}' not found`, 404);
}

function resolveAccountFilter(conn: SqliteConnection, rawAccount?: string): string | null {
  if (!rawAccount || !rawAccount.trim()) {
    return null;
  }
  const rows = conn
    .prepare('SELECT id, email FROM accounts ORDER BY id ASC')
    .all() as Array<{ id: string; email: string }>;

  try {
    const matched = resolveAccountSelector(rawAccount, rows);
    if (matched) {
      return matched.id;
    }
  } catch (err) {
    if (err instanceof AmbiguousAccountSelectorError) {
      throw new ExportValidationError('AMBIGUOUS_ACCOUNT_SELECTOR', err.message, 400);
    }
    throw err;
  }

  throw new ExportValidationError('ACCOUNT_NOT_FOUND', `Account '${rawAccount}' not found`, 404);
}

function resolvePlan(conn: SqliteConnection, options: ExportOptions): ResolvedExportPlan {
  const preset: ExportPreset = options.preset ?? 'standard';
  if (preset !== 'minimal' && preset !== 'standard' && preset !== 'full') {
    throw new ExportValidationError(
      'VALIDATION_ERROR',
      `Invalid preset '${String(preset)}'. Expected minimal, standard, or full.`
    );
  }
  const trashed: ExportTrashedMode = options.trashed ?? 'exclude';
  if (trashed !== 'exclude' && trashed !== 'include' && trashed !== 'only') {
    throw new ExportValidationError(
      'VALIDATION_ERROR',
      `Invalid trashed mode '${String(trashed)}'. Expected exclude, include, or only.`
    );
  }

  const entities = resolveEntities(preset, options.include);
  const poolId = resolvePoolFilter(conn, options.pool);
  const accountId = resolveAccountFilter(conn, options.account);
  const trimmedPath = options.path?.trim();
  const pathPrefix = trimmedPath ? normalizeVirtualPath(trimmedPath) : null;

  return {
    preset,
    entities,
    redacted: options.showEmails !== true,
    redactLocalPaths: options.redactLocalPaths === true,
    poolId,
    accountId,
    pathPrefix,
    trashed,
    exportedAt: Date.now(),
  };
}

function loadTransferTotalsForSnapshot(
  conn: SqliteConnection,
  accountIds: readonly string[],
  nowMs: number
): Map<string, { uploadedBytes24h: number; downloadedBytes24h: number }> {
  const result = new Map<string, { uploadedBytes24h: number; downloadedBytes24h: number }>();
  const uniqueIds = Array.from(new Set(accountIds));
  if (uniqueIds.length === 0) {
    return result;
  }

  const windowStart = nowMs - ROLLING_WINDOW_MS;
  for (const chunk of chunkArray(uniqueIds, 400)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = conn
      .prepare(
        `SELECT account_id as accountId, transfer_type as transferType, COALESCE(SUM(byte_count), 0) as totalBytes
         FROM transfer_logs
         WHERE account_id IN (${placeholders}) AND timestamp > ?
         GROUP BY account_id, transfer_type`
      )
      .all(...chunk, windowStart) as Array<{
      accountId: string;
      transferType: string;
      totalBytes: number;
    }>;

    for (const row of rows) {
      const entry = result.get(row.accountId) ?? { uploadedBytes24h: 0, downloadedBytes24h: 0 };
      if (row.transferType === 'upload') {
        entry.uploadedBytes24h = Number(row.totalBytes || 0);
      } else if (row.transferType === 'download') {
        entry.downloadedBytes24h = Number(row.totalBytes || 0);
      }
      result.set(row.accountId, entry);
    }
  }

  return result;
}

function loadPoolsForExport(conn: SqliteConnection, plan: ResolvedExportPlan): Record<string, unknown>[] {
  const rows = (
    plan.poolId !== null
      ? conn
          .prepare(
            `SELECT id, name, slug, sort_order as sortOrder, drive_folder_name as driveFolderName,
                    is_share_pool as isSharePool, created_at as createdAt, updated_at as updatedAt
             FROM pools WHERE id = ?
             ORDER BY is_share_pool ASC, sort_order ASC, id ASC`
          )
          .all(plan.poolId)
      : conn
          .prepare(
            `SELECT id, name, slug, sort_order as sortOrder, drive_folder_name as driveFolderName,
                    is_share_pool as isSharePool, created_at as createdAt, updated_at as updatedAt
             FROM pools
             ORDER BY is_share_pool ASC, sort_order ASC, id ASC`
          )
          .all()
  ) as Array<{
    id: number;
    name: string;
    slug: string;
    sortOrder: number;
    driveFolderName: string;
    isSharePool: number;
    createdAt: number;
    updatedAt: number;
  }>;

  if (rows.length === 0) {
    return [];
  }

  const poolAccountsStmt = conn.prepare(
    `SELECT id, quota_limit_bytes as quotaLimitBytes, quota_used_bytes as quotaUsedBytes,
            sync_state as syncState, is_disabled as isDisabled
     FROM accounts
     WHERE pool_id = ?`
  );
  const poolUsedStmt = conn.prepare(
    `SELECT COALESCE(SUM(size_bytes), 0) as totalBytes
     FROM files
     WHERE pool_id = ? AND is_trashed = 0`
  );

  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    const poolAccounts = poolAccountsStmt.all(row.id) as Array<{
      id: string;
      quotaLimitBytes: number;
      quotaUsedBytes: number;
      syncState: string;
      isDisabled: number;
    }>;
    const usedRow = poolUsedStmt.get(row.id) as { totalBytes: number } | undefined;
    const totalTsubasaUsedBytes = Number(usedRow?.totalBytes || 0);
    const transferTotals = loadTransferTotalsForSnapshot(
      conn,
      poolAccounts.map((acc) => acc.id),
      plan.exportedAt
    );

    let totalLimitBytes = 0;
    let totalUsedBytes = 0;
    let totalHeadroomBytes = 0;
    let uploadedBytes24h = 0;
    let remainingUploadBytes24h = 0;

    for (const acc of poolAccounts) {
      totalLimitBytes += acc.quotaLimitBytes;
      totalUsedBytes += acc.quotaUsedBytes;
      const isActiveAccount = !acc.isDisabled && acc.syncState !== 'error';
      if (isActiveAccount) {
        totalHeadroomBytes += calculateHeadroom(acc.quotaLimitBytes, acc.quotaUsedBytes);
        const accUploaded = transferTotals.get(acc.id)?.uploadedBytes24h ?? 0;
        uploadedBytes24h += accUploaded;
        remainingUploadBytes24h += Math.max(0, DAILY_UPLOAD_LIMIT_BYTES - accUploaded);
      }
    }

    if (plan.preset === 'minimal') {
      out.push({
        id: row.id,
        name: row.name,
        slug: row.slug,
        sortOrder: row.sortOrder,
        isSharePool: Boolean(row.isSharePool),
        totalAccounts: poolAccounts.length,
        totalHeadroomBytes,
        totalTsubasaUsedBytes,
      });
    } else {
      out.push({
        id: row.id,
        name: row.name,
        slug: row.slug,
        sortOrder: row.sortOrder,
        driveFolderName: row.driveFolderName,
        isSharePool: Boolean(row.isSharePool),
        totalAccounts: poolAccounts.length,
        totalLimitBytes,
        totalUsedBytes,
        totalHeadroomBytes,
        totalTsubasaUsedBytes,
        uploadedBytes24h,
        remainingUploadBytes24h,
        createdAt: secondsToMs(row.createdAt),
        updatedAt: secondsToMs(row.updatedAt),
      });
    }
  }
  return out;
}

function loadAccountsForExport(conn: SqliteConnection, plan: ResolvedExportPlan): Record<string, unknown>[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('pool_id = ?');
    params.push(plan.poolId);
  }
  if (plan.accountId !== null) {
    conditions.push('id = ?');
    params.push(plan.accountId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = conn
    .prepare(
      `SELECT id, email, display_name as displayName, pool_id as poolId,
              quota_limit_bytes as quotaLimitBytes, quota_used_bytes as quotaUsedBytes,
              sync_state as syncState, is_disabled as isDisabled,
              created_at as createdAt, updated_at as updatedAt
       FROM accounts
       ${where}
       ORDER BY pool_id ASC, id ASC`
    )
    .all(...params) as Array<{
    id: string;
    email: string;
    displayName: string;
    poolId: number;
    quotaLimitBytes: number;
    quotaUsedBytes: number;
    syncState: string;
    isDisabled: number;
    createdAt: number;
    updatedAt: number;
  }>;

  const transferTotals = loadTransferTotalsForSnapshot(
    conn,
    rows.map((r) => r.id),
    plan.exportedAt
  );

  return rows.map((row) => {
    const accountRef = toAccountRef(row.id);
    const id = plan.redacted ? maskEmail(row.id) : row.id;
    const email = plan.redacted ? maskEmail(row.email) : row.email;
    const usableLimitBytes = calculateUsableLimit(row.quotaLimitBytes);
    const headroomBytes = calculateHeadroom(row.quotaLimitBytes, row.quotaUsedBytes);
    const totals = transferTotals.get(row.id);
    const uploadedBytes24h = totals?.uploadedBytes24h ?? 0;
    const remainingUploadBytes24h = Math.max(0, DAILY_UPLOAD_LIMIT_BYTES - uploadedBytes24h);
    const downloadedBytes24h = totals?.downloadedBytes24h ?? 0;

    if (plan.preset === 'minimal') {
      return {
        accountRef,
        id,
        email,
        poolId: row.poolId,
        quotaUsedBytes: row.quotaUsedBytes,
        headroomBytes,
        syncState: row.syncState,
        isDisabled: Boolean(row.isDisabled),
      };
    }

    return {
      accountRef,
      id,
      email,
      displayName: row.displayName,
      poolId: row.poolId,
      quotaLimitBytes: row.quotaLimitBytes,
      quotaUsedBytes: row.quotaUsedBytes,
      usableLimitBytes,
      headroomBytes,
      uploadedBytes24h,
      remainingUploadBytes24h,
      downloadedBytes24h,
      syncState: row.syncState,
      isDisabled: Boolean(row.isDisabled),
      createdAt: secondsToMs(row.createdAt),
      updatedAt: secondsToMs(row.updatedAt),
    };
  });
}

function* iterateFolders(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('pool_id = ?');
    params.push(plan.poolId);
  }
  if (plan.pathPrefix !== null && plan.pathPrefix !== '/') {
    const { lower, upper } = buildDirectoryPrefixBounds(plan.pathPrefix);
    conditions.push('(virtual_path = ? OR (virtual_path >= ? AND virtual_path < ?))');
    params.push(plan.pathPrefix, lower, upper);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = conn.prepare(
    `SELECT id, pool_id as poolId, virtual_path as virtualPath, name,
            parent_folder_id as parentFolderId, created_at as createdAt, updated_at as updatedAt
     FROM folders
     ${where}
     ORDER BY pool_id ASC, virtual_path ASC, id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      poolId: number;
      virtualPath: string;
      name: string;
      parentFolderId: string | null;
      createdAt: number;
      updatedAt: number;
    };
    if (plan.preset === 'minimal') {
      yield {
        id: row.id,
        poolId: row.poolId,
        virtualPath: row.virtualPath,
        name: row.name,
      };
    } else {
      yield {
        id: row.id,
        poolId: row.poolId,
        virtualPath: row.virtualPath,
        name: row.name,
        parentFolderId: row.parentFolderId,
        createdAt: secondsToMs(row.createdAt),
        updatedAt: secondsToMs(row.updatedAt),
      };
    }
  }
}

function* iterateFiles(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('pool_id = ?');
    params.push(plan.poolId);
  }
  if (plan.accountId !== null) {
    conditions.push('account_id = ?');
    params.push(plan.accountId);
  }
  if (plan.trashed === 'exclude') {
    conditions.push('is_trashed = 0');
  } else if (plan.trashed === 'only') {
    conditions.push('is_trashed = 1');
  }
  if (plan.pathPrefix !== null && plan.pathPrefix !== '/') {
    const { lower, upper } = buildDirectoryPrefixBounds(plan.pathPrefix);
    conditions.push('(virtual_path = ? OR (virtual_path >= ? AND virtual_path < ?))');
    params.push(plan.pathPrefix, lower, upper);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const stmt = conn.prepare(
    `SELECT id, pool_id as poolId, virtual_path as virtualPath, name,
            size_bytes as sizeBytes, mime_type as mimeType, hash,
            account_id as accountId, drive_file_id as driveFileId, folder_id as folderId,
            is_trashed as isTrashed, trashed_at as trashedAt,
            created_at as createdAt, updated_at as updatedAt
     FROM files
     ${where}
     ORDER BY pool_id ASC, virtual_path ASC, id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      poolId: number;
      virtualPath: string;
      name: string;
      sizeBytes: number;
      mimeType: string;
      hash: string | null;
      accountId: string;
      driveFileId: string;
      folderId: string | null;
      isTrashed: number;
      trashedAt: number | null;
      createdAt: number;
      updatedAt: number;
    };
    const accountRef = toAccountRef(row.accountId);
    const accountId = plan.redacted ? maskEmail(row.accountId) : row.accountId;

    if (plan.preset === 'minimal') {
      yield {
        id: row.id,
        poolId: row.poolId,
        virtualPath: row.virtualPath,
        name: row.name,
        sizeBytes: row.sizeBytes,
        hash: row.hash,
        accountRef,
        accountId,
        isTrashed: Boolean(row.isTrashed),
      };
    } else {
      yield {
        id: row.id,
        poolId: row.poolId,
        virtualPath: row.virtualPath,
        name: row.name,
        sizeBytes: row.sizeBytes,
        mimeType: row.mimeType,
        hash: row.hash,
        accountRef,
        accountId,
        driveFileId: row.driveFileId,
        folderId: row.folderId,
        isTrashed: Boolean(row.isTrashed),
        trashedAt: secondsToMs(row.trashedAt),
        createdAt: secondsToMs(row.createdAt),
        updatedAt: secondsToMs(row.updatedAt),
      };
    }
  }
}

function* iterateTransferLogs(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.accountId !== null) {
    conditions.push('t.account_id = ?');
    params.push(plan.accountId);
  }
  if (plan.poolId !== null) {
    conditions.push('a.pool_id = ?');
    params.push(plan.poolId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = conn.prepare(
    `SELECT t.id, t.account_id as accountId, t.transfer_type as transferType,
            t.byte_count as byteCount, t.timestamp
     FROM transfer_logs t
     LEFT JOIN accounts a ON a.id = t.account_id
     ${where}
     ORDER BY t.timestamp ASC, t.id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      accountId: string;
      transferType: string;
      byteCount: number;
      timestamp: number;
    };
    yield {
      id: row.id,
      accountRef: toAccountRef(row.accountId),
      accountId: plan.redacted ? maskEmail(row.accountId) : row.accountId,
      transferType: row.transferType,
      byteCount: row.byteCount,
      timestamp: Number(row.timestamp),
    };
  }
}

function* iterateShareLinks(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('pool_id = ?');
    params.push(plan.poolId);
  }
  if (plan.accountId !== null) {
    conditions.push('account_id = ?');
    params.push(plan.accountId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = conn.prepare(
    `SELECT id, pool_id as poolId, batch_folder_name as batchFolderName,
            account_id as accountId, drive_folder_id as driveFolderId,
            web_view_link as webViewLink, files_count as filesCount,
            bytes_allocated as bytesAllocated, created_at as createdAt
     FROM share_links
     ${where}
     ORDER BY pool_id ASC, batch_folder_name ASC, account_id ASC, id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      poolId: number;
      batchFolderName: string;
      accountId: string;
      driveFolderId: string;
      webViewLink: string;
      filesCount: number;
      bytesAllocated: number;
      createdAt: number;
    };
    yield {
      id: row.id,
      poolId: row.poolId,
      batchFolderName: row.batchFolderName,
      accountRef: toAccountRef(row.accountId),
      accountId: plan.redacted ? maskEmail(row.accountId) : row.accountId,
      driveFolderId: row.driveFolderId,
      webViewLink: row.webViewLink,
      filesCount: row.filesCount,
      bytesAllocated: row.bytesAllocated,
      createdAt: secondsToMs(row.createdAt),
    };
  }
}

function* iterateOutbox(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('pool_id = ?');
    params.push(plan.poolId);
  }
  if (plan.accountId !== null) {
    conditions.push('account_id = ?');
    params.push(plan.accountId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = conn.prepare(
    `SELECT id, account_id as accountId, pool_id as poolId, op_type as opType,
            drive_file_id as driveFileId, status, attempts, next_retry_at as nextRetryAt,
            last_error as lastError, created_at as createdAt, updated_at as updatedAt
     FROM drive_outbox
     ${where}
     ORDER BY created_at ASC, id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      accountId: string;
      poolId: number | null;
      opType: string;
      driveFileId: string | null;
      status: string;
      attempts: number;
      nextRetryAt: number;
      lastError: string | null;
      createdAt: number;
      updatedAt: number;
    };
    yield {
      id: row.id,
      accountRef: toAccountRef(row.accountId),
      accountId: plan.redacted ? maskEmail(row.accountId) : row.accountId,
      poolId: row.poolId,
      opType: row.opType,
      driveFileId: row.driveFileId,
      status: row.status,
      attempts: row.attempts,
      nextRetryAt: Number(row.nextRetryAt),
      lastError: scrubExportText(row.lastError, plan),
      createdAt: secondsToMs(row.createdAt),
      updatedAt: secondsToMs(row.updatedAt),
    };
  }
}

function* iterateTransferJobs(conn: SqliteConnection, plan: ResolvedExportPlan): Generator<Record<string, unknown>> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (plan.poolId !== null) {
    conditions.push('(pool_id = ? OR source_pool_id = ?)');
    params.push(plan.poolId, plan.poolId);
  }
  if (plan.accountId !== null) {
    conditions.push('account_id = ?');
    params.push(plan.accountId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = conn.prepare(
    `SELECT id, kind, status, pool_id as poolId, source_pool_id as sourcePoolId,
            account_id as accountId, conflict_policy as conflictPolicy, mode,
            total_items as totalItems, completed_items as completedItems,
            failed_items as failedItems, skipped_items as skippedItems,
            total_bytes as totalBytes, transferred_bytes as transferredBytes,
            pause_reason as pauseReason, last_error as lastError,
            metadata_json as metadataJson,
            created_at as createdAt, updated_at as updatedAt, completed_at as completedAt
     FROM transfer_jobs
     ${where}
     ORDER BY created_at ASC, id ASC`
  );

  for (const raw of stmt.iterate(...params)) {
    const row = raw as {
      id: string;
      kind: string;
      status: string;
      poolId: number | null;
      sourcePoolId: number | null;
      accountId: string | null;
      conflictPolicy: string;
      mode: string | null;
      totalItems: number;
      completedItems: number;
      failedItems: number;
      skippedItems: number;
      totalBytes: number;
      transferredBytes: number;
      pauseReason: string | null;
      lastError: string | null;
      metadataJson: string | null;
      createdAt: number;
      updatedAt: number;
      completedAt: number | null;
    };
    const knownPaths = plan.redactLocalPaths ? extractJobKnownLocalPaths(row.metadataJson) : undefined;
    yield {
      id: row.id,
      kind: row.kind,
      status: row.status,
      poolId: row.poolId,
      sourcePoolId: row.sourcePoolId,
      accountRef: row.accountId ? toAccountRef(row.accountId) : null,
      accountId: row.accountId
        ? plan.redacted
          ? maskEmail(row.accountId)
          : row.accountId
        : null,
      conflictPolicy: row.conflictPolicy,
      mode: row.mode,
      totalItems: row.totalItems,
      completedItems: row.completedItems,
      failedItems: row.failedItems,
      skippedItems: row.skippedItems,
      totalBytes: row.totalBytes,
      transferredBytes: row.transferredBytes,
      pauseReason: scrubExportText(row.pauseReason, plan, knownPaths),
      lastError: scrubExportText(row.lastError, plan, knownPaths),
      createdAt: secondsToMs(row.createdAt),
      updatedAt: secondsToMs(row.updatedAt),
      completedAt: secondsToMs(row.completedAt),
    };
  }
}

function* iterateEntityRecords(
  conn: SqliteConnection,
  plan: ResolvedExportPlan,
  entity: ExportEntityName
): Generator<Record<string, unknown>> {
  if (entity === 'pools') {
    yield* loadPoolsForExport(conn, plan);
    return;
  }
  if (entity === 'accounts') {
    yield* loadAccountsForExport(conn, plan);
    return;
  }
  if (entity === 'folders') {
    yield* iterateFolders(conn, plan);
    return;
  }
  if (entity === 'files') {
    yield* iterateFiles(conn, plan);
    return;
  }
  if (entity === 'transferLogs') {
    yield* iterateTransferLogs(conn, plan);
    return;
  }
  if (entity === 'shareLinks') {
    yield* iterateShareLinks(conn, plan);
    return;
  }
  if (entity === 'outbox') {
    yield* iterateOutbox(conn, plan);
    return;
  }
  yield* iterateTransferJobs(conn, plan);
}

function buildMetaRecord(plan: ResolvedExportPlan): Record<string, unknown> {
  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    exportedAt: plan.exportedAt,
    redacted: plan.redacted,
    preset: plan.preset,
    entities: plan.entities,
    filters: {
      poolId: plan.poolId,
      accountRef: plan.accountId ? toAccountRef(plan.accountId) : null,
      path: plan.pathPrefix,
      trashed: plan.trashed,
    },
  };
}

export async function* iterateExportJsonl(options: ExportOptions = {}): AsyncGenerator<string> {
  const snapshot = openReadOnlySnapshot();
  if (!snapshot) {
    const lines = sqlite.transaction(() => {
      const plan = resolvePlan(sqlite, options);
      const out: string[] = [`${JSON.stringify({ _type: 'meta', ...buildMetaRecord(plan) })}\n`];
      for (const entity of plan.entities) {
        for (const record of iterateEntityRecords(sqlite, plan, entity)) {
          out.push(`${JSON.stringify({ _type: entity, ...record })}\n`);
        }
      }
      return out;
    })();
    for (const line of lines) {
      yield line;
    }
    return;
  }

  try {
    snapshot.exec('BEGIN DEFERRED');
    // Pin the WAL read snapshot before any yield so concurrent writes cannot tear the stream.
    snapshot.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();

    const plan = resolvePlan(snapshot, options);
    yield `${JSON.stringify({ _type: 'meta', ...buildMetaRecord(plan) })}\n`;

    for (const entity of plan.entities) {
      for (const record of iterateEntityRecords(snapshot, plan, entity)) {
        yield `${JSON.stringify({ _type: entity, ...record })}\n`;
      }
    }
  } finally {
    try {
      if (snapshot.inTransaction) {
        snapshot.exec('ROLLBACK');
      }
    } catch {
    }
    try {
      if (snapshot.open) {
        snapshot.close();
      }
    } catch {
    }
  }
}

export async function buildCanonicalExport(
  options: ExportOptions = {}
): Promise<Record<string, unknown>> {
  return sqlite.transaction(() => {
    const plan = resolvePlan(sqlite, options);
    const payload: Record<string, unknown> = buildMetaRecord(plan);

    for (const entity of plan.entities) {
      payload[entity] = Array.from(iterateEntityRecords(sqlite, plan, entity));
    }

    return payload;
  })();
}
