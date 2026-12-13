import { sqlite } from '../db/index.js';
import { calculateUsableLimit, isOverCeiling } from './quota.js';

export interface OrphanFolderFileRow {
  id: string;
  poolId: number;
  virtualPath: string;
  folderId: string;
}

export interface OrphanAccountFileRow {
  id: string;
  poolId: number;
  virtualPath: string;
  accountId: string;
}

export interface AccountQuotaAuditCheck {
  accountId: string;
  email: string;
  poolId: number;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  indexedBytes: number;
  driftBytes: number;
  overCeilingBytes: number;
  isOverCeiling: boolean;
}

export interface LocalStorageAuditReport {
  integrity: {
    ok: boolean;
    messages: string[];
  };
  orphanFolderFiles: OrphanFolderFileRow[];
  orphanAccountFiles: OrphanAccountFileRow[];
  accountQuotaChecks: AccountQuotaAuditCheck[];
  overCeilingAccounts: AccountQuotaAuditCheck[];
}

export function runLocalStorageAudit(scopedPoolId?: number): LocalStorageAuditReport {
  const integrityRows = sqlite.pragma('integrity_check') as Array<{ integrity_check: string }>;
  const integrityMessages = integrityRows.map((row) => String(row.integrity_check));
  const integrityOk = integrityMessages.length === 1 && integrityMessages[0] === 'ok';

  const orphanFolderFiles = (
    scopedPoolId !== undefined
      ? sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, folder_id as folderId
             FROM files
             WHERE pool_id = ?
               AND folder_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = files.folder_id)`
          )
          .all(scopedPoolId)
      : sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, folder_id as folderId
             FROM files
             WHERE folder_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.id = files.folder_id)`
          )
          .all()
  ) as OrphanFolderFileRow[];

  const orphanAccountFiles = (
    scopedPoolId !== undefined
      ? sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, account_id as accountId
             FROM files
             WHERE pool_id = ?
               AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = files.account_id)`
          )
          .all(scopedPoolId)
      : sqlite
          .prepare(
            `SELECT id, pool_id as poolId, virtual_path as virtualPath, account_id as accountId
             FROM files
             WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = files.account_id)`
          )
          .all()
  ) as OrphanAccountFileRow[];

  const accountRows = (
    scopedPoolId !== undefined
      ? sqlite
          .prepare(
            `SELECT
               a.id as accountId,
               a.email,
               a.pool_id as poolId,
               a.quota_limit_bytes as quotaLimitBytes,
               a.quota_used_bytes as quotaUsedBytes,
               COALESCE(f.total_bytes, 0) as indexedBytes
             FROM accounts a
             LEFT JOIN (
               SELECT account_id, SUM(size_bytes) as total_bytes
               FROM files
               GROUP BY account_id
             ) f ON f.account_id = a.id
             WHERE a.pool_id = ?
             ORDER BY a.pool_id ASC, a.email ASC`
          )
          .all(scopedPoolId)
      : sqlite
          .prepare(
            `SELECT
               a.id as accountId,
               a.email,
               a.pool_id as poolId,
               a.quota_limit_bytes as quotaLimitBytes,
               a.quota_used_bytes as quotaUsedBytes,
               COALESCE(f.total_bytes, 0) as indexedBytes
             FROM accounts a
             LEFT JOIN (
               SELECT account_id, SUM(size_bytes) as total_bytes
               FROM files
               GROUP BY account_id
             ) f ON f.account_id = a.id
             ORDER BY a.pool_id ASC, a.email ASC`
          )
          .all()
  ) as Array<{
    accountId: string;
    email: string;
    poolId: number;
    quotaLimitBytes: number;
    quotaUsedBytes: number;
    indexedBytes: number;
  }>;

  const accountQuotaChecks: AccountQuotaAuditCheck[] = accountRows.map((row) => {
    const usableLimitBytes = calculateUsableLimit(row.quotaLimitBytes);
    const overCeilingBytes = Math.max(0, row.quotaUsedBytes - usableLimitBytes);
    return {
      accountId: row.accountId,
      email: row.email,
      poolId: row.poolId,
      quotaLimitBytes: row.quotaLimitBytes,
      quotaUsedBytes: row.quotaUsedBytes,
      usableLimitBytes,
      indexedBytes: Number(row.indexedBytes),
      driftBytes: row.quotaUsedBytes - Number(row.indexedBytes),
      overCeilingBytes,
      isOverCeiling: isOverCeiling(row.quotaLimitBytes, row.quotaUsedBytes),
    };
  });

  const overCeilingAccounts = accountQuotaChecks.filter((acc) => acc.isOverCeiling);

  return {
    integrity: {
      ok: integrityOk,
      messages: integrityMessages,
    },
    orphanFolderFiles,
    orphanAccountFiles,
    accountQuotaChecks,
    overCeilingAccounts,
  };
}
