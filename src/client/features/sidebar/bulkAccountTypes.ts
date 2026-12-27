import type { AccountItem } from '../../types.js';

export interface BulkAccountActionOutcome {
  succeededIds: string[];
  failedIds: string[];
  keepSelection?: boolean;
}

export interface AccountEvacuationBadge {
  jobId: string;
  status: 'running' | 'paused';
  progressPercent: number | null;
  pauseReason?: string | null;
}

export interface SidebarBulkActionCallbacks {
  operationAnnouncement?: { sequence: number; text: string } | null;
  acknowledgeOperationAnnouncement?: (sequence: number) => void;
  onBulkMovePool?: (
    accounts: AccountItem[],
    hiddenSelectedIds: ReadonlySet<string>,
    onSettled?: (outcome: BulkAccountActionOutcome) => void
  ) => void;
  onBulkDisableAccounts?: (
    accounts: AccountItem[],
    onSettled?: (outcome: BulkAccountActionOutcome) => void
  ) => void;
  onBulkEnableAccounts?: (
    accounts: AccountItem[],
    onSettled?: (outcome: BulkAccountActionOutcome) => void
  ) => void;
  onBulkRemoveAccounts?: (
    accounts: AccountItem[],
    hiddenSelectedIds: ReadonlySet<string>,
    onSettled?: (outcome: BulkAccountActionOutcome) => void
  ) => void;
  isBulkActionPending?: boolean;
  evacuationBadgesByAccountId?: ReadonlyMap<string, AccountEvacuationBadge>;
  onResumeEvacuationJob?: (jobId: string, accountId: string) => void;
  resumingJobIds?: ReadonlySet<string>;
}
