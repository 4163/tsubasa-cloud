const accountSyncChains = new Map<string, Promise<unknown>>();

export function runWithAccountSyncLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const previous = accountSyncChains.get(accountId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  accountSyncChains.set(accountId, tail);
  tail.finally(() => {
    if (accountSyncChains.get(accountId) === tail) {
      accountSyncChains.delete(accountId);
    }
  });
  return next;
}

export function getActiveSyncLockAccounts(): string[] {
  return Array.from(accountSyncChains.keys());
}

export function resetAccountSyncLocksForTests(): void {
  accountSyncChains.clear();
}
