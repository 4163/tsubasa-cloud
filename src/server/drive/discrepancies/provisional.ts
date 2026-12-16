import { sqlite } from '../../db/index.js';
import { executeOutboxItem } from '../outbox/executors.js';
import {
  claimInlineOutboxEntries,
  releaseInlineOutboxEntries,
  insertOutboxEntries,
  getStmts,
  type FileRenameOutboxPayload,
  type OutboxRow,
} from '../outbox/queue.js';

interface RawFileRow {
  id: string;
  pool_id: number;
  virtual_path: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  hash: string | null;
  account_id: string;
  drive_file_id: string;
  folder_id: string | null;
  is_trashed: number;
  trashed_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface CommitRollbackSnapshot {
  committedFileId: string;
  committedRow: string;
  displacedPath: string | null;
  outboxId: string;
  accountId: string;
  driveFileId: string;
  previousReplacedRow: RawFileRow | null;
  previousRemoteRow: RawFileRow | null;
  displacedTrashedRow: { id: string; poolId: number; originalVirtualPath: string } | null;
}

export function captureCommitSnapshot(
  poolId: number,
  accountId: string,
  driveFileId: string,
  virtualPath: string,
  replacedFileId: string | null
): CommitRollbackSnapshot {
  const previousReplacedRow = replacedFileId
    ? ((sqlite.prepare('SELECT * FROM files WHERE id = ? LIMIT 1').get(replacedFileId) as
        | RawFileRow
        | undefined) ?? null)
    : null;
  const previousRemoteRow =
    (sqlite
      .prepare('SELECT * FROM files WHERE drive_file_id = ? AND account_id = ? LIMIT 1')
      .get(driveFileId, accountId) as RawFileRow | undefined) ?? null;
  const trashedAtPath = sqlite
    .prepare('SELECT id, virtual_path FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 1 LIMIT 1')
    .get(poolId, virtualPath) as { id: string; virtual_path: string } | undefined;

  return {
    committedFileId: '',
    committedRow: '',
    displacedPath: null,
    outboxId: '',
    accountId,
    driveFileId,
    previousReplacedRow,
    previousRemoteRow,
    displacedTrashedRow: trashedAtPath
      ? { id: trashedAtPath.id, poolId, originalVirtualPath: trashedAtPath.virtual_path }
      : null,
  };
}

function restoreRawFileRow(row: RawFileRow): void {
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO files (
        id, pool_id, virtual_path, name, size_bytes, mime_type, hash,
        account_id, drive_file_id, folder_id, is_trashed, trashed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.id,
      row.pool_id,
      row.virtual_path,
      row.name,
      row.size_bytes,
      row.mime_type,
      row.hash,
      row.account_id,
      row.drive_file_id,
      row.folder_id,
      row.is_trashed,
      row.trashed_at,
      row.created_at,
      row.updated_at
    );
}

function readCommittedRow(snapshot: CommitRollbackSnapshot): string {
  return JSON.stringify(sqlite.prepare('SELECT * FROM files WHERE id = ?').get(snapshot.committedFileId));
}

function rollbackCommittedFile(snapshot: CommitRollbackSnapshot): void {
  if (!sqlite.open) return;
  sqlite.transaction(() => {
    const original = sqlite.prepare('SELECT rowid AS row_id FROM drive_outbox WHERE id = ?')
      .get(snapshot.outboxId) as { row_id: number } | undefined;
    if (!original) return;
    const hasLaterWrite = sqlite.prepare(`
      SELECT 1 FROM drive_outbox
      WHERE account_id = ? AND rowid > ? AND (
        drive_file_id = ? OR op_type = 'clear_share_account' OR (
          drive_file_id IS NULL AND json_extract(payload_json, '$.driveFileId') = ?
        ) OR (
          op_type IN ('folder_rename_account', 'folder_move_account', 'folder_merge_account', 'folder_trash_account')
          AND EXISTS (
            SELECT 1 FROM json_each(drive_outbox.payload_json, '$.files') AS member
            WHERE json_extract(member.value, '$.driveFileId') = ?
          )
        )
      ) LIMIT 1
    `).get(snapshot.accountId, original.row_id, snapshot.driveFileId, snapshot.driveFileId, snapshot.driveFileId);
    if (hasLaterWrite || readCommittedRow(snapshot) !== snapshot.committedRow) {
      sqlite.prepare("UPDATE drive_outbox SET status = 'pending' WHERE id = ?").run(snapshot.outboxId);
      return;
    }
    sqlite.prepare('DELETE FROM drive_outbox WHERE id = ?').run(snapshot.outboxId);
    sqlite.prepare('DELETE FROM files WHERE id = ?').run(snapshot.committedFileId);
    if (snapshot.displacedTrashedRow) {
      const displaced = snapshot.displacedTrashedRow;
      const occupied = sqlite.prepare('SELECT 1 FROM files WHERE pool_id = ? AND virtual_path = ? LIMIT 1')
        .get(displaced.poolId, displaced.originalVirtualPath);
      if (!occupied) {
        sqlite.prepare('UPDATE files SET virtual_path = ? WHERE id = ? AND virtual_path = ?')
          .run(displaced.originalVirtualPath, displaced.id, snapshot.displacedPath);
      }
    }
    if (snapshot.previousReplacedRow) restoreRawFileRow(snapshot.previousReplacedRow);
    if (snapshot.previousRemoteRow && snapshot.previousRemoteRow.id !== snapshot.previousReplacedRow?.id) {
      restoreRawFileRow(snapshot.previousRemoteRow);
    }
  }).immediate();
}

export function persistCommittedPatch(
  snapshot: CommitRollbackSnapshot,
  poolId: number,
  payload: FileRenameOutboxPayload
): void {
  snapshot.committedFileId = payload.fileId;
  snapshot.committedRow = readCommittedRow(snapshot);
  if (snapshot.displacedTrashedRow) {
    const displaced = sqlite.prepare('SELECT virtual_path FROM files WHERE id = ?')
      .get(snapshot.displacedTrashedRow.id) as { virtual_path: string } | undefined;
    snapshot.displacedPath = displaced?.virtual_path ?? null;
  }
  const [id] = insertOutboxEntries([{
    accountId: snapshot.accountId,
    poolId,
    opType: 'file_rename',
    driveFileId: snapshot.driveFileId,
    payload: { ...payload, strict: true },
  }]);
  snapshot.outboxId = id;
  getStmts().markProcessing.run(id);
}

export async function applyCommittedPatch(snapshot: CommitRollbackSnapshot): Promise<void> {
  claimInlineOutboxEntries([snapshot.outboxId]);
  try {
    const row = sqlite.prepare('SELECT * FROM drive_outbox WHERE id = ?')
      .get(snapshot.outboxId) as OutboxRow;
    await executeOutboxItem(row);
    if (sqlite.open) {
      sqlite.prepare('DELETE FROM drive_outbox WHERE id = ?').run(snapshot.outboxId);
    }
  } catch (err) {
    rollbackCommittedFile(snapshot);
    throw err;
  } finally {
    releaseInlineOutboxEntries([snapshot.outboxId]);
  }
}
