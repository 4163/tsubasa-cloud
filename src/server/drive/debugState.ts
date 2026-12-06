import { sqlite } from '../db/index.js';
import {
  getAccountEvacuateDebugSnapshot,
  resetAccountEvacuateStateForTests,
} from './accountEvacuate.js';
import {
  getAuthPoolDebugSnapshot,
  resetAuthPoolForTests,
  type AuthPoolDebugSnapshot,
} from './auth.js';
import {
  getActiveBackgroundJobsSnapshot,
  resetBackgroundJobsForTests,
  type BackgroundJobDebugSummary,
} from './backgroundJobs.js';
import {
  getLastSyncErrorsSnapshot,
  resetClientStateForTests,
  type AccountSyncErrorEntry,
} from './client.js';
import {
  getCrossPoolMoveDebugSnapshot,
  resetCrossPoolMoveStateForTests,
} from './crossPoolMove.js';
import {
  getInFlightIncrementalSyncAccountsSnapshot,
  resetDeltaSyncStateForTests,
} from './delta.js';
import { resetDetectorScanStmtsForTests } from './detectorScan.js';
import {
  getDiscrepancyCacheDebugSnapshot,
  resetDiscrepancyCacheStateForTests,
  type DiscrepancyCacheDebugSnapshot,
} from './discrepancyCache.js';
import {
  getDownloadArchiveDebugSnapshot,
  resetDownloadArchiveStateForTests,
  type DownloadArchiveDebugSnapshot,
} from './downloadArchive.js';
import {
  getDriveRetryErrorLogSnapshot,
  resetDriveRetryErrorLogForTests,
  type DriveRetryErrorEvent,
} from './errors.js';
import {
  getImportDriveDebugSnapshot,
  resetImportDriveStateForTests,
} from './importDrive.js';
import {
  getRemoteFolderCacheDebugSnapshot,
  resetRemoteFolderCacheForTests,
  type RemoteFolderCacheDebugSnapshot,
} from './mirror.js';
import { resetOperationsDbStmtsForTests } from './operationsDb.js';
import {
  getOutboxDebugSnapshot,
  resetOutboxStateForTests,
  type OutboxDebugSnapshot,
} from './outbox.js';
import {
  getPendingDriveSyncSummary,
  resetOutboxQueueStateForTests,
  type PendingDriveSyncSummary,
} from './outboxQueue.js';
import {
  getInFlightPoolSyncAccountsSnapshot,
  resetPoolSyncStateForTests,
} from './poolSync.js';
import {
  getActiveRebalanceAccountsSnapshot,
  resetRebalanceStateForTests,
} from './rebalance.js';
import {
  getInFlightRootFolderAccountsSnapshot,
  resetRemoteTreeStateForTests,
} from './remoteTree.js';
import {
  getResumableUploadDebugSnapshot,
  resetResumableUploadStateForTests,
} from './resumableUpload.js';
import {
  getInFlightShareBatchFolderNamesSnapshot,
  resetSharePlannerStateForTests,
} from './sharePlanner.js';
import {
  getSyncDebugSnapshot,
  resetSyncStateForTests,
} from './sync.js';
import {
  getTransferInFlightUploadPathsSnapshot,
  resetTransferStateForTests,
} from './transfer.js';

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
  const transferUploadPaths = getTransferInFlightUploadPathsSnapshot();
  const inFlightUploadPaths = Array.from(
    new Set([...transferUploadPaths, ...resumable.inFlightUploadPaths])
  );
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
      pendingAppPropertyDriveIds: syncSnapshot.pendingAppPropertyDriveIds,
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
  resetDetectorScanStmtsForTests();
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
  resetTransferStateForTests();
  resetResumableUploadStateForTests();
  resetDownloadArchiveStateForTests();
  resetImportDriveStateForTests();
  resetDriveRetryErrorLogForTests();
}
