import type { drive_v3 } from 'googleapis';
import { sqlite } from '../../db/index.js';
import type { VerifiedHashSource } from '../../db/schema.js';
import { type CapacityRelease, recordTransferSync, reserveAccountCapacity } from '../../storage/index.js';
import { extractJobKnownLocalPaths, redactLocalPathsInError } from '../../storage/transferJobs.js';
import { getDriveClient, refreshAccountLiveQuota } from '../core/client.js';
import { copyDriveFileCrossAccountWithMeta, type CopyCrossAccountResult } from '../core/crossAccountCopy.js';
import { scaleDriveDelayMs } from '../core/endpoint.js';
import {
  getDriveErrorStatus,
  isCopiedFileIntegrityValid,
  isDriveNotFoundError,
  isRetryableDriveError,
  ItemConflictError,
  runBoundedConcurrency,
  normalizeMd5,
  withDriveRetry,
} from '../core/errors.js';
import { ensureRemoteFolderHierarchy } from '../core/mirror.js';
import { getAccountRootFolderId } from '../core/remoteTree.js';
import { deleteRemoteFileIgnoreNotFound } from '../outbox/executors.js';
import { getPendingOutboxDeleteDriveIds, hasPendingOutboxDelete, notifyAccountDrainWaitersIfIdle } from '../outbox/queue.js';
import { deleteDriveFileWithOutboxFallback, enqueueDriveOutbox, scheduleOutboxDrain } from '../outbox/worker.js';

export const INTERNAL_ACL_PROPAGATION_BACKOFF_MS = [300, 800, 1_500, 2_500] as const;
export const EXTERNAL_ACL_PROPAGATION_BACKOFF_MS = [300, 800, 1_500, 2_500, 4_000] as const;

export const INTERNAL_SHARE_WARNING_FRAGMENT = 'temporary Drive share(s) are still open';
export const EXTERNAL_SHARE_WARNING_FRAGMENT = 'temporary Drive share(s) could not be revoked';

export type InternalTransferJobPhase = 'preparing_shares' | 'transferring' | 'revoking_shares';

export function parseInternalTransferJobPhase(value: unknown): InternalTransferJobPhase | null {
  if (value === 'preparing_shares' || value === 'transferring' || value === 'revoking_shares') {
    return value;
  }
  return null;
}

export function isShareWarningText(text: string | null | undefined): boolean {
  return (
    typeof text === 'string' &&
    (text.includes(INTERNAL_SHARE_WARNING_FRAGMENT) || text.includes(EXTERNAL_SHARE_WARNING_FRAGMENT))
  );
}

export function resolveObservedVerifiedHash(
  driveMd5Checksum: string | null | undefined
): { verifiedHash: string | null; verifiedHashSource: VerifiedHashSource } {
  const driveMd5 = normalizeMd5(driveMd5Checksum);
  return {
    verifiedHash: driveMd5,
    verifiedHashSource: driveMd5 ? 'drive_md5' : 'not_observed',
  };
}

export function parseTransferJobMetadataJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
  }
  return {};
}

export function updateTransferJobMetadata(
  jobId: string,
  updater: (meta: Record<string, unknown>) => Record<string, unknown>
): void {
  const row = sqlite
    .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
    .get(jobId) as { metadataJson: string | null } | undefined;
  if (!row) {
    return;
  }
  const current = parseTransferJobMetadataJson(row.metadataJson);
  const next = updater({ ...current });
  sqlite
    .prepare('UPDATE transfer_jobs SET metadata_json = ?, updated_at = unixepoch() WHERE id = ?')
    .run(JSON.stringify(next), jobId);
}

const folderAclQueues = new Map<string, Promise<void>>();
const inFlightFolderShares = new Map<string, Promise<string>>();
const reusedPreExistingShares = new Map<string, Map<string, string>>();
const ownedAclMutationsByJob = new Map<string, Set<Promise<void>>>();

const PENDING_SHARE_PERMISSION_PREFIX = 'pending:';

const SUFFICIENT_READER_ROLES = new Set([
  'reader',
  'commenter',
  'writer',
  'fileOrganizer',
  'organizer',
  'owner',
]);

function formatPendingSharePermissionId(targetAccountEmail: string): string {
  return `${PENDING_SHARE_PERMISSION_PREFIX}${targetAccountEmail.toLowerCase().trim()}`;
}

function isPendingSharePermissionId(permissionId: string): boolean {
  return permissionId.startsWith(PENDING_SHARE_PERMISSION_PREFIX);
}

function extractPendingShareEmail(permissionId: string): string {
  return permissionId.slice(PENDING_SHARE_PERMISSION_PREFIX.length);
}

export function resetJobHelpersStateForTests(): void {
  folderAclQueues.clear();
  inFlightFolderShares.clear();
  reusedPreExistingShares.clear();
  ownedAclMutationsByJob.clear();
}

function trackOwnedAclMutation(jobId: string, task: Promise<unknown>): void {
  let set = ownedAclMutationsByJob.get(jobId);
  if (!set) {
    set = new Set();
    ownedAclMutationsByJob.set(jobId, set);
  }
  const settled = task.then(
    () => undefined,
    () => undefined
  );
  set.add(settled);
  void settled.finally(() => {
    const current = ownedAclMutationsByJob.get(jobId);
    if (!current) return;
    current.delete(settled);
    if (current.size === 0) {
      ownedAclMutationsByJob.delete(jobId);
    }
  });
}

function deletePendingShareRow(
  jobId: string,
  sourceFolderId: string,
  targetAccountId: string,
  permissionId: string
): void {
  sqlite
    .prepare(
      `DELETE FROM transfer_job_shares
       WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND permission_id = ?`
    )
    .run(jobId, sourceFolderId, targetAccountId, permissionId);
}

function replacePendingShareWithRealPermission(params: {
  jobId: string;
  sourceFolderId: string;
  targetAccountId: string;
  pendingPermissionId: string;
  realPermissionId: string;
  sourceAccountId: string | null;
}): void {
  sqlite.transaction(() => {
    deletePendingShareRow(
      params.jobId,
      params.sourceFolderId,
      params.targetAccountId,
      params.pendingPermissionId
    );
    recordTransferJobShare({
      jobId: params.jobId,
      sourceFolderId: params.sourceFolderId,
      targetAccountId: params.targetAccountId,
      permissionId: params.realPermissionId,
      sourceAccountId: params.sourceAccountId,
    });
  }).immediate();
}

