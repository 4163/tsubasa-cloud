import type { DemoTransferLogRecord } from '../schema.js';
import { getAllRecords, loadDemoState } from '../db.js';
import {
  planDemoUploadBatchWithConflicts,
  selectDemoPlacementForFile,
  type DemoUploadPlacementRequestItem,
} from '../placement.js';
import {
  buildEmptyTransferStats,
  buildPooledStorageOverview,
  computeTransferStatsByAccount,
} from '../quota.js';

export async function handleStorageOverview(poolId: number) {
  const state = await loadDemoState();
  return buildPooledStorageOverview(poolId, state.accounts, state.files, state.transferLogs, Date.now());
}

export async function handleAccountTransferStats(accountId: string) {
  const logs = await getAllRecords<DemoTransferLogRecord>('transferLogs');
  const map = computeTransferStatsByAccount([accountId], logs, Date.now());
  return map.get(accountId) ?? buildEmptyTransferStats(accountId);
}

export async function handlePlacementFile(input: {
  virtualPath: string;
  sizeBytes: number;
  poolId?: number;
}) {
  const state = await loadDemoState();
  const poolId = input.poolId ?? 1;
  return selectDemoPlacementForFile(
    { virtualPath: input.virtualPath, sizeBytes: input.sizeBytes },
    poolId,
    state.accounts,
    state.files,
    state.transferLogs,
    Date.now()
  );
}

export async function handlePlacementBatch(input: {
  items: DemoUploadPlacementRequestItem[];
  poolId?: number;
}) {
  const state = await loadDemoState();
  const poolId = input.poolId ?? 1;
  return planDemoUploadBatchWithConflicts(
    input.items,
    poolId,
    state.accounts,
    state.files,
    state.transferLogs,
    Date.now()
  );
}
