import type { DiscrepancyReport } from '../types.js';

export const DEMO_SEED_VERSION = 2;

export type DemoSyncEventType = 'mutated' | 'reset';

export interface DemoSyncEvent {
  type: DemoSyncEventType;
  senderId: string;
  ts: number;
}

export interface DemoMetaRecord {
  key: 'state';
  seedVersion: number;
  nextPoolId: number;
  usedPersonaEmails: string[];
}

export interface DemoPoolRecord {
  id: number;
  name: string;
  slug: string;
  sortOrder: number;
  driveFolderName: string;
  isSharePool: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DemoAccountRecord {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  poolId: number;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  syncState: 'idle' | 'syncing' | 'error';
  isDisabled: boolean;
  authorized: boolean;
  sourceFile: string;
  clientId: string;
  mtimeMs: number;
  rootFolderId: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface DemoFolderRecord {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  parentFolderId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DemoFileRecord {
  id: string;
  poolId: number;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
  hash: string | null;
  accountId: string;
  driveFileId: string;
  folderId: string | null;
  isTrashed: boolean;
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
  contentText?: string;
}

export interface DemoTransferLogRecord {
  id: string;
  accountId: string;
  transferType: 'upload' | 'download';
  byteCount: number;
  timestamp: number;
}

export type DemoDiscrepancyRecord = DiscrepancyReport;

export interface DemoShareLinkRecord {
  id: string;
  poolId: number;
  batchFolderName: string;
  accountId: string;
  driveFolderId: string;
  webViewLink: string;
  filesCount: number;
  bytesAllocated: number;
}

export interface DemoSeedDataset {
  meta: DemoMetaRecord;
  pools: DemoPoolRecord[];
  accounts: DemoAccountRecord[];
  folders: DemoFolderRecord[];
  files: DemoFileRecord[];
  transferLogs: DemoTransferLogRecord[];
  discrepancies: DemoDiscrepancyRecord[];
  shareLinks: DemoShareLinkRecord[];
}

export interface DemoDatabaseState {
  meta: DemoMetaRecord;
  pools: DemoPoolRecord[];
  accounts: DemoAccountRecord[];
  folders: DemoFolderRecord[];
  files: DemoFileRecord[];
  transferLogs: DemoTransferLogRecord[];
  discrepancies: DemoDiscrepancyRecord[];
  shareLinks: DemoShareLinkRecord[];
}
