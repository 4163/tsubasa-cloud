import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeDbFingerprint, resolveDbPath } from '../paths.js';
import { normalizeVirtualPath } from '../virtualPath.js';

export const dbPath = resolveDbPath();
export const dbFingerprint = computeDbFingerprint(dbPath);

if (dbPath !== ':memory:') {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

export const sqlite = new Database(dbPath);

sqlite.pragma('busy_timeout = 5000');
export const journalMode = String(sqlite.pragma('journal_mode = WAL', { simple: true }) ?? 'wal');
sqlite.pragma('synchronous = NORMAL');
sqlite.pragma('cache_size = -64000');
sqlite.pragma('temp_store = MEMORY');
sqlite.pragma('mmap_size = 268435456');
sqlite.pragma('foreign_keys = ON');
sqlite.pragma('wal_autocheckpoint = 2000');
sqlite.pragma('journal_size_limit = 67108864');

export const db = drizzle(sqlite, { schema });
export type DatabaseInstance = typeof db;

export function openReadOnlySnapshot(): Database.Database | null {
  if (dbPath === ':memory:') {
    return null;
  }
  const snapshot = new Database(dbPath, { readonly: true });
  snapshot.pragma('busy_timeout = 5000');
  return snapshot;
}

let globalPoolRevisionEpoch = Date.now() * 1000 + crypto.randomInt(1000);
const poolRevisions = new Map<number, number>();

export function getPoolRevision(poolId: number): number {
  return globalPoolRevisionEpoch + (poolRevisions.get(poolId) ?? 0);
}

export function bumpPoolRevision(poolId?: number): number {
  if (poolId === undefined) {
    globalPoolRevisionEpoch += 1;
    return globalPoolRevisionEpoch;
  }
  const next = (poolRevisions.get(poolId) ?? 0) + 1;
  poolRevisions.set(poolId, next);
  return globalPoolRevisionEpoch + next;
}

export function getPoolRevisionsSnapshot(): Record<number, number> {
  return Object.fromEntries(poolRevisions);
}

export function resetPoolRevisionsForTests(): void {
  poolRevisions.clear();
  globalPoolRevisionEpoch += 1;
}

export function chunkArray<T>(items: readonly T[], chunkSize = 400): T[][] {
  if (chunkSize <= 0 || !Number.isInteger(chunkSize)) {
    throw new RangeError(`chunkSize must be a positive integer, got ${chunkSize}`);
  }
  if (items.length === 0) {
    return [];
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export function buildDirectoryPrefixBounds(dirPath: string): { lower: string; upper: string } {
  const normalized = normalizeVirtualPath(dirPath);
  const cleanDir = normalized === '/' ? '' : normalized.replace(/\/+$/, '');
  if (!cleanDir) {
    return { lower: '/', upper: '0' };
  }
  return { lower: `${cleanDir}/`, upper: `${cleanDir}0` };
}

function prepareRenameStatements() {
  return {
    getAccountById: sqlite.prepare('SELECT id, email FROM accounts WHERE id = ?'),
    getAccountByEmailExcludingId: sqlite.prepare('SELECT id, email FROM accounts WHERE email = ? AND id != ?'),
    updateAccountIdAndEmail: sqlite.prepare('UPDATE accounts SET id = ?, email = ? WHERE id = ?'),
    deleteAccountById: sqlite.prepare('DELETE FROM accounts WHERE id = ?'),
    updateFilesAccount: sqlite.prepare('UPDATE files SET account_id = ? WHERE account_id = ?'),
    updateDriveFolderPathsAccount: sqlite.prepare(
      'UPDATE OR IGNORE drive_folder_paths SET account_id = ? WHERE account_id = ?'
    ),
    deleteMergedDriveFolderPaths: sqlite.prepare('DELETE FROM drive_folder_paths WHERE account_id = ?'),
    updateTransferLogsAccount: sqlite.prepare('UPDATE transfer_logs SET account_id = ? WHERE account_id = ?'),
    updateShareLinksAccount: sqlite.prepare('UPDATE share_links SET account_id = ? WHERE account_id = ?'),
    deleteConflictingShareLinks: sqlite.prepare(
      `DELETE FROM share_links
       WHERE account_id = ?
         AND EXISTS (
           SELECT 1 FROM share_links AS target
           WHERE target.account_id = ?
             AND target.pool_id = share_links.pool_id
             AND target.batch_folder_name = share_links.batch_folder_name
         )`
    ),
    updatePendingDriveSyncAccount: sqlite.prepare('UPDATE pending_drive_sync SET account_id = ? WHERE account_id = ?'),
    updateDriveOutboxAccount: sqlite.prepare('UPDATE drive_outbox SET account_id = ? WHERE account_id = ?'),
    updateReplacementTargetAccount: sqlite.prepare(`
      UPDATE drive_outbox SET payload_json = json_set(payload_json, '$.conditionalTrash.accountId', ?)
      WHERE op_type = 'file_rename'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.conditionalTrash.accountId') END = ?
    `),
    updateTransferJobsAccount: sqlite.prepare('UPDATE transfer_jobs SET account_id = ? WHERE account_id = ?'),
    updateTransferJobItemsSourceAccount: sqlite.prepare(
      'UPDATE transfer_job_items SET source_account_id = ? WHERE source_account_id = ?'
    ),
    updateTransferJobItemsTargetAccount: sqlite.prepare(
      'UPDATE transfer_job_items SET target_account_id = ? WHERE target_account_id = ?'
    ),
    updateTransferJobSharesSourceAccount: sqlite.prepare(
      'UPDATE transfer_job_shares SET source_account_id = ? WHERE source_account_id = ?'
    ),
    deleteConflictingTransferJobShares: sqlite.prepare(
      `DELETE FROM transfer_job_shares
       WHERE target_account_id = ?
         AND EXISTS (
           SELECT 1 FROM transfer_job_shares AS target
           WHERE target.target_account_id = ?
             AND target.job_id = transfer_job_shares.job_id
             AND target.source_folder_id = transfer_job_shares.source_folder_id
             AND target.permission_id = transfer_job_shares.permission_id
         )`
    ),
    updateTransferJobSharesTargetAccount: sqlite.prepare(
      'UPDATE transfer_job_shares SET target_account_id = ? WHERE target_account_id = ?'
    ),
    deleteConflictingPendingDriveSync: sqlite.prepare(
      `DELETE FROM pending_drive_sync
       WHERE account_id = ?
         AND EXISTS (
           SELECT 1 FROM pending_drive_sync AS target
           WHERE target.account_id = ?
             AND target.drive_file_id = pending_drive_sync.drive_file_id
         )`
    ),
    hasAnyChildRowsForAccount: sqlite.prepare(
      `SELECT 1 WHERE
         EXISTS (SELECT 1 FROM files WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM drive_folder_paths WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM transfer_logs WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM share_links WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM pending_drive_sync WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM drive_outbox WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM transfer_jobs WHERE account_id = ?) OR
         EXISTS (SELECT 1 FROM transfer_job_items WHERE source_account_id = ? OR target_account_id = ?) OR
         EXISTS (SELECT 1 FROM transfer_job_shares WHERE source_account_id = ? OR target_account_id = ?)`
    ),
  };
}

type RenameStatements = ReturnType<typeof prepareRenameStatements>;
let renameStatements: RenameStatements | null = null;

function getRenameStatements(): RenameStatements {
  if (!renameStatements) {
    renameStatements = prepareRenameStatements();
  }
  return renameStatements;
}

function reassignAccountRows(stmts: RenameStatements, oldId: string, targetId: string): number {
  stmts.deleteConflictingShareLinks.run(oldId, targetId);
  stmts.deleteConflictingPendingDriveSync.run(oldId, targetId);
  stmts.deleteConflictingTransferJobShares.run(oldId, targetId);
  const filesRes = stmts.updateFilesAccount.run(targetId, oldId);
  stmts.updateDriveFolderPathsAccount.run(targetId, oldId);
  stmts.deleteMergedDriveFolderPaths.run(oldId);
  stmts.updateTransferLogsAccount.run(targetId, oldId);
  stmts.updateShareLinksAccount.run(targetId, oldId);
  stmts.updatePendingDriveSyncAccount.run(targetId, oldId);
  stmts.updateDriveOutboxAccount.run(targetId, oldId);
  stmts.updateReplacementTargetAccount.run(targetId, oldId);
  stmts.updateTransferJobsAccount.run(targetId, oldId);
  stmts.updateTransferJobItemsSourceAccount.run(targetId, oldId);
  stmts.updateTransferJobItemsTargetAccount.run(targetId, oldId);
  stmts.updateTransferJobSharesSourceAccount.run(targetId, oldId);
  stmts.updateTransferJobSharesTargetAccount.run(targetId, oldId);
  return filesRes.changes;
}

export interface RenameAccountOptions {
  newEmail?: string;
}

export function renameAccountInDb(
  oldId: string,
  newId: string,
  options?: RenameAccountOptions
): void {
  if (!oldId || !newId || !oldId.trim() || !newId.trim() || oldId === newId) {
    return;
  }

  const stmts = getRenameStatements();
  let filesChanged = 0;

  sqlite.transaction(() => {
    sqlite.pragma('defer_foreign_keys = ON');

    const existingWithOld = stmts.getAccountById.get(oldId) as { id: string; email: string } | undefined;
    const existingWithNewId = stmts.getAccountById.get(newId) as { id: string; email: string } | undefined;

    const explicitEmail = options?.newEmail?.trim();
    const nextEmail =
      explicitEmail && explicitEmail.length > 0
        ? explicitEmail
        : existingWithOld
          ? newId.includes('@')
            ? newId
            : existingWithOld.email
          : newId;

    const existingWithNewEmail = stmts.getAccountByEmailExcludingId.get(nextEmail, oldId) as
      | { id: string; email: string }
      | undefined;

    if (existingWithOld) {
      if (existingWithNewId || existingWithNewEmail) {
        const targetId = existingWithNewId?.id ?? existingWithNewEmail!.id;
        filesChanged = reassignAccountRows(stmts, oldId, targetId);
        stmts.deleteAccountById.run(oldId);
      } else {
        stmts.updateAccountIdAndEmail.run(newId, nextEmail, oldId);
        filesChanged = reassignAccountRows(stmts, oldId, newId);
      }
    } else {
      const targetAccount = existingWithNewId ?? existingWithNewEmail;
      if (targetAccount) {
        filesChanged = reassignAccountRows(stmts, oldId, targetAccount.id);
      } else {
        const hasChildRows = stmts.hasAnyChildRowsForAccount.get(
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId,
          oldId
        );
        if (hasChildRows) {
          throw new Error(
            `Cannot reassign account rows from "${oldId}" to missing target account "${newId}"`
          );
        }
      }
    }
  }).immediate();

  if (filesChanged > 0) {
    bumpPoolRevision();
  }
}

