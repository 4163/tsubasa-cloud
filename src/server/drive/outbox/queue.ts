import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { sqlite } from '../../db/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { listBackgroundJobs, type TrackedBackgroundJob } from '../core/backgroundJobs.js';
import { isMutationLocked } from '../core/localIndex.js';
import { normalizeFolderPath } from '../core/pathHelpers.js';
import { isSharePoolId } from '../core/poolRegistry.js';

export type DriveOutboxOpType =
  | 'file_move'
  | 'file_rename'
  | 'file_trash'
  | 'file_restore'
  | 'file_delete'
  | 'folder_rename_account'
  | 'folder_move_account'
  | 'folder_merge_account'
  | 'folder_trash_account'
  | 'folder_prune_account'
  | 'clear_share_account'
  | 'pool_meta_sync';

export interface FileMoveOutboxPayload {
  fileId: string;
  driveFileId: string;
  newVirtualPath: string;
  destFolder: string;
  wasTrashed: boolean;
  newName?: string;
  oldVirtualPath?: string;
  sourceFolder?: string;
}

export interface ConditionalTrashOutboxPayload {
  accountId: string;
  poolId: number;
  fileId: string;
  driveFileId: string;
  virtualPath: string;
  expectedName?: string;
  expectedParents?: string[];
}

export interface FileRenameOutboxPayload {
  fileId: string;
  driveFileId: string;
  newName: string;
  newVirtualPath: string;
  checksum?: string | null;
  strict?: boolean;
  conditionalTrash?: ConditionalTrashOutboxPayload;
}

export interface FileTrashOutboxPayload {
  fileId: string;
  driveFileId: string;
  clearAppProperties?: boolean;
  virtualPath?: string;
  sourceFolder?: string;
  expectedName?: string;
  expectedParents?: string[];
  requireUnindexed?: boolean;
}

export interface FileRestoreOutboxPayload {
  fileId: string;
  driveFileId: string;
  restoredPath?: string;
  newVirtualPath?: string;
  newName?: string;
}

export interface FileDeleteOutboxPayload {
  fileId: string;
  driveFileId: string;
  virtualPath?: string;
}

export interface FolderRenameAccountOutboxPayload {
  oldFolderPath: string;
  newFolderPath: string;
  newName: string;
  files: Array<{ id: string; driveFileId: string; newVirtualPath: string }>;
}

export interface FolderMoveAccountOutboxPayload {
  oldFolderPath: string;
  newFolderPath: string;
  destFolder: string;
  files: Array<{ id: string; driveFileId: string; newVirtualPath: string }>;
}

export interface FolderMergeAccountOutboxPayload {
  oldFolderPath: string;
  sourceFolderPathsToPrune: string[];
  ensuredFolderPaths: string[];
  files: Array<{
    id: string;
    driveFileId: string;
    newVirtualPath: string;
    destFolder: string;
    wasTrashed: boolean;
    newName?: string;
  }>;
}

export interface FolderTrashAccountOutboxPayload {
  normPath: string;
  files: Array<{ id: string; driveFileId: string }>;
}

export interface FolderPruneAccountOutboxPayload {
  sourceFolderPathsToPrune: string[];
}

export interface ClearShareAccountOutboxPayload {
  sharePoolId: number;
  rootFolderId: string | null;
  batchFolderIds?: string[];
  batchFolderNames?: string[];
}

export interface PoolMetaSyncOutboxPayload {
  poolId: number;
}

export interface EnqueueOutboxEntry {
  accountId: string;
  poolId?: number | null;
  opType: DriveOutboxOpType;
  driveFileId?: string | null;
  payload: unknown;
}

export type OutboxStatus = 'pending' | 'processing' | 'failed' | 'dead';

