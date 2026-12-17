import { sqlite } from '../../db/index.js';
import { authPool } from '../core/auth.js';
import { revokeOrphanedTempPermissions } from '../core/crossAccountCopy.js';
import {
  tryLoadCachedSourceDriveNonInteractive,
  type SourceAuthScopeMode,
} from '../core/sourceAuth.js';
import {
  appendJobWarning,
  reconcileTransferJobCounters,
  revokeExternalImportJobShares,
  revokeJobShares,
} from './helpers.js';

export interface OrphanedJobRecoveryResult {
  recoveredJobs: number;
  revokedShares: number;
  failedShareRevocations: number;
}

interface RecoveryImportMetadata {
  sourceAuthPath?: string;
  sourceScopeMode?: SourceAuthScopeMode;
  homeDir?: string;
}

export async function recoverOrphanedTransferJobsOnStartup(): Promise<OrphanedJobRecoveryResult> {
  authPool.ensureScanned();

  const orphanedJobs = sqlite
    .prepare(
      `SELECT id, kind
       FROM transfer_jobs
       WHERE status = 'running'
         AND kind IN ('upload', 'account_evacuate', 'cross_pool_move', 'import_drive')`
    )
    .all() as Array<{ id: string; kind: string }>;

  sqlite.transaction(() => {
    const pauseJob = sqlite.prepare(
      `UPDATE transfer_jobs
       SET status = 'paused', pause_reason = 'SERVER_RESTART_RECOVERY', last_error = ?, updated_at = unixepoch()
       WHERE id = ? AND status = 'running'`
    );
    const resetItems = sqlite.prepare(
      `UPDATE transfer_job_items SET status = ?, updated_at = unixepoch()
       WHERE job_id = ? AND status = 'running'`
    );
    for (const job of orphanedJobs) {
      const upload = job.kind === 'upload';
      pauseJob.run(
        upload
          ? 'Paused after server restart recovery. Probe or resume the upload, or cancel it.'
          : "Paused after server restart recovery. Resume with 'tsubasa job resume'.",
        job.id
      );
      resetItems.run(upload ? 'paused' : 'pending', job.id);
      if (!upload) reconcileTransferJobCounters(job.id);
    }
  }).immediate();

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
      let meta: RecoveryImportMetadata = {};
      if (row.metadataJson) {
        try {
          meta = JSON.parse(row.metadataJson) as RecoveryImportMetadata;
        } catch {
          meta = {};
        }
      }
      const cached = tryLoadCachedSourceDriveNonInteractive(
        meta.sourceAuthPath,
        meta.sourceScopeMode ?? 'drive',
        meta.homeDir
      );
      const extRes = await revokeExternalImportJobShares(row.jobId, cached.drive);
      revokedShares += extRes.revokedCount;
      failedShareRevocations += extRes.failedCount;
      if (extRes.failedCount > 0) {
        const reasonSuffix = cached.reason ? ` (${cached.reason})` : '';
        warningParts.push(
          `${extRes.failedCount} external temporary Drive share(s) could not be revoked${reasonSuffix}`
        );
      }
    }

    if (warningParts.length > 0 && row.status) {
      appendJobWarning(row.jobId, row.status, `Startup recovery warning: ${warningParts.join('; ')}.`);
    }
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
