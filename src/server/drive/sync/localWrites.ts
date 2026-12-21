import {
  getPendingOutboxDriveIds,
  getPendingOutboxSuppressedFolderPaths,
  observeOutboxEnqueues,
} from '../outbox/queue.js';

export function watchLocalWrites(poolId: number, accountId: string) {
  const pendingOutboxDriveIds = getPendingOutboxDriveIds(accountId);
  const suppressedFolders = getPendingOutboxSuppressedFolderPaths(poolId, accountId);
  const refresh = () => {
    for (const id of getPendingOutboxDriveIds(accountId)) {
      pendingOutboxDriveIds.add(id);
    }
    for (const folder of getPendingOutboxSuppressedFolderPaths(poolId, accountId)) {
      suppressedFolders.add(folder);
    }
  };
  const stop = observeOutboxEnqueues(poolId, accountId, pendingOutboxDriveIds, suppressedFolders);
  return { pendingOutboxDriveIds, suppressedFolders, refresh, stop };
}