export interface OutboxRow {
  id: string;
  account_id: string;
  pool_id: number | null;
  op_type: DriveOutboxOpType;
  drive_file_id: string | null;
  payload_json: string;
  status: OutboxStatus;
  attempts: number;
  next_retry_at: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface OutboxEntryView {
  id: string;
  accountId: string;
  poolId: number | null;
  opType: DriveOutboxOpType;
  driveFileId: string | null;
  payloadJson: string;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export function toOutboxEntryView(row: OutboxRow): OutboxEntryView {
  return {
    id: row.id,
    accountId: row.account_id,
    poolId: row.pool_id,
    opType: row.op_type,
    driveFileId: row.drive_file_id,
    payloadJson: row.payload_json,
    status: row.status,
    attempts: row.attempts,
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface PendingDriveSyncFailure {
  accountId: string;
  driveFileId: string;
  virtualPath: string;
  fileId: string;
  attempts: number;
  lastError: string | null;
  nextRetryAt: number;
}

export interface PendingDriveSyncSummary {
  total: number;
  pending: number;
  failed: number;
  exhausted: number;
  recentFailures: PendingDriveSyncFailure[];
}

export interface BlockedOutboxTarget {
  accountId: string;
  outboxId: string;
  opType: DriveOutboxOpType;
  driveFileId: string | null;
  status: OutboxRow['status'];
  nextRetryAt: number;
}

export interface OutboxStatusSummary {
  counts: {
    pending: number;
    processing: number;
    failed: number;
    dead: number;
  };
  recentFailures: Array<{
    id: string;
    accountId: string;
    poolId: number | null;
    opType: DriveOutboxOpType;
    driveFileId: string | null;
    status: 'failed' | 'dead';
    attempts: number;
    nextRetryAt: number;
    lastError: string | null;
    createdAt: number;
    updatedAt: number;
  }>;
  pendingDriveSync: PendingDriveSyncSummary;
  jobs: TrackedBackgroundJob[];
}

export interface PendingDriveSyncRow {
  account_id: string;
  drive_file_id: string;
  virtual_path: string;
  file_id: string;
  attempts: number;
}

export interface OutboxTargets {
  driveIds: Set<string>;
  folderPaths: string[];
  isGlobal: boolean;
}

export const MAX_OUTBOX_ATTEMPTS = 8;
export const ITEM_BATCH_CONCURRENCY = 8;

type SqliteStmt = Database.Statement;

let cachedStmts: {
  insert: SqliteStmt;
  selectReadyAccounts: SqliteStmt;
  selectActiveForAccount: SqliteStmt;
  markProcessing: SqliteStmt;
  deleteById: SqliteStmt;
  markFailed: SqliteStmt;
  markDead: SqliteStmt;
  countActiveForAccount: SqliteStmt;
  countDeadForAccount: SqliteStmt;
  selectActiveFailedSummaryForAccount: SqliteStmt;
  selectFileVirtualPath: SqliteStmt;
  selectPendingDeleteDriveIds: SqliteStmt;
  hasPendingOutboxDelete: SqliteStmt;
  selectPendingDriveRows: SqliteStmt;
  selectConditionalTrashOutboxRows: SqliteStmt;
  selectPendingSyncDeadlines: SqliteStmt;
  selectPendingFolderOutboxRows: SqliteStmt;
  selectStatusCounts: SqliteStmt;
  selectRecentFailures: SqliteStmt;
  retryAll: SqliteStmt;
  retryByAccount: SqliteStmt;
  flushFailedForAccount: SqliteStmt;
  selectDuePendingDriveSync: SqliteStmt;
  selectPendingDriveSyncIdsForAccount: SqliteStmt;
  selectPendingSyncRowDeadline: SqliteStmt;
  markPendingDriveSyncFailed: SqliteStmt;
  selectActiveFileByDriveId: SqliteStmt;
  hasPendingOutboxForDriveFile: SqliteStmt;
  selectPendingDriveSyncCounts: SqliteStmt;
  selectPendingDriveSyncRecentFailures: SqliteStmt;
  selectAllActiveOutboxRows: SqliteStmt;
  selectCoalesceablePoolMetaSync: SqliteStmt;
  resetPoolMetaSyncRow: SqliteStmt;
  selectPoolAccountIdsForMetaSync: SqliteStmt;
} | null = null;

export function getStmts() {
  if (cachedStmts) {
    return cachedStmts;
  }

  cachedStmts = {
    insert: sqlite.prepare(
      `INSERT INTO drive_outbox (
        id, account_id, pool_id, op_type, drive_file_id, payload_json,
        status, attempts, next_retry_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, unixepoch(), unixepoch())`
    ),
    selectReadyAccounts: sqlite.prepare(
      `SELECT DISTINCT account_id FROM drive_outbox
       WHERE status IN ('pending', 'failed') AND next_retry_at <= ?`
    ),
    selectActiveForAccount: sqlite.prepare(
      `SELECT * FROM drive_outbox
       WHERE account_id = ? AND status IN ('pending', 'processing', 'failed', 'dead')
       ORDER BY created_at ASC, rowid ASC`
    ),
    markProcessing: sqlite.prepare(
      `UPDATE drive_outbox SET status = 'processing', updated_at = unixepoch() WHERE id = ?`
    ),
    deleteById: sqlite.prepare(`DELETE FROM drive_outbox WHERE id = ?`),
    markFailed: sqlite.prepare(
      `UPDATE drive_outbox
       SET status = 'failed', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = unixepoch()
       WHERE id = ?`
    ),
    markDead: sqlite.prepare(
      `UPDATE drive_outbox
       SET status = 'dead', attempts = ?, last_error = ?, updated_at = unixepoch()
       WHERE id = ?`
    ),
    countActiveForAccount: sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM drive_outbox WHERE account_id = ? AND status IN ('pending', 'processing', 'failed')`
    ),
    countDeadForAccount: sqlite.prepare(
      `SELECT COUNT(*) AS cnt FROM drive_outbox WHERE account_id = ? AND status = 'dead'`
    ),
    selectActiveFailedSummaryForAccount: sqlite.prepare(
      `SELECT attempts, next_retry_at, last_error
       FROM drive_outbox
       WHERE account_id = ? AND status = 'failed'
       ORDER BY next_retry_at ASC, rowid ASC
       LIMIT 1`
    ),
    selectFileVirtualPath: sqlite.prepare(
      `SELECT virtual_path FROM files WHERE id = ?`
    ),
    selectPendingDeleteDriveIds: sqlite.prepare(
      `SELECT drive_file_id FROM drive_outbox
       WHERE account_id = ? AND op_type = 'file_delete'
         AND status IN ('pending', 'processing', 'failed', 'dead') AND drive_file_id IS NOT NULL`
    ),
    hasPendingOutboxDelete: sqlite.prepare(
      `SELECT 1 FROM drive_outbox
       WHERE account_id = ? AND drive_file_id = ? AND op_type = 'file_delete'
         AND status IN ('pending', 'processing', 'failed', 'dead') LIMIT 1`
    ),
    selectPendingDriveRows: sqlite.prepare(
      `SELECT op_type, drive_file_id, payload_json FROM drive_outbox
       WHERE account_id = ? AND status IN ('pending', 'processing', 'failed', 'dead')`
    ),
    selectConditionalTrashOutboxRows: sqlite.prepare(
      `SELECT payload_json FROM drive_outbox
       WHERE op_type = 'file_rename' AND status IN ('pending', 'processing', 'failed', 'dead')
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.conditionalTrash.accountId') END = ?`
    ),
    selectPendingSyncDeadlines: sqlite.prepare(
      'SELECT account_id, drive_file_id, next_retry_at FROM pending_drive_sync WHERE attempts < ?'
    ),
    selectPendingFolderOutboxRows: sqlite.prepare(
      `SELECT op_type, payload_json FROM drive_outbox
       WHERE status IN ('pending', 'processing', 'failed', 'dead')
         AND op_type IN (
           'folder_trash_account',
           'folder_prune_account',
           'folder_merge_account',
           'folder_move_account',
           'folder_rename_account'
         )
         AND (pool_id = ? OR (? IS NOT NULL AND account_id = ?))`
    ),
    selectStatusCounts: sqlite.prepare(
      `SELECT status, COUNT(*) AS cnt FROM drive_outbox GROUP BY status`
    ),
    selectRecentFailures: sqlite.prepare(
      `SELECT id, account_id, pool_id, op_type, drive_file_id, status, attempts, next_retry_at, last_error, created_at, updated_at
       FROM drive_outbox
       WHERE status IN ('failed', 'dead')
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 50`
    ),
    retryAll: sqlite.prepare(
      `UPDATE drive_outbox
       SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL, updated_at = unixepoch()
       WHERE status IN ('failed', 'dead')`
    ),
    retryByAccount: sqlite.prepare(
      `UPDATE drive_outbox
       SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL, updated_at = unixepoch()
       WHERE account_id = ? AND status IN ('failed', 'dead')`
    ),
    flushFailedForAccount: sqlite.prepare(
      `UPDATE drive_outbox
       SET next_retry_at = 0, updated_at = unixepoch()
       WHERE account_id = ? AND status = 'failed'`
    ),
    selectDuePendingDriveSync: sqlite.prepare(
      `SELECT account_id, drive_file_id, virtual_path, file_id, attempts
       FROM pending_drive_sync
       WHERE attempts < ? AND next_retry_at <= ?
       ORDER BY next_retry_at ASC, created_at ASC`
    ),
    selectPendingDriveSyncIdsForAccount: sqlite.prepare(
      `SELECT drive_file_id FROM pending_drive_sync WHERE account_id = ?`
    ),
    selectPendingSyncRowDeadline: sqlite.prepare(
      `SELECT next_retry_at
       FROM pending_drive_sync
       WHERE account_id = ? AND drive_file_id = ? AND attempts < ?
       LIMIT 1`
    ),
    markPendingDriveSyncFailed: sqlite.prepare(
      `UPDATE pending_drive_sync
       SET attempts = ?, last_error = ?, next_retry_at = ?
       WHERE account_id = ? AND drive_file_id = ?`
    ),
    selectActiveFileByDriveId: sqlite.prepare(
      `SELECT id, virtual_path
       FROM files
       WHERE account_id = ? AND drive_file_id = ?
       LIMIT 1`
    ),
    hasPendingOutboxForDriveFile: sqlite.prepare(
      `SELECT 1
       FROM drive_outbox
       WHERE account_id = ? AND drive_file_id = ? AND status IN ('pending', 'processing', 'failed', 'dead')
       LIMIT 1`
    ),
    selectPendingDriveSyncCounts: sqlite.prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN attempts = 0 THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN attempts > 0 AND attempts < ? THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS exhausted
       FROM pending_drive_sync`
    ),
    selectPendingDriveSyncRecentFailures: sqlite.prepare(
      `SELECT account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at
       FROM pending_drive_sync
       WHERE attempts > 0 OR last_error IS NOT NULL
       ORDER BY attempts DESC, next_retry_at DESC, created_at DESC
       LIMIT 50`
    ),
    selectAllActiveOutboxRows: sqlite.prepare(
      `SELECT rowid AS queue_rowid, * FROM drive_outbox
       WHERE status IN ('pending', 'processing', 'failed', 'dead')
       ORDER BY account_id ASC, created_at ASC, rowid ASC`
    ),
    selectCoalesceablePoolMetaSync: sqlite.prepare(
      `SELECT id FROM drive_outbox
       WHERE account_id = ? AND op_type = 'pool_meta_sync' AND status IN ('pending', 'failed')
       ORDER BY created_at ASC, rowid ASC
       LIMIT 1`
    ),
    resetPoolMetaSyncRow: sqlite.prepare(
      `UPDATE drive_outbox
       SET pool_id = ?, payload_json = ?, status = 'pending', next_retry_at = 0, last_error = NULL, updated_at = unixepoch()
       WHERE id = ?`
    ),
    selectPoolAccountIdsForMetaSync: sqlite.prepare(
      `SELECT id FROM accounts WHERE pool_id = ? ORDER BY id ASC`
    ),
  };

  return cachedStmts;
}

const enqueueObservers = new Set<(entry: EnqueueOutboxEntry) => void>();

export function observeOutboxEnqueues(
  poolId: number,
  accountId: string,
  driveIds: Set<string>,
  suppressedFolders: Set<string>
): () => void {
  const observe = (entry: EnqueueOutboxEntry) => {
    if (entry.accountId === accountId) {
      if (entry.driveFileId) driveIds.add(entry.driveFileId);
      addPendingDriveIds(driveIds, entry.opType, entry.payload);
    }
    if (entry.opType === 'file_rename') {
      addConditionalTrashId(driveIds, accountId, entry.payload);
    }
    if (entry.poolId === poolId || entry.accountId === accountId) {
      addSuppressedFolderPrefixes(suppressedFolders, entry.opType, entry.payload);
    }
  };
  enqueueObservers.add(observe);
  return () => enqueueObservers.delete(observe);
}

const inlineOutboxIds = new Set<string>();

export function claimInlineOutboxEntries(ids: string[]): void {
  for (const id of ids) inlineOutboxIds.add(id);
}

export function releaseInlineOutboxEntries(ids: string[]): void {
  for (const id of ids) inlineOutboxIds.delete(id);
  scheduleDrainTrigger?.(0);
}

export function resetUnownedOutboxProcessing(): void {
  const rows = sqlite.prepare("SELECT id FROM drive_outbox WHERE status = 'processing'").all() as Array<{ id: string }>;
  const reset = sqlite.prepare("UPDATE drive_outbox SET status = 'pending', updated_at = unixepoch() WHERE id = ?");
  for (const row of rows) {
    if (!inlineOutboxIds.has(row.id)) reset.run(row.id);
  }
}

const accountDrainWaiters = new Map<string, Array<() => void>>();

let scheduleDrainTrigger: ((delayMs?: number) => void) | null = null;
let drainAccountTrigger: ((accountId: string) => Promise<void>) | null = null;
let isWorkerStoppedTrigger: (() => boolean) | null = null;
let subscribeStopTrigger: ((listener: () => void) => () => void) | null = null;

export function registerOutboxDrainTriggers(triggers: {
  scheduleDrain: (delayMs?: number) => void;
  drainAccount: (accountId: string) => Promise<void>;
  isWorkerStopped?: () => boolean;
  subscribeStop?: (listener: () => void) => () => void;
}): void {
  scheduleDrainTrigger = triggers.scheduleDrain;
  drainAccountTrigger = triggers.drainAccount;
  isWorkerStoppedTrigger = triggers.isWorkerStopped ?? null;
  subscribeStopTrigger = triggers.subscribeStop ?? null;
}

function addNormalizedFolderTarget(folderPaths: string[], rawPath: unknown): void {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return;
  }
  const normalized = normalizeFolderPath(rawPath);
  if (normalized !== '/' && !folderPaths.includes(normalized)) {
    folderPaths.push(normalized);
  }
}

function addNormalizedParentFolderTarget(folderPaths: string[], rawVirtualPath: unknown): void {
  if (typeof rawVirtualPath !== 'string' || !rawVirtualPath.trim()) {
    return;
  }
  const normalizedPath = normalizeVirtualPath(rawVirtualPath);
  const dir = path.posix.dirname(normalizedPath);
  addNormalizedFolderTarget(folderPaths, dir === '.' ? '/' : dir);
}

export function extractOutboxTargets(row: OutboxRow): OutboxTargets {
  if (row.op_type === 'pool_meta_sync') {
    return {
      driveIds: new Set<string>([`pool_meta:${row.account_id}`]),
      folderPaths: [],
      isGlobal: false,
    };
  }

  const driveIds = new Set<string>();
  const folderPaths: string[] = [];
  const isGlobal = row.op_type === 'clear_share_account';

  if (row.drive_file_id) {
    driveIds.add(row.drive_file_id);
  }

  try {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown> | null;
    if (payload && typeof payload === 'object') {
      if (typeof payload.driveFileId === 'string' && payload.driveFileId) {
        driveIds.add(payload.driveFileId);
      }
      if (Array.isArray(payload.files)) {
        for (const f of payload.files) {
          if (f && typeof f === 'object') {
            const fileObj = f as Record<string, unknown>;
            if (typeof fileObj.driveFileId === 'string' && fileObj.driveFileId) {
              driveIds.add(fileObj.driveFileId);
            }
            addNormalizedFolderTarget(folderPaths, fileObj.destFolder);
          }
        }
      }

      if (row.op_type === 'file_rename' && payload.conditionalTrash && typeof payload.conditionalTrash === 'object') {
        const trash = payload.conditionalTrash as Record<string, unknown>;
        if (typeof trash.driveFileId === 'string') driveIds.add(trash.driveFileId);
        addNormalizedParentFolderTarget(folderPaths, trash.virtualPath);
      }

      switch (row.op_type) {
        case 'file_move': {
          addNormalizedFolderTarget(folderPaths, payload.destFolder);
          addNormalizedParentFolderTarget(folderPaths, payload.newVirtualPath);
          addNormalizedFolderTarget(folderPaths, payload.sourceFolder);
          addNormalizedParentFolderTarget(folderPaths, payload.oldVirtualPath);
          break;
        }
        case 'file_rename': {
          addNormalizedParentFolderTarget(folderPaths, payload.newVirtualPath);
          break;
        }
        case 'file_trash': {
          const hadExplicitPath =
            (typeof payload.sourceFolder === 'string' && payload.sourceFolder.trim().length > 0) ||
            (typeof payload.virtualPath === 'string' && payload.virtualPath.trim().length > 0);
          addNormalizedFolderTarget(folderPaths, payload.sourceFolder);
          addNormalizedParentFolderTarget(folderPaths, payload.virtualPath);
          if (!hadExplicitPath && typeof payload.fileId === 'string' && payload.fileId) {
            const fileRow = getStmts().selectFileVirtualPath.get(payload.fileId) as
              | { virtual_path: string }
              | undefined;
            addNormalizedParentFolderTarget(folderPaths, fileRow?.virtual_path);
          }
          break;
        }
        case 'file_restore': {
          const target =
            typeof payload.restoredPath === 'string'
              ? payload.restoredPath
              : typeof payload.newVirtualPath === 'string'
                ? payload.newVirtualPath
                : undefined;
          addNormalizedParentFolderTarget(folderPaths, target);
          break;
        }
        case 'file_delete': {
          if (typeof payload.virtualPath === 'string' && payload.virtualPath.trim().length > 0) {
            addNormalizedParentFolderTarget(folderPaths, payload.virtualPath);
          } else if (typeof payload.fileId === 'string' && payload.fileId) {
            const fileRow = getStmts().selectFileVirtualPath.get(payload.fileId) as
              | { virtual_path: string }
              | undefined;
            addNormalizedParentFolderTarget(folderPaths, fileRow?.virtual_path);
          }
          break;
        }
        case 'folder_rename_account': {
          addNormalizedFolderTarget(folderPaths, payload.oldFolderPath);
          addNormalizedFolderTarget(folderPaths, payload.newFolderPath);
          break;
        }
        case 'folder_move_account': {
          addNormalizedFolderTarget(folderPaths, payload.oldFolderPath);
          addNormalizedFolderTarget(folderPaths, payload.newFolderPath);
          addNormalizedFolderTarget(folderPaths, payload.destFolder);
          break;
        }
        case 'folder_merge_account': {
          addNormalizedFolderTarget(folderPaths, payload.oldFolderPath);
          if (Array.isArray(payload.sourceFolderPathsToPrune)) {
            for (const p of payload.sourceFolderPathsToPrune) {
              addNormalizedFolderTarget(folderPaths, p);
            }
          }
          if (Array.isArray(payload.ensuredFolderPaths)) {
            for (const p of payload.ensuredFolderPaths) {
              addNormalizedFolderTarget(folderPaths, p);
            }
          }
          break;
        }
        case 'folder_trash_account': {
          addNormalizedFolderTarget(folderPaths, payload.normPath);
          break;
        }
        case 'folder_prune_account': {
          if (Array.isArray(payload.sourceFolderPathsToPrune)) {
            for (const p of payload.sourceFolderPathsToPrune) {
              addNormalizedFolderTarget(folderPaths, p);
            }
          }
          break;
        }
      }
    }
  } catch {
  }

  return { driveIds, folderPaths, isGlobal };
}

function folderPathsOverlap(a: string, b: string): boolean {
  const normA = normalizeFolderPath(a);
  const normB = normalizeFolderPath(b);
  if (normA === '/' || normB === '/') {
    return false;
  }
  if (normA === normB) return true;
  if (normB.startsWith(`${normA}/`)) return true;
  if (normA.startsWith(`${normB}/`)) return true;
  return false;
}

export function targetsOverlap(a: OutboxTargets, b: OutboxTargets): boolean {
  if (a.isGlobal || b.isGlobal) {
    return true;
  }
  for (const id of a.driveIds) {
    if (b.driveIds.has(id)) {
      return true;
    }
  }
  for (const pathA of a.folderPaths) {
    for (const pathB of b.folderPaths) {
      if (folderPathsOverlap(pathA, pathB)) {
        return true;
      }
    }
  }
  return false;
}

export function selectNextReadyForAccount(accountId: string, now: number): OutboxRow | undefined {
  const rows = getStmts().selectActiveForAccount.all(accountId) as OutboxRow[];
  const blockedTargets: OutboxTargets[] = [];

  for (const row of rows) {
    const targets = extractOutboxTargets(row);
    const isReady =
      (row.status === 'pending' || row.status === 'failed') && row.next_retry_at <= now;

    if (!isReady) {
      blockedTargets.push(targets);
      continue;
    }

    if (blockedTargets.some((blocked) => targetsOverlap(targets, blocked))) {
      blockedTargets.push(targets);
      continue;
    }

    return row;
  }

  return undefined;
}

export function getNextActionableRetryAt(minRowId?: number): number | null {
  const rows = getStmts().selectAllActiveOutboxRows.all() as Array<OutboxRow & { queue_rowid: number }>;
  type Prerequisite = { targets: OutboxTargets; deadline: number | null };
  const previousByAccount = new Map<string, Prerequisite[]>();
  const prerequisitesByAccount = new Map<string, Map<string, number | null>>();
  let nextRetryAt: number | null = null;
  const includeDeadline = (deadline: number | null) => {
    if (deadline !== null) {
      nextRetryAt = nextRetryAt === null ? deadline : Math.min(nextRetryAt, deadline);
    }
  };
  const addDrivePrerequisite = (accountId: string, driveFileId: string, deadline: number | null) => {
    const byDriveId = prerequisitesByAccount.get(accountId) ?? new Map<string, number | null>();
    const previous = byDriveId.get(driveFileId);
    byDriveId.set(driveFileId, previous === undefined ? deadline
      : previous === null || deadline === null ? null : Math.min(previous, deadline));
    prerequisitesByAccount.set(accountId, byDriveId);
  };
  for (const row of rows) {
    const previous = previousByAccount.get(row.account_id) ?? [];
    const targets = extractOutboxTargets(row);
    let deadline: number | null = null;
    if (row.status === 'pending' || row.status === 'failed') {
      deadline = row.next_retry_at;
      let hasPrerequisite = false;
      for (const prerequisite of previous) {
        if (!targetsOverlap(prerequisite.targets, targets)) continue;
        if (minRowId === undefined || prerequisite.deadline === null) {
          deadline = null;
          break;
        }
        deadline = hasPrerequisite ? Math.min(deadline, prerequisite.deadline) : prerequisite.deadline;
        hasPrerequisite = true;
      }
    }
    if (minRowId === undefined || row.queue_rowid > minRowId) includeDeadline(deadline);
    previous.push({ targets, deadline });
    previousByAccount.set(row.account_id, previous);
    for (const id of targets.driveIds) addDrivePrerequisite(row.account_id, id, deadline);
    if (row.op_type === 'file_rename') {
      try {
        const payload = JSON.parse(row.payload_json) as FileRenameOutboxPayload;
        const trash = payload.conditionalTrash;
        if (trash) addDrivePrerequisite(trash.accountId, trash.driveFileId, deadline);
      } catch {
      }
    }
  }
  const pendingSync = getStmts().selectPendingSyncDeadlines.all(MAX_OUTBOX_ATTEMPTS) as Array<{ account_id: string; drive_file_id: string; next_retry_at: number }>;
  for (const row of pendingSync) {
    if (isMutationLocked(row.account_id, row.drive_file_id)) continue;
    const prerequisite = prerequisitesByAccount.get(row.account_id)?.get(row.drive_file_id);
    includeDeadline(prerequisite === undefined ? row.next_retry_at : prerequisite);
  }
  return nextRetryAt;
}

export function notifyAccountDrainWaitersIfIdle(accountId: string): void {
  const waiters = accountDrainWaiters.get(accountId);
  if (!waiters || waiters.length === 0) {
    return;
  }
  const row = getStmts().countActiveForAccount.get(accountId) as { cnt: number } | undefined;
  if ((row?.cnt ?? 0) === 0) {
    accountDrainWaiters.delete(accountId);
    for (const resolve of waiters) {
      resolve();
    }
  }
}

export function insertOutboxEntries(entries: EnqueueOutboxEntry[]): string[] {
  if (entries.length === 0) {
    return [];
  }

  const stmts = getStmts();
  const ids: string[] = [];

  for (const entry of entries) {
    const id = randomUUID();
    stmts.insert.run(
      id,
      entry.accountId,
      entry.poolId ?? null,
      entry.opType,
      entry.driveFileId ?? null,
      JSON.stringify(entry.payload)
    );
    ids.push(id);
    for (const observe of enqueueObservers) observe(entry);
  }
  return ids;
}

function upsertCoalescedPoolMetaSync(accountId: string, poolId: number, payload: PoolMetaSyncOutboxPayload, payloadJson: string): void {
  const stmts = getStmts();
  const existing = stmts.selectCoalesceablePoolMetaSync.get(accountId) as { id: string } | undefined;
  if (existing) {
    stmts.resetPoolMetaSyncRow.run(poolId, payloadJson, existing.id);
  } else {
    insertOutboxEntries([
      {
        accountId,
        poolId,
        opType: 'pool_meta_sync',
        driveFileId: null,
        payload,
      },
    ]);
  }
}

export function enqueuePoolMetaSyncForAccount(accountId: string, poolId: number): void {
  if (isSharePoolId(poolId)) {
    return;
  }
  const payload: PoolMetaSyncOutboxPayload = { poolId };
  const payloadJson = JSON.stringify(payload);
  sqlite
    .transaction(() => {
      upsertCoalescedPoolMetaSync(accountId, poolId, payload, payloadJson);
    })
    .immediate();
  queueMicrotask(() => {
    scheduleDrainTrigger?.(0);
  });
}

export function enqueuePoolMetaSyncForPool(poolId: number, excludeAccountId?: string): void {
  if (isSharePoolId(poolId)) {
    return;
  }
  const accountRows = getStmts().selectPoolAccountIdsForMetaSync.all(poolId) as Array<{ id: string }>;
  const targetAccountIds = excludeAccountId
    ? accountRows.map((row) => row.id).filter((id) => id !== excludeAccountId)
    : accountRows.map((row) => row.id);
  if (targetAccountIds.length === 0) {
    return;
  }
  const payload: PoolMetaSyncOutboxPayload = { poolId };
  const payloadJson = JSON.stringify(payload);
  sqlite
    .transaction(() => {
      for (const accountId of targetAccountIds) {
        upsertCoalescedPoolMetaSync(accountId, poolId, payload, payloadJson);
      }
    })
    .immediate();
  queueMicrotask(() => {
    scheduleDrainTrigger?.(0);
  });
}

function assertNoDeadForAccount(accountId: string): void {
  const deadRow = getStmts().countDeadForAccount.get(accountId) as { cnt: number } | undefined;
  const deadCount = deadRow?.cnt ?? 0;
  if (deadCount > 0) {
    throw new Error(`Drive outbox has ${deadCount} dead item(s) for account ${accountId}`);
  }
}

function awaitAccountDrainPass(
  accountId: string,
  passPromise: Promise<void>,
  remainingMs: number
): Promise<'completed' | 'stopped' | 'timedOut'> {
  if (remainingMs <= 0) {
    return Promise.resolve('timedOut');
  }
  if (isWorkerStoppedTrigger?.()) {
    return Promise.resolve('stopped');
  }

  let timer: NodeJS.Timeout | null = null;
  let unsubscribeStop: (() => void) | null = null;

  return new Promise<'completed' | 'stopped' | 'timedOut'>((resolve) => {
    let settled = false;
    const finish = (outcome: 'completed' | 'stopped' | 'timedOut') => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (unsubscribeStop) {
        unsubscribeStop();
        unsubscribeStop = null;
      }
      resolve(outcome);
    };

    if (subscribeStopTrigger) {
      unsubscribeStop = subscribeStopTrigger(() => finish('stopped'));
    }

    timer = setTimeout(() => finish('timedOut'), remainingMs);
    timer.unref?.();

    void passPromise.then(
      () => finish('completed'),
      (err) => {
        console.error(`Drive outbox drain failed for account ${accountId}:`, err);
        finish('completed');
      }
    );
  });
}

export async function drainOutboxForAccount(accountId: string, timeoutMs = 60_000): Promise<void> {
  const stmts = getStmts();
  const initialRow = stmts.countActiveForAccount.get(accountId) as { cnt: number } | undefined;
  if ((initialRow?.cnt ?? 0) === 0) {
    assertNoDeadForAccount(accountId);
    return;
  }

  if (isWorkerStoppedTrigger?.()) {
    throw new Error(`Drive outbox worker is stopped; cannot drain account ${accountId}`);
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);

  if (!drainAccountTrigger) {
    stmts.flushFailedForAccount.run(accountId);
    await new Promise<void>((resolve, reject) => {
      const checkRow = stmts.countActiveForAccount.get(accountId) as { cnt: number } | undefined;
      if ((checkRow?.cnt ?? 0) === 0) {
        resolve();
        return;
      }

      const waiters = accountDrainWaiters.get(accountId) ?? [];
      const onDone = () => {
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(() => {
        const list = accountDrainWaiters.get(accountId);
        if (list) {
          const idx = list.indexOf(onDone);
          if (idx !== -1) list.splice(idx, 1);
          if (list.length === 0) accountDrainWaiters.delete(accountId);
        }
        reject(new Error(`Timed out waiting for drive outbox drain on account ${accountId}`));
      }, Math.max(0, timeoutMs));
      timer.unref?.();

      waiters.push(onDone);
      accountDrainWaiters.set(accountId, waiters);
    });

    assertNoDeadForAccount(accountId);
    return;
  }

  while (true) {
    const activeRow = stmts.countActiveForAccount.get(accountId) as { cnt: number } | undefined;
    if ((activeRow?.cnt ?? 0) === 0) {
      break;
    }

    if (isWorkerStoppedTrigger?.()) {
      throw new Error(`Drive outbox worker is stopped; cannot drain account ${accountId}`);
    }

    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) {
      throw new Error(`Timed out waiting for drive outbox drain on account ${accountId}`);
    }

    stmts.flushFailedForAccount.run(accountId);
    const outcome = await awaitAccountDrainPass(accountId, drainAccountTrigger(accountId), timeLeft);
    if (outcome === 'stopped' || isWorkerStoppedTrigger?.()) {
      throw new Error(`Drive outbox worker stopped while draining account ${accountId}`);
    }
    if (outcome === 'timedOut') {
      throw new Error(`Timed out waiting for drive outbox drain on account ${accountId}`);
    }

    const afterRow = stmts.countActiveForAccount.get(accountId) as { cnt: number } | undefined;
    const remainingActive = afterRow?.cnt ?? 0;
    if (remainingActive === 0) {
      break;
    }

    if (!selectNextReadyForAccount(accountId, Date.now())) {
      assertNoDeadForAccount(accountId);
      const failedSummary = stmts.selectActiveFailedSummaryForAccount.get(accountId) as
        | { attempts: number; next_retry_at: number; last_error: string | null }
        | undefined;
      const errDetail = failedSummary?.last_error ? ` (last error: ${failedSummary.last_error})` : '';
      throw new Error(
        `Drive outbox drain paused for account ${accountId}: ${remainingActive} item(s) waiting for retry backoff${errDetail}`
      );
    }
  }

  assertNoDeadForAccount(accountId);
}

export function getPendingDriveSyncDriveIds(accountId: string): Set<string> {
  const rows = getStmts().selectPendingDriveSyncIdsForAccount.all(accountId) as Array<{
    drive_file_id: string;
  }>;
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.drive_file_id) {
      ids.add(row.drive_file_id);
    }
  }
  return ids;
}

export function hasPendingOutboxDelete(accountId: string, driveFileId: string): boolean {
  return Boolean(getStmts().hasPendingOutboxDelete.get(accountId, driveFileId));
}

export function getPendingOutboxDeleteDriveIds(accountId: string): Set<string> {
  const rows = getStmts().selectPendingDeleteDriveIds.all(accountId) as Array<{ drive_file_id: string }>;
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.drive_file_id) {
      ids.add(row.drive_file_id);
    }
  }
  return ids;
}

function addPendingDriveIds(ids: Set<string>, opType: DriveOutboxOpType, payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const { driveFileId, files } = payload as { driveFileId?: string; files?: Array<{ driveFileId?: string }> };
  if (typeof driveFileId === 'string' && driveFileId) ids.add(driveFileId);
  if (!Array.isArray(files)) return;
  if (
    opType === 'folder_rename_account' ||
    opType === 'folder_move_account' ||
    opType === 'folder_merge_account' ||
    opType === 'folder_trash_account'
  ) {
    for (const file of files) {
      if (typeof file?.driveFileId === 'string' && file.driveFileId) ids.add(file.driveFileId);
    }
  }
}

function addConditionalTrashId(ids: Set<string>, accountId: string, payload: unknown): void {
  const trash = (payload as FileRenameOutboxPayload | null)?.conditionalTrash;
  if (trash?.accountId === accountId && trash.driveFileId) ids.add(trash.driveFileId);
}

export function getPendingOutboxDriveIds(accountId: string): Set<string> {
  const rows = getStmts().selectPendingDriveRows.all(accountId) as Array<{
    op_type: DriveOutboxOpType;
    drive_file_id: string | null;
    payload_json: string;
  }>;
  const ids = new Set<string>();

  for (const row of rows) {
    if (row.drive_file_id) {
      ids.add(row.drive_file_id);
    }
    try {
      addPendingDriveIds(ids, row.op_type, JSON.parse(row.payload_json));
    } catch {
    }
  }

  for (const row of getStmts().selectConditionalTrashOutboxRows.all(accountId) as Array<{ payload_json: string }>) {
    try {
      addConditionalTrashId(ids, accountId, JSON.parse(row.payload_json));
    } catch {
    }
  }
  return ids;
}

function addSuppressedFolderPrefix(target: Set<string>, rawPath: unknown): void {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return;
  }
  const normalized = normalizeFolderPath(rawPath);
  if (normalized !== '/') {
    target.add(normalized);
  }
}

function addSuppressedFolderPrefixes(
  suppressed: Set<string>, opType: DriveOutboxOpType, rawPayload: unknown
): void {
  if (!rawPayload || typeof rawPayload !== 'object') return;
  const payload = rawPayload as Record<string, unknown>;
  switch (opType) {
    case 'folder_trash_account':
      addSuppressedFolderPrefix(suppressed, payload.normPath);
      break;
    case 'folder_move_account':
    case 'folder_rename_account':
      addSuppressedFolderPrefix(suppressed, payload.oldFolderPath);
      break;
    case 'folder_merge_account':
    case 'folder_prune_account':
      if (Array.isArray(payload.sourceFolderPathsToPrune)) {
        for (const p of payload.sourceFolderPathsToPrune) {
          addSuppressedFolderPrefix(suppressed, p);
        }
      }
      break;
  }
}

export function getPendingOutboxSuppressedFolderPaths(
  poolId: number,
  accountId?: string
): Set<string> {
  const rows = getStmts().selectPendingFolderOutboxRows.all(
    poolId,
    accountId ?? null,
    accountId ?? null
  ) as Array<{ op_type: DriveOutboxOpType; payload_json: string }>;

  const suppressed = new Set<string>();
  for (const row of rows) {
    try {
      addSuppressedFolderPrefixes(suppressed, row.op_type, JSON.parse(row.payload_json));
    } catch {
    }
  }

  return suppressed;
}

export function isFolderPathSuppressed(
  folderPath: string,
  suppressedPrefixes: Iterable<string>
): boolean {
  const normalized = normalizeFolderPath(folderPath);
  if (normalized === '/') {
    return false;
  }
  for (const rawPrefix of suppressedPrefixes) {
    if (!rawPrefix) {
      continue;
    }
    const prefix = normalizeFolderPath(rawPrefix);
    if (prefix === '/') {
      continue;
    }
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function resetOutboxQueueStateForTests(): void {
  for (const waiters of accountDrainWaiters.values()) {
    for (const resolve of waiters) {
      resolve();
    }
  }
  accountDrainWaiters.clear();
  inlineOutboxIds.clear();
  enqueueObservers.clear();
  cachedStmts = null;
}

export function getBlockedOutboxTargetsSnapshot(now = Date.now()): BlockedOutboxTarget[] {
  const rows = getStmts().selectAllActiveOutboxRows.all() as OutboxRow[];
  const blocked: BlockedOutboxTarget[] = [];
  let currentAccountId: string | null = null;
  let blockedTargets: OutboxTargets[] = [];

  for (const row of rows) {
    if (row.account_id !== currentAccountId) {
      currentAccountId = row.account_id;
      blockedTargets = [];
    }

    const targets = extractOutboxTargets(row);
    const isReady =
      (row.status === 'pending' || row.status === 'failed') && row.next_retry_at <= now;

    if (!isReady) {
      blockedTargets.push(targets);
      continue;
    }

    if (blockedTargets.some((existing) => targetsOverlap(targets, existing))) {
      blockedTargets.push(targets);
      blocked.push({
        accountId: row.account_id,
        outboxId: row.id,
        opType: row.op_type,
        driveFileId: row.drive_file_id,
        status: row.status,
        nextRetryAt: row.next_retry_at,
      });
    }
  }

  return blocked;
}

export function getPendingDriveSyncSummary(poolId?: number): PendingDriveSyncSummary {
  const stmts = getStmts();
  const countsRow = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT
               COUNT(*) AS total,
               SUM(CASE WHEN attempts = 0 THEN 1 ELSE 0 END) AS pending,
               SUM(CASE WHEN attempts > 0 AND attempts < ? THEN 1 ELSE 0 END) AS failed,
               SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS exhausted
             FROM pending_drive_sync
             WHERE account_id IN (SELECT id FROM accounts WHERE pool_id = ?)`
          )
          .get(MAX_OUTBOX_ATTEMPTS, MAX_OUTBOX_ATTEMPTS, poolId)
      : stmts.selectPendingDriveSyncCounts.get(MAX_OUTBOX_ATTEMPTS, MAX_OUTBOX_ATTEMPTS)
  ) as
    | {
        total: number | null;
        pending: number | null;
        failed: number | null;
        exhausted: number | null;
      }
    | undefined;

  const failureRows = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT account_id, drive_file_id, virtual_path, file_id, attempts, last_error, next_retry_at
             FROM pending_drive_sync
             WHERE (attempts > 0 OR last_error IS NOT NULL)
               AND account_id IN (SELECT id FROM accounts WHERE pool_id = ?)
             ORDER BY attempts DESC, next_retry_at DESC, created_at DESC
             LIMIT 25`
          )
          .all(poolId)
      : stmts.selectPendingDriveSyncRecentFailures.all()
  ) as Array<{
    account_id: string;
    drive_file_id: string;
    virtual_path: string;
    file_id: string;
    attempts: number;
    last_error: string | null;
    next_retry_at: number;
  }>;

  return {
    total: Number(countsRow?.total ?? 0),
    pending: Number(countsRow?.pending ?? 0),
    failed: Number(countsRow?.failed ?? 0),
    exhausted: Number(countsRow?.exhausted ?? 0),
    recentFailures: failureRows.map((row) => ({
      accountId: row.account_id,
      driveFileId: row.drive_file_id,
      virtualPath: row.virtual_path,
      fileId: row.file_id,
      attempts: row.attempts,
      lastError: row.last_error,
      nextRetryAt: row.next_retry_at,
    })),
  };
}

export function getOutboxStatusSummary(poolId?: number): OutboxStatusSummary {
  const stmts = getStmts();
  const countRows = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT status, COUNT(*) as cnt
             FROM drive_outbox
             WHERE pool_id = ? OR (pool_id IS NULL AND account_id IN (SELECT id FROM accounts WHERE pool_id = ?))
             GROUP BY status`
          )
          .all(poolId, poolId)
      : stmts.selectStatusCounts.all()
  ) as Array<{
    status: 'pending' | 'processing' | 'failed' | 'dead';
    cnt: number;
  }>;

