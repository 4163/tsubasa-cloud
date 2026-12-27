export interface AccountTransferStats {
  accountId: string;
  rollingWindowMs: number;
  uploadedBytes24h: number;
  remainingUploadBytes24h: number;
  dailyUploadLimitBytes: number;
  isUploadRateLimited: boolean;
  downloadedBytes24h: number;
  oldestTransferTimestamp: number | null;
  latestTransferTimestamp: number | null;
  nextResetMs: number | null;
  fullResetMs: number | null;
  nextExpiringBytes: number | null;
  activeTransferCount24h: number;
}

export interface ClusterTransferOverview {
  totalUploadedBytes24h: number;
  totalRemainingUploadBytes24h: number;
  dailyUploadLimitBytes: number;
  rateLimitedAccountsCount: number;
}

export interface AccountPoolMovePlan {
  canMove: boolean;
  blockedReason: string | null;
  fileCount: number;
  trashedFileCount: number;
  totalBytes: number;
}

export interface AccountPoolMovePlanItem extends AccountPoolMovePlan {
  accountId: string;
  fromPoolId: number | null;
}

export interface BatchAccountPoolMovePlan extends AccountPoolMovePlan {
  accounts: AccountPoolMovePlanItem[];
}

export interface VirtualPathLimitViolation {
  virtualPath: string;
  byteLength: number;
  maxBytes: number;
  excessBytes: number;
}

export interface AccountEvacuationPlanTargetSummary {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

export interface AccountEvacuationPlan {
  canProceed: boolean;
  blockedReason: string | null;
  sourceAccountId: string;
  poolId: number;
  totalItems: number;
  totalBytes: number;
  willDisableSource: boolean;
  targetAccountSummary: AccountEvacuationPlanTargetSummary[];
  availableDailyBudgetBytes: number;
  dailyCapPauseExpected: boolean;
  pathLimitViolations: VirtualPathLimitViolation[];
}

export interface AccountStorageSummary {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  poolId: number;
  canSwitchPool: boolean;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  headroomBytes: number;
  tsubasaUsedBytes: number;
  syncState: string;
  isDisabled: boolean;
  transferStats: AccountTransferStats;
}

export interface SystemStorageBreakdown {
  systemFilesCount: number;
  systemBytesTotal: number;
}

export interface PooledStorageOverview {
  poolId: number;
  totalAccounts: number;
  totalLimitBytes: number;
  totalUsedBytes: number;
  totalHeadroomBytes: number;
  totalTsubasaUsedBytes: number;
  systemStorage: SystemStorageBreakdown;
  clusterTransfer?: ClusterTransferOverview;
  accounts: AccountStorageSummary[];
}

export interface EmptyShareAccount {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  currentPoolId: number;
  currentPoolName: string;
  currentPoolIsShare: boolean;
  quotaLimitBytes: number;
  quotaUsedBytes: number;
  usableLimitBytes: number;
  headroomBytes: number;
  syncState: string;
  isDisabled: boolean;
  authorized: boolean;
  transferStats: AccountTransferStats;
}
