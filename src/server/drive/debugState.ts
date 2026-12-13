import { sqlite } from '../db/index.js';
import {
  getAuthPoolDebugSnapshot,
  resetAuthPoolForTests,
  type AuthPoolDebugSnapshot,
} from './core/auth.js';
import {
  getActiveBackgroundJobsSnapshot,
  resetBackgroundJobsForTests,
  type BackgroundJobDebugSummary,
} from './core/backgroundJobs.js';
import {
  getLastSyncErrorsSnapshot,
  resetClientStateForTests,
  type AccountSyncErrorEntry,
} from './core/client.js';
import {
  getDriveRetryErrorLogSnapshot,
  resetDriveRetryErrorLogForTests,
  type DriveRetryErrorEvent,
} from './core/errors.js';
import {
  getInFlightUploadPathsSnapshot,
  getPendingAppPropertyDriveIdsSnapshot,
  resetLocalIndexStateForTests,
} from './core/localIndex.js';
import {
  getRemoteFolderCacheDebugSnapshot,
  resetRemoteFolderCacheForTests,
  type RemoteFolderCacheDebugSnapshot,
} from './core/mirror.js';
import {
  getInFlightRootFolderAccountsSnapshot,
  resetRemoteTreeStateForTests,
} from './core/remoteTree.js';
import {
  getDiscrepancyCacheDebugSnapshot,
  resetDiscrepancyCacheStateForTests,
  type DiscrepancyCacheDebugSnapshot,
} from './discrepancies/cache.js';
import { resetDiscrepancyIndexingStmtsForTests } from './discrepancies/indexing.js';
import { resetDiscrepancyScanStmtsForTests } from './discrepancies/scan.js';
import {
  getAccountEvacuateDebugSnapshot,
  resetAccountEvacuateStateForTests,
} from './jobs/accountEvacuate.js';
import {
  getCrossPoolMoveDebugSnapshot,
  resetCrossPoolMoveStateForTests,
} from './jobs/crossPoolMove.js';
import {
  getImportDriveDebugSnapshot,
  resetImportDriveStateForTests,
} from './jobs/importDrive.js';
import {
  getActiveRebalanceAccountsSnapshot,
  resetRebalanceStateForTests,
} from './jobs/rebalance.js';
import { resetOperationsDbStmtsForTests } from './operations/db.js';
import {
  getPendingDriveSyncSummary,
  resetOutboxQueueStateForTests,
  type PendingDriveSyncSummary,
} from './outbox/queue.js';
import {
  getOutboxDebugSnapshot,
  resetOutboxStateForTests,
  type OutboxDebugSnapshot,
} from './outbox/worker.js';
import {
  getInFlightShareBatchFolderNamesSnapshot,
  resetSharePlannerStateForTests,
} from './share/planner.js';
import {
  getSyncDebugSnapshot,
  resetSyncStateForTests,
} from './sync/cold.js';
import {
  getInFlightIncrementalSyncAccountsSnapshot,
  resetDeltaSyncStateForTests,
} from './sync/delta.js';
import {
  getInFlightPoolSyncAccountsSnapshot,
  resetPoolSyncStateForTests,
} from './sync/pool.js';
import {
  getDownloadArchiveDebugSnapshot,
  resetDownloadArchiveStateForTests,
  type DownloadArchiveDebugSnapshot,
} from './transfers/downloadArchive.js';
import {
  getResumableUploadDebugSnapshot,
  resetResumableUploadStateForTests,
} from './transfers/uploadBudget.js';

export interface UnrevokedTransferJobShare {
  jobId: string;
  sourceFolderId: string;
  targetAccountId: string;
  permissionId: string;
  sourceAccountId: string | null;
}

export interface DriveDebugState {
  outbox: OutboxDebugSnapshot;
  pendingDriveSync: PendingDriveSyncSummary;
  inFlightUploadPaths: string[];
  chunkBudget: {
    inFlightBytesTotal: number;
    waiterCount: number;
  };
  activeUploadReservations: Record<string, string>;
  activeRebalanceAccounts: string[];
  activeJobs: {
    accountEvacuate: string[];
    crossPoolMove: string[];
    importDrive: string[];
    uploadHashJobs: string[];
    backgroundJobs: BackgroundJobDebugSummary[];
  };
  remoteFolderCache: RemoteFolderCacheDebugSnapshot;
  unrevokedTransferJobShares: UnrevokedTransferJobShare[];
  lastSyncErrors: Record<string, AccountSyncErrorEntry>;
  recentDriveErrors: DriveRetryErrorEvent[];
  sync: {
    inFlightColdSyncAccounts: string[];
    inFlightIncrementalSyncAccounts: string[];
    inFlightPoolSyncAccounts: string[];
    pendingAppPropertyDriveIds: string[];
    inFlightRootFolderAccounts: string[];
  };
  discrepancyCache: DiscrepancyCacheDebugSnapshot;
  inFlightShareBatchFolderNames: string[];
  authPool: AuthPoolDebugSnapshot;
  downloadArchive: DownloadArchiveDebugSnapshot;
}

