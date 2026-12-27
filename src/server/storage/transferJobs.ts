import { sqlite } from '../db/index.js';

export interface TransferJobRow {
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
}

export interface PersistedTransferJob {
  id: string;
  kind: string;
  status: string;
  source: 'persisted';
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
  metadata: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface TransferJobBasicRow {
  id: string;
  kind: string;
  status: string;
}

export interface TransferJobDetails {
  job: PersistedTransferJob;
  itemSummary: Record<string, number>;
  activeShareCount: number;
  itemsPagination: {
    limit: number;
    offset: number;
    total: number;
    returned: number;
    truncated: boolean;
  };
  items: Array<Record<string, unknown> & { createdAt: number; updatedAt: number }>;
}

const SELECT_TRANSFER_JOB_COLUMNS = `id, kind, status, pool_id as poolId, source_pool_id as sourcePoolId,
  account_id as accountId, conflict_policy as conflictPolicy, mode,
  total_items as totalItems, completed_items as completedItems,
  failed_items as failedItems, skipped_items as skippedItems,
  total_bytes as totalBytes, transferred_bytes as transferredBytes,
  pause_reason as pauseReason, last_error as lastError,
  metadata_json as metadataJson,
  created_at as createdAt, updated_at as updatedAt, completed_at as completedAt`;

export interface FormatPersistedTransferJobOptions {
  redactLocalPaths?: boolean;
}

const ALWAYS_REDACTED_METADATA_KEYS = ['driveSessionUri', 'sourceAuthPath', 'homeDir'] as const;

function sanitizeJobMetadata(
  raw: Record<string, unknown>,
  redactLocalPaths: boolean
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...raw };
  for (const key of ALWAYS_REDACTED_METADATA_KEYS) {
    delete sanitized[key];
  }
  if (redactLocalPaths) {
    delete sanitized.localPath;
  }
  return sanitized;
}

export function formatPersistedTransferJob(
  row: TransferJobRow,
  options?: FormatPersistedTransferJobOptions
): PersistedTransferJob {
  const redactLocalPaths = options?.redactLocalPaths === true;
  let metadata: Record<string, unknown> | null = null;
  if (row.metadataJson) {
    try {
      const parsed = JSON.parse(row.metadataJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = sanitizeJobMetadata(parsed as Record<string, unknown>, redactLocalPaths);
      }
    } catch {
      metadata = null;
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    source: 'persisted',
    poolId: row.poolId,
    sourcePoolId: row.sourcePoolId,
    accountId: row.accountId,
    conflictPolicy: row.conflictPolicy,
    mode: row.mode,
    totalItems: row.totalItems,
    completedItems: row.completedItems,
    failedItems: row.failedItems,
    skippedItems: row.skippedItems,
    totalBytes: row.totalBytes,
    transferredBytes: row.transferredBytes,
    pauseReason: row.pauseReason,
    lastError: row.lastError,
    metadata,
    createdAt: row.createdAt * 1000,
    updatedAt: row.updatedAt * 1000,
    completedAt: row.completedAt !== null ? row.completedAt * 1000 : null,
  };
}

export function listPersistedTransferJobs(options: {
  kind?: string;
  status?: string;
  limit: number;
  redactLocalPaths?: boolean;
}): PersistedTransferJob[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.kind) {
    conditions.push('kind = ?');
    params.push(options.kind);
  }
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const rows = sqlite
    .prepare(
      `SELECT ${SELECT_TRANSFER_JOB_COLUMNS}
       FROM transfer_jobs
       ${whereClause}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(...params, options.limit) as TransferJobRow[];

  const formatOptions = options.redactLocalPaths ? { redactLocalPaths: true } : undefined;
  return rows.map((row) => formatPersistedTransferJob(row, formatOptions));
}

export function getPersistedTransferJobBasic(jobId: string): TransferJobBasicRow | undefined {
  return sqlite
    .prepare('SELECT id, kind, status FROM transfer_jobs WHERE id = ? LIMIT 1')
    .get(jobId) as TransferJobBasicRow | undefined;
}

export function getPersistedTransferJobDetails(
  jobId: string,
  options: { itemStatus?: string; itemsLimit: number; itemsOffset: number; redactLocalPaths?: boolean }
): TransferJobDetails | null {
  const row = sqlite
    .prepare(
      `SELECT ${SELECT_TRANSFER_JOB_COLUMNS}
       FROM transfer_jobs
       WHERE id = ?
       LIMIT 1`
    )
    .get(jobId) as TransferJobRow | undefined;

  if (!row) {
    return null;
  }

  const countRows = sqlite
    .prepare(
      `SELECT status, COUNT(*) as cnt
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY status`
    )
    .all(jobId) as Array<{ status: string; cnt: number }>;

  const itemSummary: Record<string, number> = {
    pending: 0,
    running: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  };
  let totalAllItems = 0;
  for (const cr of countRows) {
    const cnt = Number(cr.cnt);
    itemSummary[cr.status] = cnt;
    totalAllItems += cnt;
  }

  const totalMatchingItems = options.itemStatus ? (itemSummary[options.itemStatus] ?? 0) : totalAllItems;

  const activeSharesRow = sqlite
    .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
    .get(jobId) as { cnt: number } | undefined;

  const items = sqlite
    .prepare(
      `SELECT id, status, source_account_id as sourceAccountId, target_account_id as targetAccountId,
              source_file_id as sourceFileId, source_drive_file_id as sourceDriveFileId,
              dest_drive_file_id as destDriveFileId, local_path as localPath,
              virtual_path as virtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, transferred_bytes as transferredBytes,
              expected_hash as expectedHash, verified_hash as verifiedHash,
              transfer_mode as transferMode, skip_reason as skipReason,
              attempts, last_error as lastError,
              created_at as createdAt, updated_at as updatedAt
       FROM transfer_job_items
       WHERE job_id = ? ${options.itemStatus ? 'AND status = ?' : ''}
       ORDER BY updated_at DESC, rowid ASC
       LIMIT ? OFFSET ?`
    )
    .all(
      ...(options.itemStatus
        ? [jobId, options.itemStatus, options.itemsLimit, options.itemsOffset]
        : [jobId, options.itemsLimit, options.itemsOffset])
    ) as Array<Record<string, unknown> & { createdAt: number; updatedAt: number }>;

  const redactLocalPaths = options.redactLocalPaths === true;

  return {
    job: formatPersistedTransferJob(row, redactLocalPaths ? { redactLocalPaths: true } : undefined),
    itemSummary,
    activeShareCount: Number(activeSharesRow?.cnt ?? 0),
    itemsPagination: {
      limit: options.itemsLimit,
      offset: options.itemsOffset,
      total: totalMatchingItems,
      returned: items.length,
      truncated: options.itemsOffset + items.length < totalMatchingItems,
    },
    items: items.map((it) => ({
      ...it,
      ...(redactLocalPaths ? { localPath: null } : {}),
      createdAt: Number(it.createdAt) * 1000,
      updatedAt: Number(it.updatedAt) * 1000,
    })),
  };
}

export function cancelGenericTransferJob(jobId: string): void {
  sqlite
    .transaction(() => {
      sqlite
        .prepare(
          `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
           WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
        )
        .run(jobId);
      sqlite
        .prepare(
          `UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch()
           WHERE id = ? AND status != 'completed'`
        )
        .run(jobId);
    })
    .immediate();
}
