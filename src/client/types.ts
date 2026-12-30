import type {
  AccountTransferStats,
  ClusterTransferOverview,
  EmptyShareAccount,
} from '../shared/domainTypes.js';

export type { AccountTransferStats, ClusterTransferOverview };

export type FileContentVerification = 'identical' | 'different' | 'unverified';

export interface PoolSummary {
  id: number;
  name: string;
  driveFolderName: string;
  accountCount: number;
  fileCount: number;
  totalBytes: number;
  isSharePool?: boolean;
}

export interface AccountItem {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string | null;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  headroomBytes: number;
  tsubasaUsedBytes?: number;
  syncState: string;
  isDisabled?: boolean;
  authorized: boolean;
  transferStats?: AccountTransferStats;
  hasPendingChanges?: boolean;
  hasDiscrepancy?: boolean;
  mtimeMs?: number;
  poolId?: number;
  canSwitchPool?: boolean;
  fileCount?: number;
}

export interface ClientFileRecord {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  accountId: string;
  folderId: string | null;
  isTrashed: boolean;
  trashedAt?: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface ClientFolder {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  parentFolderId: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export type SortColumn = 'name' | 'account' | 'size' | 'date';
export type SortDirection = 'asc' | 'desc';

export interface ExternalDiscrepancyItem {
  driveFileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  discrepancyType: 'unindexed' | 'modified' | 'over_ceiling';
}

export interface PathConflictItem {
  driveFileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  modifiedTime: string | null;
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  discrepancyType: 'conflict';
  conflictSource?: 'indexed' | 'unindexed';
  isExactDuplicate: boolean;
  existingFile: {
    fileId: string;
    driveFileId: string;
    accountId: string;
    accountEmail: string;
    accountDisplayName: string;
    sizeBytes: number;
    hash: string | null;
    updatedAt: string | null;
    updatedAtSource?: 'drive' | 'index';
  };
}

export interface PromotedTarget {
  driveFileId: string;
  fileId: string;
  virtualPath: string;
}

export interface DiscrepancyReport {
  accountId: string;
  poolFolderName: string;
  scannedFiles: number;
  conflicts: PathConflictItem[];
  unindexed: ExternalDiscrepancyItem[];
  modified: ExternalDiscrepancyItem[];
  overCeiling: ExternalDiscrepancyItem[];
  missingRemote: Array<{
    fileId: string;
    driveFileId: string;
    virtualPath: string;
    accountId: string;
  }>;
}

export type UploadConflictAction = 'skip' | 'replace' | 'keep_both';
export type UploadContentMatchStatus = FileContentVerification | 'checking';

export interface ExistingPoolFile {
  id: string;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  hash: string | null;
  accountId: string;
  updatedAt: number;
}

export interface StagedItem {
  file: File;
  virtualPath: string;
}

export interface PlacementItemPreview {
  virtualPath: string;
  sizeBytes: number;
  targetAccountId?: string;
  rejected?: boolean;
  rejectReason?: string;
}

export type UploadItemStatus =
  | 'queued'
  | 'uploading'
  | 'pausing'
  | 'paused'
  | 'complete'
  | 'error'
  | 'cancelled';

export interface FileProgressState {
  loaded: number;
  total: number;
  status: UploadItemStatus;
  error?: string;
  jobId?: string;
}

export interface ActionPortalClipboard {
  mode: 'cut' | 'copy';
  items: Array<{
    kind: 'file' | 'folder';
    id: string;
    name: string;
    virtualPath: string;
  }>;
}

export interface SelectedAccountGroup {
  accountId: string;
  accountName: string;
  fileIds: string[];
  totalBytes: number;
  itemCount: number;
}

export interface SelectedShareBatch {
  batchFolderName: string;
  linksCount: number;
}

export type ShareTargetItem = {
  kind: 'file' | 'folder';
  id: string;
  name: string;
  virtualPath: string;
};

export interface ShareAccountLinkResult {
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  rootFolderId: string;
  webViewLink: string | null;
  filesCount: number;
  bytesAllocated: number;
}

export interface ShareExecuteResult {
  sharePoolId: number;
  batchFolderName: string;
  totalBytes: number;
  fileCount: number;
  folderCount: number;
  links: ShareAccountLinkResult[];
}

export interface RenameTarget {
  kind: 'file' | 'folder' | 'pool';
  id: string;
  name: string;
}

export type MoveConflictContentMatch = 'identical' | 'different' | 'unverified';

export interface MoveConflictItem {
  sourceFileId: string;
  sourcePath: string;
  sourceName: string;
  sourceSizeBytes: number;
  sourceUpdatedAt: number;
  destPath: string;
  existingFileId?: string;
  existingSizeBytes?: number;
  existingUpdatedAt?: number;
  contentMatch?: MoveConflictContentMatch;
  canOverwrite?: boolean;
}

export type MoveConflictResolutionMode = 'skip' | 'keep_both' | 'overwrite';

export interface MoveFileItem {
  id: string;
  name: string;
  virtualPath?: string;
  sizeBytes: number;
}

export type AccountMoveJobStatus = 'running' | 'done' | 'partial' | 'error';
export type AccountMoveItemStatus = 'pending' | 'moving' | 'done' | 'failed';
export type AccountMoveOrigin = 'row-file' | 'row-folder' | 'modal';

export interface AccountMoveJobItem {
  fileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  status: AccountMoveItemStatus;
  error?: string;
}

export interface AccountMoveJob {
  jobId: string;
  poolId: number;
  sourceAccountId: string;
  sourceAccountName: string;
  targetAccountId: string;
  targetAccountName: string;
  targetAccountEmail?: string;
  origin: AccountMoveOrigin;
  rootFolderIds: string[];
  folderCount: number;
  items: AccountMoveJobItem[];
  status: AccountMoveJobStatus;
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  movedBytes: number;
  activePath: string | null;
}

export interface ActiveFileMoveEntry {
  job: AccountMoveJob;
  item: AccountMoveJobItem;
}

export type AccountMoveProgressEvent =
  | { type: 'start'; totalFiles: number; totalBytes: number }
  | { type: 'file_start'; fileId: string; virtualPath: string }
  | { type: 'file_done'; fileId: string; bytesMoved: number; newDriveFileId: string }
  | { type: 'file_error'; fileId: string; virtualPath: string; error: string }
  | {
      type: 'complete';
      movedCount: number;
      failedCount: number;
      movedBytes: number;
    };

export interface AccountSummary {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  headroomBytes: number;
  tsubasaUsedBytes?: number;
  syncState: string;
  isDisabled?: boolean;
  transferStats?: AccountTransferStats;
  poolId?: number;
  canSwitchPool?: boolean;
}

export interface StorageOverview {
  totalAccounts: number;
  totalLimitBytes: number;
  totalUsedBytes: number;
  totalHeadroomBytes: number;
  totalTsubasaUsedBytes?: number;
  systemStorage?: {
    systemFilesCount: number;
    systemBytesTotal: number;
  };
  clusterTransfer?: {
    totalUploadedBytes24h: number;
    totalRemainingUploadBytes24h: number;
    dailyUploadLimitBytes: number;
    rateLimitedAccountsCount: number;
  };
  accounts: AccountSummary[];
}

export interface DiscoveredAccount {
  accountId: string;
  clientId: string;
  authorized: boolean;
  sourceFile: string;
  isDisabled?: boolean;
  mtimeMs?: number;
  poolId?: number;
  canSwitchPool?: boolean;
}

export interface StoredShareLink {
  batchFolderName: string;
  accountId: string;
  accountEmail: string;
  accountDisplayName: string;
  driveFolderId: string;
  webViewLink: string;
  filesCount: number;
  bytesAllocated: number;
}

export interface ShareInspectResponse {
  sourcePoolId: number;
  sharePoolExists: boolean;
  sharePoolId: number | null;
  sharePoolFitsWithoutExpansion: boolean;
  existingSharePoolAccountCount: number;
  existingSharePoolHeadroomBytes: number;
  shortfallBytes: number;
  fitReason: string | null;
  totalBytes: number;
  fileCount: number;
  folderCount: number;
  topLevelItems: Array<{
    kind: 'file' | 'folder';
    id: string;
    name: string;
    sourceVirtualPath: string;
    targetVirtualPath: string;
  }>;
  overCeilingFiles: Array<{
    id: string;
    name: string;
    virtualPath: string;
    sizeBytes: number;
  }>;
  emptyAccounts: EmptyShareAccount[];
}
