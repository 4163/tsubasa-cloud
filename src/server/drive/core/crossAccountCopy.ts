import fs from 'node:fs';
import path from 'node:path';
import { sqlite } from '../../db/index.js';
import { resolveDataDir } from '../../paths.js';
import { getDriveClient } from './client.js';
import { isDriveNotFoundError, withDriveRetry } from './errors.js';

export interface CopyCrossAccountOptions {
  sourceAccountId: string;
  sourceDriveFileId: string;
  targetAccountId: string;
  targetAccountEmail?: string;
  targetRemoteFolderId: string;
  destFileName: string;
  appProperties: Record<string, string>;
  fields?: string;
  jobId?: string;
  signal?: AbortSignal;
}

export interface CopyCrossAccountResult {
  id: string;
  size: number | null;
  md5Checksum: string | null;
}

interface PendingTempPermissionRecord {
  sourceAccountId: string;
  fileId: string;
  targetAccountId: string;
  permissionId: string;
  createdAtMs: number;
}

const TEMP_PERMISSIONS_FILENAME = 'pending-temp-permissions.json';

function getTempPermissionsLedgerPath(): string {
  return path.join(resolveDataDir(), TEMP_PERMISSIONS_FILENAME);
}

function readPendingTempPermissionsLedger(): PendingTempPermissionRecord[] {
  const ledgerPath = getTempPermissionsLedgerPath();
  if (!fs.existsSync(ledgerPath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is PendingTempPermissionRecord =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as PendingTempPermissionRecord).sourceAccountId === 'string' &&
        typeof (item as PendingTempPermissionRecord).fileId === 'string' &&
        typeof (item as PendingTempPermissionRecord).targetAccountId === 'string' &&
        typeof (item as PendingTempPermissionRecord).permissionId === 'string'
    );
  } catch {
    return [];
  }
}

function writePendingTempPermissionsLedger(records: PendingTempPermissionRecord[]): void {
  const ledgerPath = getTempPermissionsLedgerPath();
  if (records.length === 0) {
    try {
      fs.unlinkSync(ledgerPath);
    } catch {
      // Ignore already-removed ledger file.
    }
    return;
  }

  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, ledgerPath);
}