  const counts = {
    pending: 0,
    processing: 0,
    failed: 0,
    dead: 0,
  };
  for (const row of countRows) {
    counts[row.status] = Number(row.cnt);
  }

  const failureRows = (
    poolId !== undefined
      ? sqlite
          .prepare(
            `SELECT id, account_id, pool_id, op_type, drive_file_id, status, attempts,
                    next_retry_at, last_error, created_at, updated_at
             FROM drive_outbox
             WHERE status IN ('failed', 'dead')
               AND (pool_id = ? OR (pool_id IS NULL AND account_id IN (SELECT id FROM accounts WHERE pool_id = ?)))
             ORDER BY updated_at DESC
             LIMIT 25`
          )
          .all(poolId, poolId)
      : stmts.selectRecentFailures.all()
  ) as Array<{
    id: string;
    account_id: string;
    pool_id: number | null;
    op_type: DriveOutboxOpType;
    drive_file_id: string | null;
    status: 'failed' | 'dead';
    attempts: number;
    next_retry_at: number;
    last_error: string | null;
    created_at: number;
    updated_at: number;
  }>;

  return {
    counts,
    recentFailures: failureRows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      poolId: row.pool_id,
      opType: row.op_type,
      driveFileId: row.drive_file_id,
      status: row.status,
      attempts: row.attempts,
      nextRetryAt: row.next_retry_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    pendingDriveSync: getPendingDriveSyncSummary(poolId),
    jobs: listBackgroundJobs(),
  };
}

