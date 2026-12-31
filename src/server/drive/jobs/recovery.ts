import { sqlite } from '../../db/index.js';
import { redactLocalPathsInError } from '../../storage/transferJobs.js';
import { authPool } from '../core/auth.js';
import { refreshAccountLiveQuota } from '../core/client.js';
import { revokeOrphanedTempPermissions } from '../core/crossAccountCopy.js';
import { runBoundedConcurrency } from '../core/errors.js';
import {
  tryLoadCachedSourceDriveNonInteractive,
  verifySourceDriveIdentity,
  type SourceAuthScopeMode,
} from '../core/sourceAuth.js';
import {
  appendJobWarning,
  countActiveJobShares,
  isShareWarningText,
  parseTransferJobMetadataJson,
  reconcileTransferJobCounters,
  revokeExternalImportJobShares,
  revokeJobShares,
} from './helpers.js';

const SHARE_TRACKED_JOB_KINDS = new Set([
  'import_drive',
  'cross_pool_move',
  'cross_pool_copy',
  'account_evacuate',
]);

const INTERNAL_SHARE_JOB_KINDS = new Set([
  'cross_pool_move',
  'cross_pool_copy',
  'account_evacuate',
]);

export interface OrphanedJobRecoveryResult {
  recoveredJobs: number;
  revokedShares: number;
  failedShareRevocations: number;
}

interface RecoveryImportMetadata {
  sourceAuthPath?: string;
  sourceScopeMode?: SourceAuthScopeMode;
  sourcePermissionId?: string | null;
  sourceEmail?: string | null;
  homeDir?: string;
  phase?: string;
  scanCompleted?: boolean;
  errorCode?: string | null;
  warnings?: string[];
  [key: string]: unknown;
}

function parseRecoveryMetadata(raw: string | null): RecoveryImportMetadata {
  return parseTransferJobMetadataJson(raw) as RecoveryImportMetadata;
}