function recordTempPermission(params: {
  jobId?: string;
  sourceAccountId: string;
  fileId: string;
  targetAccountId: string;
  permissionId: string;
}): void {
  if (params.jobId) {
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO transfer_job_shares (
          job_id, source_folder_id, target_account_id, permission_id, source_account_id, created_at
        ) VALUES (?, ?, ?, ?, ?, unixepoch())`
      )
      .run(
        params.jobId,
        params.fileId,
        params.targetAccountId,
        params.permissionId,
        params.sourceAccountId
      );
    return;
  }

  const records = readPendingTempPermissionsLedger();
  const exists = records.some(
    (r) =>
      r.sourceAccountId === params.sourceAccountId &&
      r.fileId === params.fileId &&
      r.permissionId === params.permissionId
  );
  if (!exists) {
    records.push({
      sourceAccountId: params.sourceAccountId,
      fileId: params.fileId,
      targetAccountId: params.targetAccountId,
      permissionId: params.permissionId,
      createdAtMs: Date.now(),
    });
    writePendingTempPermissionsLedger(records);
  }
}

function markTempPermissionRevoked(params: {
  jobId?: string;
  sourceAccountId: string;
  fileId: string;
  targetAccountId: string;
  permissionId: string;
}): void {
  if (params.jobId) {
    sqlite
      .prepare(
        `UPDATE transfer_job_shares
         SET revoked_at = unixepoch()
         WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND permission_id = ?`
      )
      .run(params.jobId, params.fileId, params.targetAccountId, params.permissionId);
    return;
  }

  const records = readPendingTempPermissionsLedger();
  const filtered = records.filter(
    (r) =>
      !(
        r.sourceAccountId === params.sourceAccountId &&
        r.fileId === params.fileId &&
        r.permissionId === params.permissionId
      )
  );
  if (filtered.length !== records.length) {
    writePendingTempPermissionsLedger(filtered);
  }
}

export function listPendingTempPermissions(): PendingTempPermissionRecord[] {
  return readPendingTempPermissionsLedger();
}

export async function revokeOrphanedTempPermissions(): Promise<{
  revokedCount: number;
  failedCount: number;
}> {
  const records = readPendingTempPermissionsLedger();
  if (records.length === 0) {
    return { revokedCount: 0, failedCount: 0 };
  }

  const remaining: PendingTempPermissionRecord[] = [];
  let revokedCount = 0;
  let failedCount = 0;

  for (const record of records) {
    try {
      const driveSource = getDriveClient(record.sourceAccountId);
      await withDriveRetry(() =>
        driveSource.permissions.delete({
          fileId: record.fileId,
          permissionId: record.permissionId,
          supportsAllDrives: false,
        })
      );
      revokedCount += 1;
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        revokedCount += 1;
      } else {
        failedCount += 1;
        remaining.push(record);
        console.warn(
          `Failed to revoke orphaned temp permission ${record.permissionId} on ${record.fileId}:`,
          err
        );
      }
    }
  }

  writePendingTempPermissionsLedger(remaining);
  return { revokedCount, failedCount };
}

function parseCopyResult(data: { id?: string | null; size?: string | null; md5Checksum?: string | null }): CopyCrossAccountResult {
  const id = data.id;
  if (!id) {
    throw new Error('Google Drive copy returned empty file ID');
  }
  const parsedSize = data.size !== undefined && data.size !== null ? Number(data.size) : null;
  return {
    id,
    size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
    md5Checksum: data.md5Checksum ? data.md5Checksum.toLowerCase() : null,
  };
}

export async function copyDriveFileCrossAccountWithMeta(
  options: CopyCrossAccountOptions
): Promise<CopyCrossAccountResult> {
  const {
    sourceAccountId,
    sourceDriveFileId,
    targetAccountId,
    targetAccountEmail,
    targetRemoteFolderId,
    destFileName,
    appProperties,
    fields = 'id, name, size, md5Checksum',
    jobId,
    signal,
  } = options;

  const driveTarget = getDriveClient(targetAccountId);

  if (sourceAccountId === targetAccountId) {
    const copyRes = await withDriveRetry(
      () =>
        driveTarget.files.copy({
          fileId: sourceDriveFileId,
          requestBody: {
            name: destFileName,
            parents: [targetRemoteFolderId],
            appProperties,
          },
          fields,
          supportsAllDrives: false,
        }),
      { signal }
    );

    return parseCopyResult(copyRes.data);
  }

  if (!targetAccountEmail) {
    throw new Error('targetAccountEmail is required for cross-account Drive copy');
  }

  const driveSource = getDriveClient(sourceAccountId);

  const shareRes = await withDriveRetry(
    () =>
      driveSource.permissions.create({
        fileId: sourceDriveFileId,
        sendNotificationEmail: false,
        requestBody: {
          role: 'reader',
          type: 'user',
          emailAddress: targetAccountEmail,
        },
        supportsAllDrives: false,
      }),
    { signal }
  );

  const permissionId = shareRes.data.id;
  if (permissionId) {
    recordTempPermission({
      jobId,
      sourceAccountId,
      fileId: sourceDriveFileId,
      targetAccountId,
      permissionId,
    });
  }

  try {
    const copyRes = await withDriveRetry(
      () =>
        driveTarget.files.copy({
          fileId: sourceDriveFileId,
          requestBody: {
            name: destFileName,
            parents: [targetRemoteFolderId],
            appProperties,
          },
          fields,
          supportsAllDrives: false,
        }),
      { signal }
    );

    return parseCopyResult(copyRes.data);
  } finally {
    if (permissionId) {
      try {
        await withDriveRetry(() =>
          driveSource.permissions.delete({
            fileId: sourceDriveFileId,
            permissionId,
            supportsAllDrives: false,
          })
        );
        markTempPermissionRevoked({
          jobId,
          sourceAccountId,
          fileId: sourceDriveFileId,
          targetAccountId,
          permissionId,
        });
      } catch (cleanupErr) {
        if (isDriveNotFoundError(cleanupErr)) {
          markTempPermissionRevoked({
            jobId,
            sourceAccountId,
            fileId: sourceDriveFileId,
            targetAccountId,
            permissionId,
          });
        } else {
          console.warn(`Failed to cleanup temp reader permission on ${sourceDriveFileId}:`, cleanupErr);
        }
      }
    }
  }
}

export async function copyDriveFileCrossAccount(
  options: CopyCrossAccountOptions
): Promise<string> {
  const result = await copyDriveFileCrossAccountWithMeta(options);
  return result.id;
}