export function retryOutboxEntries(accountId?: string): { retriedCount: number } {
  const stmts = getStmts();
  const info = accountId ? stmts.retryByAccount.run(accountId) : stmts.retryAll.run();
  const retriedCount = Number(info.changes ?? 0);
  const readyRows = stmts.selectReadyAccounts.all(Date.now()) as Array<{ account_id: string }>;
  if ((retriedCount > 0 || readyRows.length > 0) && scheduleDrainTrigger) {
    scheduleDrainTrigger(0);
  }
  return { retriedCount };
}

export function listOutboxEntries(options: {
  status?: OutboxStatus;
  accountId?: string;
  limit: number;
}): OutboxEntryView[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (options.status) {
    conditions.push('status = ?');
    params.push(options.status);
  }
  if (options.accountId) {
    conditions.push('account_id = ?');
    params.push(options.accountId);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(options.limit);

  const rows = sqlite
    .prepare(
      `SELECT
         id,
         account_id,
         pool_id,
         op_type,
         drive_file_id,
         payload_json,
         status,
         attempts,
         next_retry_at,
         last_error,
         created_at,
         updated_at
       FROM drive_outbox
       ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`
    )
    .all(...params) as OutboxRow[];

  return rows.map(toOutboxEntryView);
}

export type DeleteOutboxEntryResult =
  | { outcome: 'not_found' }
  | { outcome: 'conflict'; status: OutboxStatus }
  | { outcome: 'deleted'; id: string; status: OutboxStatus; wasPending: boolean };

export function deleteOutboxEntry(id: string, force: boolean): DeleteOutboxEntryResult {
  const existing = sqlite
    .prepare('SELECT id, status FROM drive_outbox WHERE id = ? LIMIT 1')
    .get(id) as { id: string; status: OutboxStatus } | undefined;

  if (!existing) {
    return { outcome: 'not_found' };
  }

  const isPending = existing.status === 'pending' || existing.status === 'processing';
  if (isPending && !force) {
    return { outcome: 'conflict', status: existing.status };
  }

  getStmts().deleteById.run(id);
  scheduleDrainTrigger?.(0);
  return {
    outcome: 'deleted',
    id: existing.id,
    status: existing.status,
    wasPending: isPending,
  };
}

export function purgeOutboxEntries(options: {
  force: boolean;
  accountId?: string;
}): { deletedCount: number; droppedPendingCount: number } {
  const { force, accountId } = options;
  const result = sqlite
    .transaction(() => {
      const statuses: OutboxStatus[] = force ? ['dead', 'failed', 'pending'] : ['dead', 'failed'];
      const placeholders = statuses.map(() => '?').join(', ');
      const params: unknown[] = [...statuses];
      let accountClause = '';
      if (accountId) {
        accountClause = ' AND account_id = ?';
        params.push(accountId);
      }

      let droppedPendingCount = 0;
      if (force) {
        const pendingParams: unknown[] = accountId ? [accountId] : [];
        const pendingRow = sqlite
          .prepare(
            `SELECT COUNT(*) as cnt FROM drive_outbox WHERE status = 'pending'${
              accountId ? ' AND account_id = ?' : ''
            }`
          )
          .get(...pendingParams) as { cnt: number } | undefined;
        droppedPendingCount = Number(pendingRow?.cnt ?? 0);
      }

      const info = sqlite
        .prepare(`DELETE FROM drive_outbox WHERE status IN (${placeholders})${accountClause}`)
        .run(...params);

      return {
        deletedCount: info.changes,
        droppedPendingCount,
      };
    })
    .immediate();
  if (result.deletedCount > 0) scheduleDrainTrigger?.(0);
  return result;
}