async function findExistingDirectUserPermission(params: {
  sourceDrive: drive_v3.Drive;
  sourceFolderId: string;
  targetAccountEmail: string;
  supportsAllDrives: boolean;
  signal?: AbortSignal;
}): Promise<string | null> {
  const normalizedTarget = params.targetAccountEmail.toLowerCase().trim();
  let pageToken: string | undefined;

  do {
    params.signal?.throwIfAborted();
    const res = await withDriveRetry(
      () =>
        params.sourceDrive.permissions.list(
          {
            fileId: params.sourceFolderId,
            supportsAllDrives: params.supportsAllDrives,
            pageSize: 100,
            pageToken,
            fields: 'nextPageToken, permissions(id, emailAddress, type, role)',
          },
          { signal: params.signal }
        ),
      {
        signal: params.signal,
        label: 'jobs.listFolderPermissions',
      }
    );

    const permissions = res.data.permissions ?? [];
    for (const perm of permissions) {
      if (
        perm.id &&
        perm.type === 'user' &&
        typeof perm.emailAddress === 'string' &&
        perm.emailAddress.toLowerCase().trim() === normalizedTarget &&
        typeof perm.role === 'string' &&
        SUFFICIENT_READER_ROLES.has(perm.role)
      ) {
        return perm.id;
      }
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return null;
}

export async function awaitOwnedAclMutations(
  jobId: string,
  sourceDrive?: drive_v3.Drive | null,
  cleanupSignal?: AbortSignal
): Promise<void> {
  while (true) {
    const activeSet = ownedAclMutationsByJob.get(jobId);
    if (!activeSet || activeSet.size === 0) {
      break;
    }
    const batch = Array.from(activeSet);
    if (cleanupSignal) {
      try {
        await awaitWithOptionalSignal(Promise.allSettled(batch), cleanupSignal);
      } catch {
        break;
      }
    } else {
      await Promise.allSettled(batch);
    }
  }

  const pendingRows = sqlite
    .prepare(
      `SELECT source_folder_id as sourceFolderId,
              target_account_id as targetAccountId,
              permission_id as permissionId,
              source_account_id as sourceAccountId
       FROM transfer_job_shares
       WHERE job_id = ? AND revoked_at IS NULL AND permission_id LIKE 'pending:%'`
    )
    .all(jobId) as UnrevokedJobShareRow[];

  if (pendingRows.length > 0 && !cleanupSignal?.aborted) {
    for (const row of pendingRows) {
      if (cleanupSignal?.aborted) {
        break;
      }
      const targetEmail = extractPendingShareEmail(row.permissionId);
      if (!targetEmail) {
        continue;
      }
      try {
        const driveSource = row.sourceAccountId ? getDriveClient(row.sourceAccountId) : sourceDrive;
        if (!driveSource) {
          continue;
        }
        await serializeFolderAclMutation(row.sourceFolderId, async () => {
          if (cleanupSignal?.aborted) {
            return;
          }
          const resolvedPermissionId = await findExistingDirectUserPermission({
            sourceDrive: driveSource,
            sourceFolderId: row.sourceFolderId,
            targetAccountEmail: targetEmail,
            supportsAllDrives: row.sourceAccountId === null,
            signal: cleanupSignal,
          });
          if (resolvedPermissionId) {
            replacePendingShareWithRealPermission({
              jobId,
              sourceFolderId: row.sourceFolderId,
              targetAccountId: row.targetAccountId,
              pendingPermissionId: row.permissionId,
              realPermissionId: resolvedPermissionId,
              sourceAccountId: row.sourceAccountId,
            });
          } else {
            deletePendingShareRow(jobId, row.sourceFolderId, row.targetAccountId, row.permissionId);
          }
        });
      } catch {
      }
    }
  }

  reusedPreExistingShares.delete(jobId);
}

export function serializeFolderAclMutation<T>(
  sourceFolderId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = folderAclQueues.get(sourceFolderId) ?? Promise.resolve();
  let releaseTail!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const chained = previous.then(() => currentTail);
  folderAclQueues.set(sourceFolderId, chained);

  return previous
    .catch(() => {})
    .then(fn)
    .finally(() => {
      releaseTail();
      if (folderAclQueues.get(sourceFolderId) === chained) {
        folderAclQueues.delete(sourceFolderId);
      }
    });
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitWithOptionalSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export function recordTransferJobShare(params: {
  jobId: string;
  sourceFolderId: string;
  targetAccountId: string;
  permissionId: string;
  sourceAccountId: string | null;
}): void {
  sqlite
    .prepare(
      `INSERT INTO transfer_job_shares (
        job_id, source_folder_id, target_account_id, permission_id, source_account_id, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, unixepoch())
      ON CONFLICT(job_id, source_folder_id, target_account_id, permission_id)
      DO UPDATE SET
        revoked_at = NULL,
        source_account_id = excluded.source_account_id,
        created_at = excluded.created_at`
    )
    .run(
      params.jobId,
      params.sourceFolderId,
      params.targetAccountId,
      params.permissionId,
      params.sourceAccountId
    );
}

export function countActiveJobShares(jobId: string): number {
  const row = sqlite
    .prepare('SELECT COUNT(*) as cnt FROM transfer_job_shares WHERE job_id = ? AND revoked_at IS NULL')
    .get(jobId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

async function ensureTransferJobFolderShare(params: {
  jobId: string;
  sourceDrive: drive_v3.Drive;
  sourceAccountId: string | null;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
  supportsAllDrives: boolean;
  signal?: AbortSignal;
  retrySharingRateLimit?: boolean;
}): Promise<string> {
  const {
    jobId,
    sourceDrive,
    sourceAccountId,
    sourceFolderId,
    targetAccountId,
    targetAccountEmail,
    supportsAllDrives,
    signal,
    retrySharingRateLimit,
  } = params;

  signal?.throwIfAborted();

  const findActive = () =>
    sqlite
      .prepare(
        `SELECT permission_id as permissionId
         FROM transfer_job_shares
         WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ?
           AND revoked_at IS NULL AND permission_id NOT LIKE 'pending:%'
         LIMIT 1`
      )
      .get(jobId, sourceFolderId, targetAccountId) as { permissionId: string } | undefined;

  const existing = findActive();
  if (existing) {
    return existing.permissionId;
  }

  const pairKey = `${sourceFolderId}\0${targetAccountId}`;
  const reusedForJob = reusedPreExistingShares.get(jobId)?.get(pairKey);
  if (reusedForJob) {
    return reusedForJob;
  }

  const shareKey = `${jobId}\0${sourceFolderId}\0${targetAccountId}`;
  const inFlight = inFlightFolderShares.get(shareKey);
  if (inFlight) {
    return awaitWithOptionalSignal(inFlight, signal);
  }

  const task = serializeFolderAclMutation(sourceFolderId, async () => {
    signal?.throwIfAborted();
    const rechecked = findActive();
    if (rechecked) {
      return rechecked.permissionId;
    }

    const recheckedReused = reusedPreExistingShares.get(jobId)?.get(pairKey);
    if (recheckedReused) {
      return recheckedReused;
    }

    if (sourceAccountId === null) {
      const preExistingPermId = await findExistingDirectUserPermission({
        sourceDrive,
        sourceFolderId,
        targetAccountEmail,
        supportsAllDrives,
        signal,
      });
      if (preExistingPermId) {
        if (
          hasOtherJobShare(
            {
              jobId,
              sourceFolderId,
              targetAccountId,
              sourceAccountId,
              permissionId: preExistingPermId,
            },
            false
          )
        ) {
          recordTransferJobShare({
            jobId,
            sourceFolderId,
            targetAccountId,
            permissionId: preExistingPermId,
            sourceAccountId,
          });
          return preExistingPermId;
        }
        let map = reusedPreExistingShares.get(jobId);
        if (!map) {
          map = new Map();
          reusedPreExistingShares.set(jobId, map);
        }
        map.set(pairKey, preExistingPermId);
        return preExistingPermId;
      }
    }

    const pendingPermissionId = formatPendingSharePermissionId(targetAccountEmail);
    let createAttempts = 0;
    try {
      recordTransferJobShare({
        jobId,
        sourceFolderId,
        targetAccountId,
        permissionId: pendingPermissionId,
        sourceAccountId,
      });

      const shareRes = await withDriveRetry(
        () => {
          createAttempts += 1;
          return sourceDrive.permissions.create(
            {
              fileId: sourceFolderId,
              sendNotificationEmail: false,
              supportsAllDrives,
              requestBody: {
                role: 'reader',
                type: 'user',
                emailAddress: targetAccountEmail,
              },
            },
            { signal }
          );
        },
        {
          signal,
          retrySharingRateLimit,
          label: 'jobs.ensureTransferJobFolderShare',
        }
      );

      const permissionId = shareRes.data.id;
      if (!permissionId) {
        throw new Error(`Google Drive did not return a permission ID when sharing folder ${sourceFolderId}`);
      }

      replacePendingShareWithRealPermission({
        jobId,
        sourceFolderId,
        targetAccountId,
        pendingPermissionId,
        realPermissionId: permissionId,
        sourceAccountId,
      });

      return permissionId;
    } catch (err) {
      const status = getDriveErrorStatus(err);
      const isAmbiguous =
        createAttempts > 1 ||
        (createAttempts === 1 &&
          (Boolean(signal?.aborted) || status === null || (status >= 500 && status <= 599)));
      if (!isAmbiguous) {
        deletePendingShareRow(jobId, sourceFolderId, targetAccountId, pendingPermissionId);
      }
      throw err;
    }
  });

  trackOwnedAclMutation(jobId, task);
  inFlightFolderShares.set(shareKey, task);
  try {
    return await awaitWithOptionalSignal(task, signal);
  } finally {
    if (inFlightFolderShares.get(shareKey) === task) {
      inFlightFolderShares.delete(shareKey);
    }
  }
}

export async function ensureFolderShareForJob(params: {
  jobId: string;
  sourceAccountId: string;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
  signal?: AbortSignal;
}): Promise<string> {
  return ensureTransferJobFolderShare({
    ...params,
    sourceDrive: getDriveClient(params.sourceAccountId),
    supportsAllDrives: false,
  });
}

export async function ensureExternalFolderShareForJob(params: {
  jobId: string;
  sourceDrive: drive_v3.Drive;
  sourceFolderId: string;
  targetAccountId: string;
  targetAccountEmail: string;
  signal?: AbortSignal;
  retrySharingRateLimit?: boolean;
}): Promise<string> {
  return ensureTransferJobFolderShare({
    ...params,
    sourceAccountId: null,
    supportsAllDrives: true,
    retrySharingRateLimit: params.retrySharingRateLimit ?? true,
  });
}

interface UnrevokedJobShareRow {
  sourceFolderId: string;
  targetAccountId: string;
  permissionId: string;
  sourceAccountId: string | null;
}

function hasOtherJobShare(
  params: {
    jobId: string;
    sourceFolderId: string;
    targetAccountId: string;
    sourceAccountId: string | null;
    permissionId: string;
  },
  onlyActiveJobs: boolean
): boolean {
  const activeJoin = onlyActiveJobs ? 'INNER JOIN transfer_jobs j ON j.id = s.job_id' : '';
  const activeFilter = onlyActiveJobs ? "AND j.status IN ('pending', 'running')" : '';
  const row =
    params.sourceAccountId === null
      ? sqlite
          .prepare(
            `SELECT 1
             FROM transfer_job_shares s
             ${activeJoin}
             WHERE s.job_id != ?
               AND s.revoked_at IS NULL
               ${activeFilter}
               AND s.source_folder_id = ?
               AND (
                 (s.source_account_id IS NULL AND s.target_account_id = ?)
                 OR s.permission_id = ?
               )
             LIMIT 1`
          )
          .get(params.jobId, params.sourceFolderId, params.targetAccountId, params.permissionId)
      : sqlite
          .prepare(
            `SELECT 1
             FROM transfer_job_shares s
             ${activeJoin}
             WHERE s.job_id != ?
               AND s.revoked_at IS NULL
               ${activeFilter}
               AND s.source_folder_id = ?
               AND (
                 (s.source_account_id = ? AND s.target_account_id = ?)
                 OR s.permission_id = ?
               )
             LIMIT 1`
          )
          .get(
            params.jobId,
            params.sourceFolderId,
            params.sourceAccountId,
            params.targetAccountId,
            params.permissionId
          );
  return Boolean(row);
}

async function revokeTransferJobShares(params: {
  jobId: string;
  scope: 'internal' | 'external';
  externalDrive?: drive_v3.Drive | null;
  targetAccountId?: string;
  sourceFolderId?: string;
  signal?: AbortSignal;
}): Promise<{ revokedCount: number; failedCount: number }> {
  const scopeFilter =
    params.scope === 'internal' ? 'AND source_account_id IS NOT NULL' : 'AND source_account_id IS NULL';
  const extraClauses: string[] = [];
  const queryParams: unknown[] = [params.jobId];
  if (params.targetAccountId) {
    extraClauses.push('AND target_account_id = ?');
    queryParams.push(params.targetAccountId);
  }
  if (params.sourceFolderId) {
    extraClauses.push('AND source_folder_id = ?');
    queryParams.push(params.sourceFolderId);
  }

  const shares = sqlite
    .prepare(
      `SELECT source_folder_id as sourceFolderId,
              target_account_id as targetAccountId,
              permission_id as permissionId,
              source_account_id as sourceAccountId
       FROM transfer_job_shares
       WHERE job_id = ? AND revoked_at IS NULL ${scopeFilter} ${extraClauses.join(' ')}`
    )
    .all(...queryParams) as UnrevokedJobShareRow[];

  if (shares.length === 0) {
    return { revokedCount: 0, failedCount: 0 };
  }

  if (params.scope === 'external' && !params.externalDrive) {
    return { revokedCount: 0, failedCount: shares.length };
  }

  const supportsAllDrives = params.scope === 'external';
  const warnLabel = params.scope === 'external' ? 'external import permission' : 'temporary permission';

  let revokedCount = 0;
  let failedCount = 0;

  const markRevokedStmt = sqlite.prepare(
    `UPDATE transfer_job_shares
     SET revoked_at = unixepoch()
     WHERE job_id = ? AND source_folder_id = ? AND target_account_id = ? AND permission_id = ?`
  );

  for (let i = 0; i < shares.length; i++) {
    const share = shares[i];
    if (params.signal?.aborted) {
      failedCount += shares.length - i;
      break;
    }
    try {
      const driveSource = share.sourceAccountId ? getDriveClient(share.sourceAccountId) : params.externalDrive;
      if (!driveSource) {
        failedCount += 1;
        continue;
      }

      if (isPendingSharePermissionId(share.permissionId)) {
        const targetEmail = extractPendingShareEmail(share.permissionId);
        const resolved = await serializeFolderAclMutation(share.sourceFolderId, async () => {
          const existingPermId = targetEmail
            ? await findExistingDirectUserPermission({
                sourceDrive: driveSource,
                sourceFolderId: share.sourceFolderId,
                targetAccountEmail: targetEmail,
                supportsAllDrives,
                signal: params.signal,
              })
            : null;
          if (!existingPermId) {
            deletePendingShareRow(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
            return 'cleared' as const;
          }
          replacePendingShareWithRealPermission({
            jobId: params.jobId,
            sourceFolderId: share.sourceFolderId,
            targetAccountId: share.targetAccountId,
            pendingPermissionId: share.permissionId,
            realPermissionId: existingPermId,
            sourceAccountId: share.sourceAccountId,
          });
          if (
            hasOtherJobShare(
              {
                jobId: params.jobId,
                sourceFolderId: share.sourceFolderId,
                targetAccountId: share.targetAccountId,
                sourceAccountId: share.sourceAccountId,
                permissionId: existingPermId,
              },
              true
            )
          ) {
            markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, existingPermId);
            return 'revoked' as const;
          }
          try {
            await withDriveRetry(
              () =>
                driveSource.permissions.delete(
                  {
                    fileId: share.sourceFolderId,
                    permissionId: existingPermId,
                    supportsAllDrives,
                  },
                  { signal: params.signal }
                ),
              { signal: params.signal, label: 'jobs.revokeTransferJobShares' }
            );
            markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, existingPermId);
            return 'revoked' as const;
          } catch (delErr) {
            if (isDriveNotFoundError(delErr)) {
              markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, existingPermId);
              return 'revoked' as const;
            }
            throw delErr;
          }
        });
        if (resolved === 'cleared' || resolved === 'revoked') {
          revokedCount += 1;
        }
        continue;
      }

      await serializeFolderAclMutation(share.sourceFolderId, async () => {
        if (
          hasOtherJobShare(
            {
              jobId: params.jobId,
              sourceFolderId: share.sourceFolderId,
              targetAccountId: share.targetAccountId,
              sourceAccountId: share.sourceAccountId,
              permissionId: share.permissionId,
            },
            true
          )
        ) {
          markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
          return;
        }
        await withDriveRetry(
          () =>
            driveSource.permissions.delete(
              {
                fileId: share.sourceFolderId,
                permissionId: share.permissionId,
                supportsAllDrives,
              },
              { signal: params.signal }
            ),
          { signal: params.signal, label: 'jobs.revokeTransferJobShares' }
        );
        markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
      });
      revokedCount += 1;
    } catch (err) {
      if (isDriveNotFoundError(err) && !isPendingSharePermissionId(share.permissionId)) {
        markRevokedStmt.run(params.jobId, share.sourceFolderId, share.targetAccountId, share.permissionId);
        revokedCount += 1;
      } else {
        failedCount += 1;
        if (!params.signal?.aborted) {
          console.warn(
            `Failed to revoke ${warnLabel} ${share.permissionId} on folder ${share.sourceFolderId} (job ${params.jobId}):`,
            err
          );
        }
      }
    }
  }

  return { revokedCount, failedCount };
}

export function appendJobWarning(jobId: string, status: string, warning: string): void {
  sqlite.prepare(
    `UPDATE transfer_jobs
     SET last_error = COALESCE(NULLIF(last_error, '') || ' ', '') || ?, updated_at = unixepoch()
     WHERE id = ? AND status = ?`
  ).run(warning, jobId, status);
}

export function cancelInactiveJob(jobId: string): void {
  sqlite.transaction(() => {
    const result = sqlite.prepare(
      `UPDATE transfer_jobs SET status = 'cancelled', pause_reason = NULL, updated_at = unixepoch()
       WHERE id = ? AND status NOT IN ('completed', 'cancelled')`
    ).run(jobId);
    if (!result.changes) return;
    sqlite.prepare(
      `UPDATE transfer_job_items SET status = 'cancelled', updated_at = unixepoch()
       WHERE job_id = ? AND status NOT IN ('completed', 'skipped')`
    ).run(jobId);
  }).immediate();
}

export async function cancelInactiveInternalJob(jobId: string, status: string): Promise<void> {
  cancelInactiveJob(jobId);
  const effectiveStatus = status === 'completed' ? status : 'cancelled';
  let phaseCleared = false;
  if (countActiveJobShares(jobId) > 0) {
    updateTransferJobMetadata(jobId, (meta) => ({ ...meta, phase: 'revoking_shares' }));
  }
  try {
    await awaitOwnedAclMutations(jobId);
    await revokeJobShares(jobId);
    const remaining = countActiveJobShares(jobId);
    const currentLastError = (
      sqlite.prepare('SELECT last_error as lastError FROM transfer_jobs WHERE id = ? LIMIT 1').get(jobId) as
        | { lastError: string | null }
        | undefined
    )?.lastError;

    if (remaining > 0) {
      updateTransferJobMetadata(jobId, (meta) => ({
        ...meta,
        phase: null,
        errorCode: 'SHARES_NOT_REVOKED',
      }));
      phaseCleared = true;
      if (!isShareWarningText(currentLastError)) {
        appendJobWarning(jobId, effectiveStatus, `${remaining} ${EXTERNAL_SHARE_WARNING_FRAGMENT}.`);
      }
      return;
    }

    updateTransferJobMetadata(jobId, (meta) => ({
      ...meta,
      phase: null,
      ...(meta.errorCode === 'SHARES_NOT_REVOKED' ? { errorCode: null } : {}),
    }));
    phaseCleared = true;
    if (isShareWarningText(currentLastError)) {
      sqlite
        .prepare('UPDATE transfer_jobs SET last_error = NULL, updated_at = unixepoch() WHERE id = ?')
        .run(jobId);
    }
  } finally {
    if (!phaseCleared) {
      updateTransferJobMetadata(jobId, (meta) => ({ ...meta, phase: null }));
    }
  }
}

export async function revokeJobShares(jobId: string): Promise<{ revokedCount: number; failedCount: number }> {
  return revokeTransferJobShares({ jobId, scope: 'internal' });
}

export async function revokeExternalImportJobShares(
  jobId: string,
  sourceDrive: drive_v3.Drive | null,
  signal?: AbortSignal
): Promise<{ revokedCount: number; failedCount: number }> {
  return revokeTransferJobShares({ jobId, scope: 'external', externalDrive: sourceDrive, signal });
}

export async function revokeExternalImportJobSharesForTarget(params: {
  jobId: string;
  sourceDrive: drive_v3.Drive;
  targetAccountId: string;
  sourceFolderId?: string;
  signal?: AbortSignal;
}): Promise<{ revokedCount: number; failedCount: number }> {
  return revokeTransferJobShares({
    jobId: params.jobId,
    scope: 'external',
    externalDrive: params.sourceDrive,
    targetAccountId: params.targetAccountId,
    sourceFolderId: params.sourceFolderId,
    signal: params.signal,
  });
}

export async function copyDriveFileWithAclRetry(params: {
  driveTarget: drive_v3.Drive;
  sourceDriveFileId: string;
  targetRemoteFolderId: string;
  destFileName: string;
  appProperties: Record<string, string>;
  supportsAllDrives?: boolean;
  backoffMs?: readonly number[];
  signal?: AbortSignal;
  findExistingBeforeRetry?: () => Promise<{ id: string; size: number | null; md5Checksum: string | null } | null>;
  cleanupDuplicatesAfterRetry?: (keepDriveFileId: string) => Promise<void>;
}): Promise<{ id: string; size: number | null; md5Checksum: string | null }> {
  const supportsAllDrives = params.supportsAllDrives ?? false;
  const backoffMs = params.backoffMs ?? INTERNAL_ACL_PROPAGATION_BACKOFF_MS;
  const signal = params.signal;
  const maxRetryableAttempts = 5;
  let aclAttempt = 0;
  let retryableAttempt = 0;
  let sawAmbiguousError = false;

  for (;;) {
    signal?.throwIfAborted();
    try {
      const executeCopy = () =>
        params.driveTarget.files.copy(
          {
            fileId: params.sourceDriveFileId,
            requestBody: {
              name: params.destFileName,
              parents: [params.targetRemoteFolderId],
              appProperties: params.appProperties,
            },
            fields: 'id, name, size, md5Checksum',
            supportsAllDrives,
          },
          { signal }
        );

      const res = params.findExistingBeforeRetry
        ? await executeCopy()
        : await withDriveRetry(executeCopy, { signal, label: 'jobs.copyDriveFile' });

      const id = res.data.id;
      if (!id) {
        throw new Error('Google Drive copy returned an empty file ID');
      }
      if (sawAmbiguousError && params.cleanupDuplicatesAfterRetry) {
        await params.cleanupDuplicatesAfterRetry(id).catch(() => {});
      }
      const parsedSize = res.data.size !== undefined && res.data.size !== null ? Number(res.data.size) : null;
      return {
        id,
        size: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
        md5Checksum: res.data.md5Checksum ? res.data.md5Checksum.toLowerCase() : null,
      };
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const status = getDriveErrorStatus(err);
      if (status === 404 && aclAttempt < backoffMs.length) {
        await sleepMs(scaleDriveDelayMs(backoffMs[aclAttempt]), signal);
        aclAttempt += 1;
        continue;
      }
      if (params.findExistingBeforeRetry && isRetryableDriveError(err) && retryableAttempt < maxRetryableAttempts) {
        const delayMs = scaleDriveDelayMs(Math.round(500 * Math.pow(2, retryableAttempt) * (0.75 + Math.random() * 0.5)));
        await sleepMs(delayMs, signal);
        const isAmbiguous = status === null || (status >= 500 && status <= 599);
        if (isAmbiguous) {
          sawAmbiguousError = true;
          const existing = await params.findExistingBeforeRetry();
          if (existing) {
            return existing;
          }
        }
        retryableAttempt += 1;
        continue;
      }
      throw err;
    }
  }
}

export async function preserveCopiedTrash(
  drive: drive_v3.Drive,
  accountId: string,
  poolId: number,
  fileId: string,
  driveFileId: string,
  signal?: AbortSignal
): Promise<(() => void) | undefined> {
  try {
    await withDriveRetry(
      () => drive.files.update(
        { fileId: driveFileId, requestBody: { trashed: true }, supportsAllDrives: false },
        { signal }
      ),
      { signal }
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    console.warn(`Failed to preserve trashed state on copied file ${driveFileId}:`, err);
    return () => enqueueDriveOutbox([{
      accountId,
      poolId,
      opType: 'file_trash',
      driveFileId,
      payload: { fileId, driveFileId },
    }]);
  }
}

export function assertMoveSourceUnchanged(source: {
  id: string;
  poolId: number;
  accountId: string;
  driveFileId: string;
  virtualPath: string;
  hash: string | null;
  sizeBytes: number;
  isTrashed: boolean | number;
}, sourcePoolId: number, sourceAccountId: string): void {
  const current = sqlite.prepare(
    `SELECT 1 FROM files WHERE id = ? AND pool_id = ? AND account_id = ? AND drive_file_id = ?
     AND virtual_path = ? AND hash IS ? AND size_bytes = ? AND is_trashed = ?`
  ).get(source.id, sourcePoolId, sourceAccountId, source.driveFileId, source.virtualPath,
    source.hash, source.sizeBytes, Number(source.isTrashed));
  if (!current || source.poolId !== sourcePoolId || source.accountId !== sourceAccountId) {
    throw new ItemConflictError(`Source file changed during transfer: ${source.virtualPath}`);
  }
}

function isEligibleJobTarget(accountId: string, poolId: number): boolean {
  return Boolean(sqlite.prepare(
    "SELECT 1 FROM accounts WHERE id = ? AND pool_id = ? AND is_disabled = 0 AND sync_state != 'error'"
  ).get(accountId, poolId));
}

export function assertJobCopyAvailable(accountId: string, poolId: number, driveFileId: string): void {
  if (!isEligibleJobTarget(accountId, poolId) || hasPendingOutboxDelete(accountId, driveFileId)) {
    throw new ItemConflictError(`Drive copy ${driveFileId} is no longer available in pool ${poolId}`);
  }
}

export async function cleanupUnreferencedJobCopy(
  drive: drive_v3.Drive,
  params: Parameters<typeof deleteDriveFileWithOutboxFallback>[1]
): Promise<void> {
  const { accountId, driveFileId } = params;
  if (sqlite.prepare('SELECT 1 FROM files WHERE account_id = ? AND drive_file_id = ? LIMIT 1')
    .get(accountId, driveFileId) || hasPendingOutboxDelete(accountId, driveFileId)) return;
  await deleteDriveFileWithOutboxFallback(drive, params);
}

export async function prepareCopyRecovery(
  items: readonly {
    id: string;
    targetAccountId: string | null;
    sizeBytes: number;
    destDriveFileId: string | null;
    attempts: number;
  }[],
  poolId: number
) {
  const pendingByAccount = new Map<string, Array<{ id: string; sizeBytes: number }>>();
  const holds = new Map<string, CapacityRelease>();
  const observedExcessRemainingByAccount = new Map<string, number>();
  const refreshedAccounts = new Set<string>();
  const releaseItem = (itemId: string) => {
    holds.get(itemId)?.();
    holds.delete(itemId);
  };
  const releaseAll = () => {
    for (const release of holds.values()) release();
    holds.clear();
  };

  try {
    for (const item of items) {
      const { targetAccountId, sizeBytes } = item;
      if (!targetAccountId || (!item.destDriveFileId && !item.attempts)) continue;
      let entries = pendingByAccount.get(targetAccountId);
      if (!entries) {
        if (!isEligibleJobTarget(targetAccountId, poolId)) continue;
        entries = [];
        pendingByAccount.set(targetAccountId, entries);
      }
      entries.push({ id: item.id, sizeBytes });
      holds.set(item.id, reserveAccountCapacity(targetAccountId, sizeBytes, sizeBytes));
    }
    const accountQuotaStmt = sqlite.prepare(
      'SELECT quota_used_bytes as quotaUsedBytes FROM accounts WHERE id = ? LIMIT 1'
    );
    const committedFilesStmt = sqlite.prepare(
      'SELECT COALESCE(SUM(size_bytes), 0) as totalBytes FROM files WHERE account_id = ?'
    );
    await runBoundedConcurrency([...pendingByAccount], 4, async ([accountId, entries]) => {
      try {
        const accRow = accountQuotaStmt.get(accountId) as { quotaUsedBytes: number } | undefined;
        const committedRow = committedFilesStmt.get(accountId) as { totalBytes: number } | undefined;
        const committedBytes = Number(committedRow?.totalBytes ?? 0);
        const minimumUsageBytes = Math.max(Number(accRow?.quotaUsedBytes ?? 0), committedBytes);
        const observed = await refreshAccountLiveQuota(accountId, { minimumUsageBytes });
        if (observed === null) return;
        refreshedAccounts.add(accountId);
        const observedExcess = Math.max(0, observed - committedBytes);
        observedExcessRemainingByAccount.set(accountId, observedExcess);

        let remainingExcess = observedExcess;
        for (const entry of entries) {
          if (remainingExcess <= 0) break;
          if (remainingExcess >= entry.sizeBytes) {
            releaseItem(entry.id);
            remainingExcess -= entry.sizeBytes;
          } else {
            const uncoveredBytes = entry.sizeBytes - remainingExcess;
            releaseItem(entry.id);
            holds.set(entry.id, reserveAccountCapacity(accountId, uncoveredBytes, uncoveredBytes));
            remainingExcess = 0;
          }
        }
      } catch (err) {
        console.warn(`Could not refresh Drive quota for ${accountId} during copy recovery:`, err);
      }
    });
    const consumeAdoptedQuotaDelta = (accountId: string, itemId: string, sizeBytes: number): number => {
      if (!refreshedAccounts.has(accountId)) {
        return holds.has(itemId) ? sizeBytes : 0;
      }
      const excess = observedExcessRemainingByAccount.get(accountId) ?? 0;
      const covered = Math.min(excess, sizeBytes);
      observedExcessRemainingByAccount.set(accountId, excess - covered);
      return sizeBytes - covered;
    };
    return {
      releaseItem,
      releaseAll,
      hasHold: (itemId: string) => holds.has(itemId),
      consumeAdoptedQuotaDelta,
    };
  } catch (err) {
    releaseAll();
    throw err;
  }
}

export function recordJobCopy(accountId: string, poolId: number, driveFileId: string, bytes: number): void {
  recordTransferSync(accountId, 'upload', bytes, Date.now(), poolId, `job-copy:${accountId}:${driveFileId}`);
}

export async function findOrVerifyExistingRemoteCopy(params: {
  targetAccountId: string;
  targetPoolId: number;
  parentDir: string;
  virtualId: string;
  importItemKey?: string;
  targetRemoteFolderId?: string;
  existingDestDriveFileId: string | null;
  previousAttempts: number;
  expectedSizeBytes: number;
  expectedHash: string | null;
  expectedTrashed?: boolean;
  requireObservedMetadata?: boolean;
  signal?: AbortSignal;
  contextLabel: string;
}): Promise<CopyCrossAccountResult | null> {
  const { targetAccountId, targetPoolId, signal } = params;
  if ((!params.existingDestDriveFileId && params.previousAttempts <= 0 && !params.importItemKey)
      || !isEligibleJobTarget(targetAccountId, targetPoolId)) return null;

  const pendingDeletes = getPendingOutboxDeleteDriveIds(targetAccountId);
  const driveTarget = getDriveClient(targetAccountId);
  const expectedTrashed = params.expectedTrashed ?? false;
  const requireObservedMetadata = params.requireObservedMetadata ?? false;

  const inspectById = async (fileId: string): Promise<CopyCrossAccountResult | null> => {
    try {
      const res = await withDriveRetry(
        () =>
          driveTarget.files.get(
            {
              fileId,
              fields: 'id, size, md5Checksum, trashed',
              supportsAllDrives: false,
            },
            { signal }
          ),
        { signal }
      );
      const id = res.data.id;
      if (!id) {
        return null;
      }
      if (!expectedTrashed && Boolean(res.data.trashed)) {
        return null;
      }
      const parsedSize = res.data.size !== undefined && res.data.size !== null ? Number(res.data.size) : null;
      const actualSize = parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null;
      const actualMd5 = res.data.md5Checksum ? res.data.md5Checksum.toLowerCase() : null;

      if (
        !isCopiedFileIntegrityValid({
          expectedSizeBytes: params.expectedSizeBytes,
          expectedHash: params.expectedHash,
          actualSize,
          actualMd5,
          requireObservedMetadata,
        })
      ) {
        await cleanupUnreferencedJobCopy(driveTarget, {
          accountId: params.targetAccountId,
          poolId: params.targetPoolId,
          fileId: params.virtualId,
          driveFileId: id,
          contextLabel: `${params.contextLabel} corrupt pre-commit copy cleanup`,
        });
        return null;
      }

      return { id, size: actualSize, md5Checksum: actualMd5 };
    } catch (err) {
      if (isDriveNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  };

  if (params.existingDestDriveFileId && !pendingDeletes.has(params.existingDestDriveFileId)) {
    const verified = await inspectById(params.existingDestDriveFileId);
    if (verified) {
      recordJobCopy(targetAccountId, targetPoolId, verified.id, verified.size ?? params.expectedSizeBytes);
      return verified;
    }
  }

  if (params.previousAttempts <= 0 && !params.importItemKey) {
    return null;
  }

  const folderId =
    params.targetRemoteFolderId ??
    (await ensureRemoteFolderHierarchy(
      driveTarget,
      await getAccountRootFolderId(targetAccountId),
      params.parentDir
    ));
  const escapedParent = folderId.replace(/'/g, "\\'");
  const queryCandidates = async (propKey: string, propVal: string) => {
    const escapedVal = propVal.replace(/'/g, "\\'");
    const listRes = await withDriveRetry(
      () =>
        driveTarget.files.list(
          {
            q: `'${escapedParent}' in parents and appProperties has { key='${propKey}' and value='${escapedVal}' }${expectedTrashed ? '' : ' and trashed = false'}`,
            spaces: 'drive',
            fields: 'files(id, size, md5Checksum, trashed)',
            pageSize: 10,
            supportsAllDrives: false,
          },
          { signal }
        ),
      { signal }
    );
    return listRes.data.files ?? [];
  };

  let candidates = params.importItemKey
    ? await queryCandidates('tsubasa_import_item_key', params.importItemKey)
    : [];
  if (candidates.length === 0 && params.previousAttempts > 0) {
    candidates = await queryCandidates('tsubasa_virtual_id', params.virtualId);
  }

  let matched: CopyCrossAccountResult | null = null;
  for (const cand of candidates) {
    if (!cand.id || pendingDeletes.has(cand.id)) continue;
    const parsedSize = cand.size !== undefined && cand.size !== null ? Number(cand.size) : null;
    const actualSize = parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null;
    const actualMd5 = cand.md5Checksum ? cand.md5Checksum.toLowerCase() : null;
    const valid = isCopiedFileIntegrityValid({
      expectedSizeBytes: params.expectedSizeBytes,
      expectedHash: params.expectedHash,
      actualSize,
      actualMd5,
      requireObservedMetadata,
    });

    if (valid && !matched) {
      matched = { id: cand.id, size: actualSize, md5Checksum: actualMd5 };
    } else {
      await cleanupUnreferencedJobCopy(driveTarget, {
        accountId: params.targetAccountId,
        poolId: params.targetPoolId,
        fileId: params.virtualId,
        driveFileId: cand.id,
        contextLabel: `${params.contextLabel} duplicate pre-commit copy cleanup`,
      });
    }
  }

  if (matched) {
    recordJobCopy(targetAccountId, targetPoolId, matched.id, matched.size ?? params.expectedSizeBytes);
  }
  return matched;
}

export async function copyInternalFileWithFallbackAndVerify(params: {
  release: CapacityRelease;
  sourceAccountId: string;
  sourceDriveFileId: string;
  sourceFileId: string;
  expectedSizeBytes: number;
  expectedHash: string | null;
  targetAccountId: string;
  targetAccountEmail?: string;
  targetPoolId: number;
  targetRemoteFolderId: string;
  destFileName: string;
  destVirtualPath: string;
  appProperties: Record<string, string>;
  contextLabel: string;
  jobId?: string;
}): Promise<CopyCrossAccountResult> {
  const driveTarget = getDriveClient(params.targetAccountId);
  let copied: CopyCrossAccountResult;

  try {
    copied = await copyDriveFileWithAclRetry({
      driveTarget,
      sourceDriveFileId: params.sourceDriveFileId,
      targetRemoteFolderId: params.targetRemoteFolderId,
      destFileName: params.destFileName,
      appProperties: params.appProperties,
    });
  } catch (copyErr) {
    if (isDriveNotFoundError(copyErr) && params.sourceAccountId !== params.targetAccountId) {
      copied = await copyDriveFileCrossAccountWithMeta({
        sourceAccountId: params.sourceAccountId,
        sourceDriveFileId: params.sourceDriveFileId,
        targetAccountId: params.targetAccountId,
        targetAccountEmail: params.targetAccountEmail,
        targetRemoteFolderId: params.targetRemoteFolderId,
        destFileName: params.destFileName,
        appProperties: params.appProperties,
        fields: 'id, name, size, md5Checksum',
        jobId: params.jobId,
      });
    } else {
      throw copyErr;
    }
  }

  const uploadedBytes = copied.size ?? params.expectedSizeBytes;
  recordJobCopy(params.targetAccountId, params.targetPoolId, copied.id, uploadedBytes);
  params.release.accountForLoggedBytes(uploadedBytes);
  const expectedMd5 = normalizeMd5(params.expectedHash);
  if (
    !isCopiedFileIntegrityValid({
      expectedSizeBytes: params.expectedSizeBytes,
      expectedHash: params.expectedHash,
      actualSize: copied.size,
      actualMd5: copied.md5Checksum,
    })
  ) {
    await cleanupUnreferencedJobCopy(driveTarget, {
      accountId: params.targetAccountId,
      poolId: params.targetPoolId,
      fileId: params.sourceFileId,
      driveFileId: copied.id,
      contextLabel: `${params.contextLabel} verification cleanup`,
    });
    throw new Error(
      `${params.contextLabel} verification failed for "${params.destVirtualPath}": expected md5=${expectedMd5} size=${params.expectedSizeBytes}, got md5=${copied.md5Checksum} size=${copied.size}`
    );
  }

  return copied;
}

export async function completeCommittedSourceDelete(
  drive: drive_v3.Drive,
  params: {
    outboxId: string;
    accountId: string;
    driveFileId: string;
    contextLabel: string;
  }
): Promise<void> {
  try {
    await deleteRemoteFileIgnoreNotFound(drive, params.driveFileId);
    if (sqlite.open) {
      sqlite
        .prepare(`DELETE FROM drive_outbox WHERE id = ? AND status IN ('pending', 'failed')`)
        .run(params.outboxId);
      notifyAccountDrainWaitersIfIdle(params.accountId);
    }
  } catch (err) {
    console.warn(`Failed to delete Drive file ${params.driveFileId} (${params.contextLabel}):`, err);
    scheduleOutboxDrain(0);
  }
}

export function incrementTransferJobProgress(
  jobId: string,
  delta: {
    completedDelta?: number;
    failedDelta?: number;
    skippedDelta?: number;
    bytesDelta?: number;
  }
): void {
  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET completed_items = MAX(0, completed_items + ?),
           failed_items = MAX(0, failed_items + ?),
           skipped_items = MAX(0, skipped_items + ?),
           transferred_bytes = MAX(0, transferred_bytes + ?),
           updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(
      delta.completedDelta ?? 0,
      delta.failedDelta ?? 0,
      delta.skippedDelta ?? 0,
      delta.bytesDelta ?? 0,
      jobId
    );
}

export function reconcileTransferJobCounters(jobId: string): {
  pending: number;
  running: number;
  completed: number;
  failed: number;
  skipped: number;
  cancelled: number;
  transferredBytes: number;
} {
  const rows = sqlite
    .prepare(
      `SELECT status, COUNT(*) as cnt, COALESCE(SUM(transferred_bytes), 0) as bytes
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY status`
    )
    .all(jobId) as Array<{ status: string; cnt: number; bytes: number }>;

  const counts = {
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
    transferredBytes: 0,
  };

  for (const r of rows) {
    const cnt = Number(r.cnt);
    if (r.status === 'pending') counts.pending = cnt;
    else if (r.status === 'running') counts.running = cnt;
    else if (r.status === 'completed') {
      counts.completed = cnt;
      counts.transferredBytes += Number(r.bytes);
    } else if (r.status === 'failed') counts.failed = cnt;
    else if (r.status === 'skipped') counts.skipped = cnt;
    else if (r.status === 'cancelled') counts.cancelled = cnt;
  }

  sqlite
    .prepare(
      `UPDATE transfer_jobs
       SET completed_items = ?, failed_items = ?, skipped_items = ?, transferred_bytes = ?, updated_at = unixepoch()
       WHERE id = ?`
    )
    .run(counts.completed, counts.failed, counts.skipped, counts.transferredBytes, jobId);

  return counts;
}

export interface TransferJobTargetAccountSummary {
  accountId: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  skippedItems: number;
  pendingItems: number;
  totalBytes: number;
  transferredBytes: number;
}

export interface TransferJobFailedItemSummary {
  id: string;
  virtualPath: string;
  fileName: string;
  sourceAccountId: string | null;
  targetAccountId: string | null;
  sizeBytes: number;
  lastError: string | null;
}

export interface TransferJobDiagnostics {
  targetAccountSummary: TransferJobTargetAccountSummary[];
  failedItems: TransferJobFailedItemSummary[];
  failedItemsTotal: number;
}

export interface ReadTransferJobDiagnosticsOptions {
  redactLocalPaths?: boolean;
}

export function readTransferJobDiagnostics(
  jobId: string,
  failedLimit = 50,
  options?: ReadTransferJobDiagnosticsOptions
): TransferJobDiagnostics {
  const redactLocalPaths = options?.redactLocalPaths === true;
  const accountRows = sqlite
    .prepare(
      `SELECT target_account_id as accountId,
              COUNT(*) as totalItems,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completedItems,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failedItems,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) as skippedItems,
              SUM(CASE WHEN status IN ('pending', 'running', 'paused') THEN 1 ELSE 0 END) as pendingItems,
              COALESCE(SUM(size_bytes), 0) as totalBytes,
              COALESCE(SUM(transferred_bytes), 0) as transferredBytes
       FROM transfer_job_items
       WHERE job_id = ?
       GROUP BY target_account_id
       ORDER BY totalBytes DESC, accountId ASC`
    )
    .all(jobId) as Array<{
    accountId: string | null;
    totalItems: number;
    completedItems: number;
    failedItems: number;
    skippedItems: number;
    pendingItems: number;
    totalBytes: number;
    transferredBytes: number;
  }>;

  const targetAccountSummary: TransferJobTargetAccountSummary[] = accountRows.map((r) => ({
    accountId: r.accountId ?? null,
    totalItems: Number(r.totalItems ?? 0),
    completedItems: Number(r.completedItems ?? 0),
    failedItems: Number(r.failedItems ?? 0),
    skippedItems: Number(r.skippedItems ?? 0),
    pendingItems: Number(r.pendingItems ?? 0),
    totalBytes: Number(r.totalBytes ?? 0),
    transferredBytes: Number(r.transferredBytes ?? 0),
  }));

  const failedCountRow = sqlite
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM transfer_job_items
       WHERE job_id = ? AND status = 'failed'`
    )
    .get(jobId) as { cnt: number } | undefined;
  const failedItemsTotal = Number(failedCountRow?.cnt ?? 0);

  let failedItems: TransferJobFailedItemSummary[] = [];
  if (failedItemsTotal > 0) {
    const rawFailedItems = sqlite
      .prepare(
        `SELECT id, virtual_path as virtualPath, file_name as fileName,
                source_account_id as sourceAccountId, target_account_id as targetAccountId,
                size_bytes as sizeBytes, last_error as lastError, local_path as localPath
         FROM transfer_job_items
         WHERE job_id = ? AND status = 'failed'
         ORDER BY updated_at DESC, rowid ASC
         LIMIT ?`
      )
      .all(jobId, failedLimit) as Array<TransferJobFailedItemSummary & { localPath: string | null }>;

    const jobMetaJson = redactLocalPaths
      ? (sqlite
          .prepare('SELECT metadata_json as metadataJson FROM transfer_jobs WHERE id = ? LIMIT 1')
          .get(jobId) as { metadataJson: string | null } | undefined)?.metadataJson
      : undefined;
    const knownJobPaths = redactLocalPaths ? extractJobKnownLocalPaths(jobMetaJson) : undefined;

    failedItems = rawFailedItems.map(({ localPath, ...item }) => {
      if (!redactLocalPaths) {
        return item;
      }
      const itemKnownPaths = localPath
        ? extractJobKnownLocalPaths(jobMetaJson, [localPath])
        : knownJobPaths;
      return {
        ...item,
        lastError: redactLocalPathsInError(item.lastError, itemKnownPaths),
      };
    });
  }

  return {
    targetAccountSummary,
    failedItems,
    failedItemsTotal,
  };
}
