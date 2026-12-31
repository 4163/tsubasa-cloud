import os from 'node:os';
import path from 'node:path';
import { sqlite } from '../db/index.js';
import type { VerifiedHashSource } from '../db/schema.js';
import { resolveTsubasaHome } from '../paths.js';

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
  errorCode: string | null;
  phase: string | null;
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

const ALWAYS_REDACTED_METADATA_KEYS = [
  'driveSessionUri',
  'sourceAuthPath',
  'homeDir',
  'sourcePermissionId',
  'destFolderPaths',
  'sourceFolderPaths',
] as const;
const REDACTED_ERROR_KEYS = [...ALWAYS_REDACTED_METADATA_KEYS, 'localPath', 'credPath'] as const;
const REDACTED_LOCAL_PATH = '[redacted local path]';

const CREDENTIAL_NOT_FOUND_RE =
  /(Source(?:\s+OAuth)?\s+credential\s+file\s+not\s+found:\s*)([^\r\n]+)/gi;
const CREDENTIAL_INVALID_JSON_RE =
  /(Invalid JSON in source OAuth credential file\s+)([^\r\n]+?)(:\s)/gi;
const CREDENTIAL_DESCRIPTOR_RE =
  /(Source(?:\s+OAuth)?\s+credential\s+file\s+)([^\r\n]+?)(\s+(?:is|appears)\b)/gi;