export async function recoverOrphanedTransferJobsOnStartup(): Promise<OrphanedJobRecoveryResult> {
  authPool.ensureScanned();

  const orphanedJobs = sqlite
    .prepare(
      `SELECT id, kind, account_id as accountId, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE status = 'running'
         AND kind IN ('upload', 'account_evacuate', 'cross_pool_move', 'cross_pool_copy', 'import_drive')`
    )
    .all() as Array<{ id: string; kind: string; accountId: string | null; metadataJson: string | null }>;

  const touchedAccountIds = new Set<string>();
  const itemAccountStmt = sqlite.prepare(
    `SELECT DISTINCT target_account_id as targetAccountId
     FROM transfer_job_items
     WHERE job_id = ? AND target_account_id IS NOT NULL`
  );

  for (const job of orphanedJobs) {
    if (job.accountId) {
      touchedAccountIds.add(job.accountId);
    }
    const itemAccs = itemAccountStmt.all(job.id) as Array<{ targetAccountId: string }>;
    for (const row of itemAccs) {
      touchedAccountIds.add(row.targetAccountId);
    }
  }

  sqlite.transaction(() => {
    const pauseJob = sqlite.prepare(
      `UPDATE transfer_jobs
       SET status = 'paused', pause_reason = 'SERVER_RESTART_RECOVERY', last_error = ?, updated_at = unixepoch()
       WHERE id = ? AND status = 'running'`
    );
    const pauseImportJobWithMeta = sqlite.prepare(
      `UPDATE transfer_jobs
       SET status = 'paused', pause_reason = 'SERVER_RESTART_RECOVERY', last_error = ?, metadata_json = ?, updated_at = unixepoch()
       WHERE id = ? AND status = 'running'`
    );
    const resetItems = sqlite.prepare(
      `UPDATE transfer_job_items SET status = ?, updated_at = unixepoch()
       WHERE job_id = ? AND status = 'running'`
    );
    for (const job of orphanedJobs) {
      const upload = job.kind === 'upload';
      const message = upload
        ? 'Paused after server restart recovery. Probe or resume the upload, or cancel it.'
        : "Paused after server restart recovery. Resume with 'tsubasa job resume'.";

      if (job.kind === 'import_drive') {
        const meta = parseRecoveryMetadata(job.metadataJson);
        const wasScanning = meta.phase === 'scanning' || meta.scanCompleted === false;
        const nextMeta: RecoveryImportMetadata = {
          ...meta,
          phase: 'paused',
          ...(wasScanning ? { scanCompleted: false } : {}),
        };
        pauseImportJobWithMeta.run(message, JSON.stringify(nextMeta), job.id);
      } else if (INTERNAL_SHARE_JOB_KINDS.has(job.kind)) {
        const meta = parseRecoveryMetadata(job.metadataJson);
        const nextMeta: Record<string, unknown> = {
          ...meta,
          phase: null,
        };
        pauseImportJobWithMeta.run(message, JSON.stringify(nextMeta), job.id);
      } else {
        pauseJob.run(message, job.id);
      }

      resetItems.run(upload ? 'paused' : 'pending', job.id);
      if (!upload) reconcileTransferJobCounters(job.id);
    }
  }).immediate();

  if (touchedAccountIds.size > 0) {
    const accountQuotaStmt = sqlite.prepare(
      'SELECT quota_used_bytes as quotaUsedBytes FROM accounts WHERE id = ? LIMIT 1'
    );
    const committedFilesBytesStmt = sqlite.prepare(
      'SELECT COALESCE(SUM(size_bytes), 0) as totalBytes FROM files WHERE account_id = ?'
    );
    await runBoundedConcurrency(
      Array.from(touchedAccountIds),
      4,
      async (accountId) => {
        const accRow = accountQuotaStmt.get(accountId) as { quotaUsedBytes: number } | undefined;
        if (!accRow) return;
        const committedRow = committedFilesBytesStmt.get(accountId) as { totalBytes: number } | undefined;
        const minimumUsageBytes = Math.max(
          Number(accRow.quotaUsedBytes ?? 0),
          Number(committedRow?.totalBytes ?? 0)
        );
        try {
          await refreshAccountLiveQuota(accountId, { minimumUsageBytes });
        } catch (err) {
          console.warn(`Could not reconcile live quota for ${accountId} during startup recovery:`, err);
        }
      },
      { continueOnError: true }
    );
  }

  const unrevokedShareJobRows = sqlite
    .prepare(
      `SELECT DISTINCT s.job_id as jobId, j.kind as kind, j.status as status, j.metadata_json as metadataJson
       FROM transfer_job_shares s
       LEFT JOIN transfer_jobs j ON j.id = s.job_id
       WHERE s.revoked_at IS NULL`
    )
    .all() as Array<{
    jobId: string;
    kind: string | null;
    status: string | null;
    metadataJson: string | null;
  }>;

  let revokedShares = 0;
  let failedShareRevocations = 0;

  for (const row of unrevokedShareJobRows) {
    const internalRes = await revokeJobShares(row.jobId);
    revokedShares += internalRes.revokedCount;
    failedShareRevocations += internalRes.failedCount;

    const warningParts: string[] = [];
    if (internalRes.failedCount > 0) {
      warningParts.push(`${internalRes.failedCount} internal temporary share(s) could not be revoked`);
    }

    const remainingExternal = sqlite
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM transfer_job_shares
         WHERE job_id = ? AND revoked_at IS NULL AND source_account_id IS NULL`
      )
      .get(row.jobId) as { cnt: number } | undefined;

    if (Number(remainingExternal?.cnt ?? 0) > 0) {
      const meta = parseRecoveryMetadata(row.metadataJson);
      const cached = tryLoadCachedSourceDriveNonInteractive(
        meta.sourceAuthPath,
        meta.sourceScopeMode ?? 'drive',
        meta.homeDir
      );
      let verifiedDrive = cached.drive;
      let reason = cached.reason;

      if (verifiedDrive && (meta.sourcePermissionId || meta.sourceEmail)) {
        try {
          await verifySourceDriveIdentity(verifiedDrive, meta.sourcePermissionId, meta.sourceEmail);
        } catch (identityErr) {
          verifiedDrive = null;
          reason = identityErr instanceof Error ? identityErr.message : String(identityErr);
        }
      }

      const extRes = await revokeExternalImportJobShares(row.jobId, verifiedDrive);
      revokedShares += extRes.revokedCount;
      failedShareRevocations += extRes.failedCount;
      if (extRes.failedCount > 0) {
        const sanitizedReason = reason ? redactLocalPathsInError(reason) : null;
        const reasonSuffix = sanitizedReason ? ` (${sanitizedReason})` : '';
        warningParts.push(
          `${extRes.failedCount} external temporary Drive share(s) could not be revoked${reasonSuffix}`
        );
      }
    }

    if (warningParts.length > 0 && row.status) {
      appendJobWarning(row.jobId, row.status, `Startup recovery warning: ${warningParts.join('; ')}.`);
    } else if (row.kind && SHARE_TRACKED_JOB_KINDS.has(row.kind) && countActiveJobShares(row.jobId) === 0) {
      const meta = parseRecoveryMetadata(row.metadataJson);
      const filteredWarnings = Array.isArray(meta.warnings)
        ? meta.warnings.filter((w): w is string => typeof w === 'string' && !isShareWarningText(w))
        : [];
      const shouldClearErrorCode = meta.errorCode === 'SHARES_NOT_REVOKED';
      const nextMeta: Record<string, unknown> = {
        ...meta,
        ...(shouldClearErrorCode ? { errorCode: null } : {}),
        ...(Array.isArray(meta.warnings) ? { warnings: filteredWarnings } : {}),
        ...(INTERNAL_SHARE_JOB_KINDS.has(row.kind) ? { phase: null } : {}),
      };
      const currentLastErr = (
        sqlite.prepare('SELECT last_error as lastError FROM transfer_jobs WHERE id = ? LIMIT 1').get(row.jobId) as
          | { lastError: string | null }
          | undefined
      )?.lastError;
      const clearLastError = isShareWarningText(currentLastErr);
      sqlite
        .prepare(
          `UPDATE transfer_jobs
           SET metadata_json = ?, last_error = ?, updated_at = unixepoch()
           WHERE id = ?`
        )
        .run(JSON.stringify(nextMeta), clearLastError ? null : (currentLastErr ?? null), row.jobId);
    }
  }

  const staleShareErrorJobs = sqlite
    .prepare(
      `SELECT id, kind, last_error as lastError, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE kind IN ('import_drive', 'cross_pool_move', 'cross_pool_copy', 'account_evacuate')
         AND json_extract(metadata_json, '$.errorCode') = 'SHARES_NOT_REVOKED'`
    )
    .all() as Array<{ id: string; kind: string; lastError: string | null; metadataJson: string | null }>;

  for (const stale of staleShareErrorJobs) {
    if (countActiveJobShares(stale.id) !== 0) {
      continue;
    }
    const meta = parseRecoveryMetadata(stale.metadataJson);
    const filteredWarnings = Array.isArray(meta.warnings)
      ? meta.warnings.filter((w): w is string => typeof w === 'string' && !isShareWarningText(w))
      : [];
    const clearLastError = isShareWarningText(stale.lastError);
    const nextMeta: Record<string, unknown> = {
      ...meta,
      errorCode: null,
      ...(Array.isArray(meta.warnings) ? { warnings: filteredWarnings } : {}),
      ...(INTERNAL_SHARE_JOB_KINDS.has(stale.kind) ? { phase: null } : {}),
    };
    sqlite
      .prepare(
        `UPDATE transfer_jobs
         SET metadata_json = ?, last_error = ?, updated_at = unixepoch()
         WHERE id = ?`
      )
      .run(JSON.stringify(nextMeta), clearLastError ? null : stale.lastError, stale.id);
  }

  const stalePhaseJobs = sqlite
    .prepare(
      `SELECT id, kind, status, metadata_json as metadataJson
       FROM transfer_jobs
       WHERE (
         kind IN ('cross_pool_move', 'cross_pool_copy', 'account_evacuate')
         AND status != 'running'
         AND json_extract(metadata_json, '$.phase') IS NOT NULL
       ) OR (
         kind = 'import_drive'
         AND status IN ('paused', 'completed', 'failed', 'cancelled')
         AND json_extract(metadata_json, '$.phase') IN ('scanning', 'planning', 'transferring', 'revoking_shares')
       )`
    )
    .all() as Array<{ id: string; kind: string; status: string; metadataJson: string | null }>;

  for (const stale of stalePhaseJobs) {
    const meta = parseRecoveryMetadata(stale.metadataJson);
    const nextPhase = stale.kind === 'import_drive' ? stale.status : null;
    sqlite
      .prepare('UPDATE transfer_jobs SET metadata_json = ?, updated_at = unixepoch() WHERE id = ?')
      .run(JSON.stringify({ ...meta, phase: nextPhase }), stale.id);
  }

  const orphanedTempPermRes = await revokeOrphanedTempPermissions();
  revokedShares += orphanedTempPermRes.revokedCount;
  failedShareRevocations += orphanedTempPermRes.failedCount;

  return {
    recoveredJobs: orphanedJobs.length,
    revokedShares,
    failedShareRevocations,
  };
}