function readUnrevokedTransferJobShares(): UnrevokedTransferJobShare[] {
  const rows = sqlite
    .prepare(
      `SELECT job_id, source_folder_id, target_account_id, permission_id, source_account_id
       FROM transfer_job_shares
       WHERE revoked_at IS NULL
       ORDER BY created_at ASC, job_id ASC`
    )
    .all() as Array<{
    job_id: string;
    source_folder_id: string;
    target_account_id: string;
    permission_id: string;
    source_account_id: string | null;
  }>;

  return rows.map((row) => ({
    jobId: row.job_id,
    sourceFolderId: row.source_folder_id,
    targetAccountId: row.target_account_id,
    permissionId: row.permission_id,
    sourceAccountId: row.source_account_id,
  }));
}

export function getDriveDebugState(): DriveDebugState {
  const resumable = getResumableUploadDebugSnapshot();
  const inFlightUploadPaths = getInFlightUploadPathsSnapshot();
  const syncSnapshot = getSyncDebugSnapshot();
  const evacuateSnapshot = getAccountEvacuateDebugSnapshot();
  const crossPoolSnapshot = getCrossPoolMoveDebugSnapshot();
  const importDriveSnapshot = getImportDriveDebugSnapshot();

  return {
    outbox: getOutboxDebugSnapshot(),
    pendingDriveSync: getPendingDriveSyncSummary(),
    inFlightUploadPaths,
    chunkBudget: {
      inFlightBytesTotal: resumable.inFlightChunkBytesTotal,
      waiterCount: resumable.chunkBudgetWaiterCount,
    },
    activeUploadReservations: resumable.activeUploadReservations,
    activeRebalanceAccounts: getActiveRebalanceAccountsSnapshot(),
    activeJobs: {
      accountEvacuate: evacuateSnapshot.activeJobIds,
      crossPoolMove: crossPoolSnapshot.activeJobIds,
      importDrive: importDriveSnapshot.activeJobIds,
      uploadHashJobs: resumable.activeHashJobIds,
      backgroundJobs: getActiveBackgroundJobsSnapshot(),
    },
    remoteFolderCache: getRemoteFolderCacheDebugSnapshot(),
    unrevokedTransferJobShares: readUnrevokedTransferJobShares(),
    lastSyncErrors: getLastSyncErrorsSnapshot(),
    recentDriveErrors: getDriveRetryErrorLogSnapshot(),
    sync: {
      inFlightColdSyncAccounts: syncSnapshot.inFlightColdSyncAccounts,
      inFlightIncrementalSyncAccounts: getInFlightIncrementalSyncAccountsSnapshot(),
      inFlightPoolSyncAccounts: getInFlightPoolSyncAccountsSnapshot(),
      pendingAppPropertyDriveIds: getPendingAppPropertyDriveIdsSnapshot(),
      inFlightRootFolderAccounts: getInFlightRootFolderAccountsSnapshot(),
    },
    discrepancyCache: getDiscrepancyCacheDebugSnapshot(),
    inFlightShareBatchFolderNames: getInFlightShareBatchFolderNamesSnapshot(),
    authPool: getAuthPoolDebugSnapshot(),
    downloadArchive: getDownloadArchiveDebugSnapshot(),
  };
}

export function resetDriveRuntimeStateForTests(): void {
  resetOutboxStateForTests();
  resetOutboxQueueStateForTests();
  resetDiscrepancyIndexingStmtsForTests();
  resetDiscrepancyScanStmtsForTests();
  resetLocalIndexStateForTests();
  resetSyncStateForTests();
  resetDeltaSyncStateForTests();
  resetPoolSyncStateForTests();
  resetRebalanceStateForTests();
  resetOperationsDbStmtsForTests();
  resetRemoteFolderCacheForTests();
  resetDiscrepancyCacheStateForTests();
  resetRemoteTreeStateForTests();
  resetBackgroundJobsForTests();
  resetAccountEvacuateStateForTests();
  resetCrossPoolMoveStateForTests();
  resetSharePlannerStateForTests();
  resetClientStateForTests();
  resetAuthPoolForTests();
  resetResumableUploadStateForTests();
  resetDownloadArchiveStateForTests();
  resetImportDriveStateForTests();
  resetDriveRetryErrorLogForTests();
}