const FS_SYSCALL_QUOTED_PATH_RE =
  /((?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|EBUSY|EMFILE|ENOSPC)[^\r\n]*?(?:,\s*(?:open|stat|lstat|scandir|unlink|mkdir|rmdir|rename|copyfile|access|readlink|realpath)\s+))(['"])[^\r\n'"]+\2/gi;
const FILE_URL_RE = /file:\/\/[^\s"'`()[\]{},;]+/gi;
const QUOTED_WINDOWS_PATH_RE = /(['"])(?:[A-Za-z]:[\\/]|\\\\[^\s\\/:*?"<>|\r\n]+\\)[^\r\n'"]*\1/g;
const WINDOWS_UNC_PATH_RE =
  /\\\\[^\s\\/:*?"<>|\r\n]+\\[^\s\\/:*?"<>|\r\n]+(?:\\[^:*?"<>|\r\n"'`()[\]{},;]*?)?(?=$|[\r\n"'`()[\]{},;]|:\s|\s+(?:is|was|are|were|appears|because|failed|cannot|could|not|for|at|in|on|with|to|from)\b)/g;
const WINDOWS_DRIVE_PATH_RE =
  /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^:*?"<>|\r\n"'`()[\]{},;]*?(?=$|[\r\n"'`()[\]{},;]|:\s|\s+(?:is|was|are|were|appears|because|failed|cannot|could|not|for|at|in|on|with|to|from)\b)/g;
const POSIX_HOST_ROOT_RE =
  /(?<![A-Za-z0-9_.:/-])\/(?:Users|home|tmp|var|etc|opt|private|mnt|Volumes|root|srv|usr|proc|sys|dev|run|media|Library|System|Applications)\/[^\r\n"'`<>|()[\]{},;]*?(?=$|[\r\n"'`<>|()[\]{},;]|:\s|\s+(?:is|was|are|were|appears|because|failed|cannot|could|not|for|at|in|on|with|to|from)\b)/g;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expandPathVariants(rawPaths: ReadonlyArray<string | null | undefined>): string[] {
  const variants = new Set<string>();
  const addVariants = (candidate: string) => {
    const trimmed = candidate.trim();
    if (trimmed.length < 2 || trimmed === '/' || trimmed === '\\') {
      return;
    }
    variants.add(trimmed);
    variants.add(trimmed.replace(/\\/g, '/'));
    variants.add(trimmed.replace(/\//g, '\\'));
  };

  for (const raw of rawPaths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length < 2 || trimmed === '/' || trimmed === '\\') continue;
    addVariants(trimmed);
    addVariants(path.resolve(trimmed));
  }

  return Array.from(variants).sort((a, b) => b.length - a.length);
}

function getHostRootVariants(): string[] {
  const roots: string[] = [];
  for (const candidate of [resolveTsubasaHome(), os.homedir(), os.tmpdir()]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim().replace(/[\\/]+$/, '');
    if (trimmed.length < 3) continue;
    roots.push(trimmed);
  }
  return expandPathVariants(roots);
}

export function extractJobKnownLocalPaths(
  metadataJson: string | null | undefined,
  extraPaths?: ReadonlyArray<string | null | undefined>
): string[] {
  const rawPaths: Array<string | null | undefined> = extraPaths ? [...extraPaths] : [];
  if (metadataJson) {
    try {
      const parsed = JSON.parse(metadataJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of REDACTED_ERROR_KEYS) {
          if (typeof record[key] === 'string' && record[key].trim()) {
            rawPaths.push(record[key]);
          }
        }
      }
    } catch {
    }
  }
  return expandPathVariants(rawPaths);
}

export function redactLocalPathsInError(
  error: string | null,
  knownPaths?: readonly string[]
): string | null {
  if (error === null) {
    return null;
  }

  let scrubbed = error;
  const exactPaths = knownPaths && knownPaths.length > 0 ? expandPathVariants(knownPaths) : [];
  for (const candidate of exactPaths) {
    const flags = process.platform === 'win32' ? 'gi' : 'g';
    scrubbed = scrubbed.replace(new RegExp(escapeRegex(candidate), flags), REDACTED_LOCAL_PATH);
  }

  scrubbed = scrubbed
    .replace(CREDENTIAL_NOT_FOUND_RE, `$1${REDACTED_LOCAL_PATH}`)
    .replace(CREDENTIAL_INVALID_JSON_RE, `$1${REDACTED_LOCAL_PATH}$3`)
    .replace(CREDENTIAL_DESCRIPTOR_RE, `$1${REDACTED_LOCAL_PATH}$3`)
    .replace(FS_SYSCALL_QUOTED_PATH_RE, `$1'${REDACTED_LOCAL_PATH}'`)
    .replace(FILE_URL_RE, REDACTED_LOCAL_PATH)
    .replace(QUOTED_WINDOWS_PATH_RE, `$1${REDACTED_LOCAL_PATH}$1`);

  const rootFlags = process.platform === 'win32' ? 'gi' : 'g';
  for (const root of getHostRootVariants()) {
    const rootPattern = new RegExp(
      `(?<![A-Za-z0-9_.:/-])${escapeRegex(root)}(?:[\\\\/][^:*?"<>|\\r\\n"'\`()[\\]{},;]*?)?(?=$|[\\r\\n"'\`()[\\]{},;]|:\\s|\\s+(?:is|was|are|were|appears|because|failed|cannot|could|not|for|at|in|on|with|to|from)\\b)`,
      rootFlags
    );
    scrubbed = scrubbed.replace(rootPattern, REDACTED_LOCAL_PATH);
  }

  return scrubbed
    .replace(WINDOWS_UNC_PATH_RE, REDACTED_LOCAL_PATH)
    .replace(WINDOWS_DRIVE_PATH_RE, REDACTED_LOCAL_PATH)
    .replace(POSIX_HOST_ROOT_RE, REDACTED_LOCAL_PATH);
}

function sanitizeJobMetadata(
  raw: Record<string, unknown>,
  knownPaths?: readonly string[]
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...raw };
  for (const key of knownPaths ? REDACTED_ERROR_KEYS : ALWAYS_REDACTED_METADATA_KEYS) {
    delete sanitized[key];
  }
  if (knownPaths && Array.isArray(raw.warnings)) {
    sanitized.warnings = raw.warnings.map((warning: unknown) =>
      typeof warning === 'string' ? redactLocalPathsInError(warning, knownPaths) : warning
    );
  }
  return sanitized;
}

export function formatPersistedTransferJob(
  row: TransferJobRow,
  options?: FormatPersistedTransferJobOptions
): PersistedTransferJob {
  const redactLocalPaths = options?.redactLocalPaths === true;
  const knownPaths = redactLocalPaths ? extractJobKnownLocalPaths(row.metadataJson) : undefined;
  let metadata: Record<string, unknown> | null = null;
  if (row.metadataJson) {
    try {
      const parsed = JSON.parse(row.metadataJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = sanitizeJobMetadata(parsed as Record<string, unknown>, knownPaths);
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
    errorCode: typeof metadata?.errorCode === 'string' ? metadata.errorCode : null,
    phase: typeof metadata?.phase === 'string' ? metadata.phase : null,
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
    pauseReason: redactLocalPaths ? redactLocalPathsInError(row.pauseReason, knownPaths) : row.pauseReason,
    lastError: redactLocalPaths ? redactLocalPathsInError(row.lastError, knownPaths) : row.lastError,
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

function readTransferJobRow(jobId: string): TransferJobRow | undefined {
  return sqlite.prepare(`SELECT ${SELECT_TRANSFER_JOB_COLUMNS} FROM transfer_jobs WHERE id = ?`)
    .get(jobId) as TransferJobRow | undefined;
}

function readActiveShareCount(jobId: string): number {
  return sqlite.prepare('SELECT COUNT(*) FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
    .pluck().get(jobId) as number;
}

export function getPersistedTransferJobProgress(
  jobId: string,
  options?: FormatPersistedTransferJobOptions
): Pick<TransferJobDetails, 'job' | 'activeShareCount'> | null {
  const row = readTransferJobRow(jobId);
  if (!row) return null;
  return { job: formatPersistedTransferJob(row, options), activeShareCount: readActiveShareCount(jobId) };
}

export function getPersistedTransferJobDetails(
  jobId: string,
  options: { itemStatus?: string; itemsLimit: number; itemsOffset: number; redactLocalPaths?: boolean }
): TransferJobDetails | null {
  const row = readTransferJobRow(jobId);
  if (!row) return null;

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

  const items = options.itemsLimit === 0 ? [] : sqlite
    .prepare(
      `SELECT id, status, source_account_id as sourceAccountId, target_account_id as targetAccountId,
              source_file_id as sourceFileId, source_drive_file_id as sourceDriveFileId,
              dest_drive_file_id as destDriveFileId, local_path as localPath,
              virtual_path as virtualPath, file_name as fileName, mime_type as mimeType,
              size_bytes as sizeBytes, transferred_bytes as transferredBytes,
              expected_hash as expectedHash, verified_hash as verifiedHash,
              verified_hash_source as verifiedHashSource,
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
    ) as Array<Record<string, unknown> & { verifiedHashSource: VerifiedHashSource | null; createdAt: number; updatedAt: number }>;

  const redactLocalPaths = options.redactLocalPaths === true;
  const knownJobPaths = redactLocalPaths ? extractJobKnownLocalPaths(row.metadataJson) : undefined;

  return {
    job: formatPersistedTransferJob(row, redactLocalPaths ? { redactLocalPaths: true } : undefined),
    itemSummary,
    activeShareCount: readActiveShareCount(jobId),
    itemsPagination: {
      limit: options.itemsLimit,
      offset: options.itemsOffset,
      total: totalMatchingItems,
      returned: items.length,
      truncated: options.itemsOffset + items.length < totalMatchingItems,
    },
    items: items.map((it) => {
      const itemLocalPath = typeof it.localPath === 'string' ? it.localPath : null;
      const itemKnownPaths =
        redactLocalPaths && itemLocalPath
          ? extractJobKnownLocalPaths(row.metadataJson, [itemLocalPath])
          : knownJobPaths;
      return {
        ...it,
        ...(redactLocalPaths
          ? {
              localPath: null,
              lastError: redactLocalPathsInError(
                typeof it.lastError === 'string' ? it.lastError : null,
                itemKnownPaths
              ),
            }
          : {}),
        createdAt: Number(it.createdAt) * 1000,
        updatedAt: Number(it.updatedAt) * 1000,
      };
    }),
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
