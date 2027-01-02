import type { ViewerRequest } from '../../shared/folderViewerShare.js';
import { serializeFolderAclMutation } from './jobs/helpers.js';
import { grantFolderAccess, type FolderViewerOptions } from './share/folderViewers.js';

export * from './core/endpoint.js';
export * from './core/errors.js';
export * from './core/poolRegistry.js';
export * from './core/appProperties.js';
export * from './core/auth.js';
export * from './core/sourceAuth.js';
export * from './core/client.js';
export * from './core/backgroundJobs.js';
export * from './core/mirror.js';
export * from './core/remoteTree.js';
export * from './core/crossAccountCopy.js';
export * from './core/localIndex.js';
export * from './core/pathHelpers.js';

export {
  deleteOutboxEntry,
  drainOutboxForAccount,
  enqueuePoolMetaSyncForAccount,
  enqueuePoolMetaSyncForPool,
  extractOutboxTargets,
  getBlockedOutboxTargetsSnapshot,
  getOutboxStatusSummary,
  getPendingDriveSyncDriveIds,
  getPendingDriveSyncSummary,
  getPendingOutboxDeleteDriveIds,
  getPendingOutboxDriveIds,
  getPendingOutboxSuppressedFolderPaths,
  insertOutboxEntries,
  isFolderPathSuppressed,
  ITEM_BATCH_CONCURRENCY,
  listOutboxEntries,
  MAX_OUTBOX_ATTEMPTS,
  notifyAccountDrainWaitersIfIdle,
  purgeOutboxEntries,
  registerOutboxDrainTriggers,
  retryOutboxEntries,
  selectNextReadyForAccount,
  targetsOverlap,
  type ClearShareAccountOutboxPayload,
  type DriveOutboxOpType,
  type EnqueueOutboxEntry,
  type FileDeleteOutboxPayload,
  type FileMoveOutboxPayload,
  type FileRenameOutboxPayload,
  type FileRestoreOutboxPayload,
  type FileTrashOutboxPayload,
  type FolderMergeAccountOutboxPayload,
  type FolderMoveAccountOutboxPayload,
  type FolderPruneAccountOutboxPayload,
  type FolderRenameAccountOutboxPayload,
  type FolderTrashAccountOutboxPayload,
  type OutboxRow,
  type OutboxStatus,
  type OutboxStatusSummary,
  type OutboxTargets,
  type PendingDriveSyncRow,
  type PendingDriveSyncSummary,
  type PoolMetaSyncOutboxPayload,
} from './outbox/queue.js';
export * from './outbox/executors.js';
export * from './outbox/worker.js';

export * from './accounts/hydration.js';
export * from './accounts/lifecycle.js';

export {
  assertFolderPathNotOccupiedByFile,
  allocateUniqueVirtualPath,
  displaceTrashedFileAtPath,
  enqueuePoolAccountOutbox,
  formatConflictCandidateName,
  getRelevantPoolAccountIds,
  toEpochSeconds,
  type ActiveDescendantFileRow,
  type AllocateUniqueVirtualPathOptions,
  type ConflictSuffixStyle,
  type DescendantFileRow,
  type DescendantFolderRow,
  type MoveItemInput,
} from './operations/db.js';
export * from './operations/crud.js';
export * from './operations/movePlan.js';
export * from './operations/move.js';
export * from './operations/copy.js';
export * from './operations/trash.js';

export * from './discrepancies/types.js';
export * from './discrepancies/cache.js';
export * from './discrepancies/indexing.js';
export * from './discrepancies/scan.js';
export * from './discrepancies/conflicts.js';
export * from './discrepancies/actions.js';

export * from './sync/cold.js';
export * from './sync/delta.js';
export * from './sync/pool.js';
export * from './sync/accountMove.js';

export * from './transfers/uploadCommit.js';
export * from './transfers/uploadBudget.js';
export * from './transfers/resumableUpload.js';
export * from './transfers/streaming.js';
export * from './transfers/zipStream.js';
export * from './transfers/downloadArchive.js';

export * from './share/planner.js';
export * from './share/execute.js';
export { FolderViewerError, type FolderViewerOptions } from './share/folderViewers.js';

export function grantFolderViewers(request: ViewerRequest, options?: FolderViewerOptions) {
  return grantFolderAccess('reader', request, serializeFolderAclMutation, options);
}

export function grantFolderEditors(request: ViewerRequest, options?: FolderViewerOptions) {
  return grantFolderAccess('writer', request, serializeFolderAclMutation, options);
}

export * from './jobs/helpers.js';
export * from './jobs/rebalance.js';
export * from './jobs/evacuatePlan.js';
export * from './jobs/accountEvacuate.js';
export * from './jobs/crossPoolMovePlan.js';
export * from './jobs/crossPoolMove.js';
export * from './jobs/importDriveScan.js';
export * from './jobs/importDriveStream.js';
export * from './jobs/importDrive.js';
export * from './jobs/recovery.js';

export { getDriveDebugState, type DriveDebugState } from './debugState.js';
