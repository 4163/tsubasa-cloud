export interface ExternalFileDiscrepancy {
  driveFileId: string;
  name: string;
  virtualPath: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  discrepancyType: 'unindexed' | 'modified' | 'over_ceiling';
}

export type ConflictSource = 'indexed' | 'unindexed';

export interface PathConflictDiscrepancy {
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
  conflictSource: ConflictSource;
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

export interface MissingFileDiscrepancy {
  fileId: string;
  driveFileId: string;
  virtualPath: string;
  accountId: string;
}

export interface DiscrepancyReport {
  accountId: string;
  poolFolderName: string;
  scannedFiles: number;
  conflicts: PathConflictDiscrepancy[];
  unindexed: ExternalFileDiscrepancy[];
  modified: ExternalFileDiscrepancy[];
  overCeiling: ExternalFileDiscrepancy[];
  missingRemote: MissingFileDiscrepancy[];
}

export interface PreScannedExternalFile {
  name?: string;
  sizeBytes?: number;
  mimeType?: string;
  hash?: string | null;
}

export interface AppPropertyStamp {
  driveFileId: string;
  fileId: string;
}

export interface CommitIndexedFileParams {
  poolId: number;
  accountId: string;
  driveFileId: string;
  virtualPath: string;
  fileName?: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  preferredFileId?: string;
  resolvedFileId?: string;
  trashSuffix?: string;
  ensuredFolders?: Set<string>;
  markPendingDriveSync?: boolean;
  replacedActiveFile?: { id: string; accountId: string; driveFileId: string; virtualPath?: string } | null;
}
