import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

(globalThis as { __DEMO_MODE__?: boolean }).__DEMO_MODE__ = false;

const {
  canRetryHeartbeat,
  classifyLeaseFailure,
  createAuthCompletedCoordinator,
  createLeaseLifecycle,
  createLeaseWindow,
  getActiveInstanceId,
  leaseResponseStatus,
  resetTabLockForTests,
  shouldTriggerVisibilityHeartbeat,
  subscribeAuthCompleted,
} = await import('../../src/client/hooks/useTabLock.js');

const {
  initChunkedUpload,
  probeChunkedUpload,
  uploadChunkXhr,
  uploadSmallFileXhr,
  pauseServerUploadJob,
} = await import('../../src/client/features/upload/uploadTransport.js');

const {
  clearDiscrepancyCooldownForPool,
  createDiscrepancyScanScheduler,
  DISCREPANCY_SCAN_CONCURRENCY,
  discrepancyCooldownKey,
  drainDiscrepancyErrorResponse,
  isAccountDiscrepancyOnCooldown,
} = await import('../../src/client/shell/useWorkspaceData.js');

type AuthCompletedPayload = Parameters<Parameters<typeof subscribeAuthCompleted>[0]>[0];

function completion(authGeneration: string, seq: number) {
  return { authGeneration, seq, account: 'acc-linked', poolId: 2, conflicts: 0 };
}

describe('Decision 4 useTabLock authCompleted seq deduplication', () => {
  beforeEach(() => {
    resetTabLockForTests();
  });

  afterEach(() => {
    resetTabLockForTests();
  });

  it('snapshots lastSeenAuthSeq from claim without emitting pre-existing auth events', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));

    assert.equal(coordinator.handleClaimResponse(null), 0);
    assert.equal(coordinator.getLastSeenAuthSeq(), 0);
    assert.equal(emitted.length, 0);

    assert.equal(
      coordinator.handleClaimResponse({ seq: 5, account: 'acc-1', poolId: 1, conflicts: 0 }),
      5,
    );
    assert.equal(coordinator.getLastSeenAuthSeq(), 5);
    assert.equal(emitted.length, 0);

    assert.equal(
      coordinator.handleClaimResponse({ seq: 3, account: 'acc-old', poolId: 1, conflicts: 0 }),
      5,
    );
    assert.equal(coordinator.getLastSeenAuthSeq(), 5);

    assert.equal(
      coordinator.handleHeartbeatResponse({ seq: 5, account: 'acc-1', poolId: 1, conflicts: 0 }),
      null,
    );
    assert.equal(emitted.length, 0);

    const next = coordinator.handleHeartbeatResponse({
      seq: 6,
      account: 'acc-2',
      poolId: 2,
      conflicts: 1,
    });
    assert.deepEqual(next, { seq: 6, account: 'acc-2', poolId: 2, conflicts: 1 });
    assert.equal(coordinator.getLastSeenAuthSeq(), 6);
    assert.equal(emitted.length, 1);
  });

  it('delivers monotonic heartbeat authCompleted events once and ignores duplicates or invalid payloads', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));

    assert.equal(coordinator.handleHeartbeatResponse(null), null);
    assert.equal(coordinator.handleHeartbeatResponse({ account: 'missing-seq' }), null);
    assert.equal(coordinator.handleHeartbeatResponse({ seq: 0, account: 'zero-seq' }), null);
    assert.equal(emitted.length, 0);

    coordinator.handleHeartbeatResponse({ seq: 1, account: 'acc-1', poolId: 1, conflicts: 0 });
    coordinator.handleHeartbeatResponse({ seq: 1, account: 'acc-1', poolId: 1, conflicts: 0 });
    coordinator.handleHeartbeatResponse({ seq: 2, account: 'acc-2', poolId: 3, conflicts: 2 });

    assert.deepEqual(emitted, [
      { seq: 1, account: 'acc-1', poolId: 1, conflicts: 0 },
      { seq: 2, account: 'acc-2', poolId: 3, conflicts: 2 },
    ]);
    assert.equal(coordinator.getLastSeenAuthSeq(), 2);
  });

  it('dedupes Electron IPC and heartbeat deliveries in both arrival orders', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));

    const ipcFirst = coordinator.handleIncomingAuthEvent({
      seq: 10,
      account: 'acc-ipc',
      poolId: 1,
      conflicts: 0,
    });
    const heartbeatSecond = coordinator.handleHeartbeatResponse({
      seq: 10,
      account: 'acc-ipc',
      poolId: 1,
      conflicts: 0,
    });
    assert.deepEqual(ipcFirst, { seq: 10, account: 'acc-ipc', poolId: 1, conflicts: 0 });
    assert.equal(heartbeatSecond, null);

    const heartbeatFirst = coordinator.handleHeartbeatResponse({
      seq: 11,
      account: 'acc-hb',
      poolId: 2,
      conflicts: 1,
    });
    const ipcSecond = coordinator.handleIncomingAuthEvent({
      seq: 11,
      account: 'acc-hb',
      poolId: 2,
      conflicts: 1,
    });
    assert.deepEqual(heartbeatFirst, { seq: 11, account: 'acc-hb', poolId: 2, conflicts: 1 });
    assert.equal(ipcSecond, null);

    assert.equal(emitted.length, 2);
    assert.equal(coordinator.getLastSeenAuthSeq(), 11);
  });

  it('triggers immediate heartbeat on visibilitychange only when visible, active, and not unloading', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse({ seq: 11, account: 'acc-prev', poolId: 1, conflicts: 0 });

    let heartbeatTriggers = 0;
    const trigger = () => {
      heartbeatTriggers += 1;
      coordinator.handleHeartbeatResponse({
        seq: 12,
        account: 'acc-visible',
        poolId: 1,
        conflicts: 0,
      });
    };

    assert.equal(
      shouldTriggerVisibilityHeartbeat({ visibilityState: 'hidden', isUnloading: false, status: 'active' }),
      false,
    );
    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'hidden', isUnloading: false, status: 'active' },
        trigger,
      ),
      false,
    );
    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'visible', isUnloading: false, status: 'checking' },
        trigger,
      ),
      false,
    );
    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'visible', isUnloading: false, status: 'blocked' },
        trigger,
      ),
      false,
    );
    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'visible', isUnloading: true, status: 'active' },
        trigger,
      ),
      false,
    );
    assert.equal(heartbeatTriggers, 0);
    assert.equal(emitted.length, 0);

    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'visible', isUnloading: false, status: 'active' },
        trigger,
      ),
      true,
    );
    assert.equal(heartbeatTriggers, 1);
    assert.deepEqual(emitted, [{ seq: 12, account: 'acc-visible', poolId: 1, conflicts: 0 }]);

    assert.equal(
      coordinator.handleVisibilityChange(
        { visibilityState: 'visible', isUnloading: false, status: 'active' },
        trigger,
      ),
      true,
    );
    assert.equal(heartbeatTriggers, 2);
    assert.equal(emitted.length, 1);
  });

  it('delivers legacy untagged broadcasts and IPC without moving the cursor', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse(completion('A', 7), 'A');
    const legacy = { account: 'acc-legacy', poolId: 2, conflicts: 3 };
    coordinator.handleIncomingAuthEvent(legacy);
    coordinator.handleBroadcast(legacy);
    assert.equal(coordinator.getLastSeenAuthSeq(), 7);
    assert.deepEqual(emitted, [legacy, legacy]);
  });

  it('delivers each broadcast once and advances only on matching server or IPC confirmation', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse(completion('A', 7), 'A');
    const first = completion('A', 8);
    const second = completion('A', 9);
    coordinator.handleBroadcast(completion('A', 6));
    coordinator.handleBroadcast(first);
    coordinator.handleBroadcast(second);
    coordinator.handleBroadcast(first);
    assert.deepEqual(emitted, [first, second]);
    assert.equal(coordinator.getLastSeenAuthSeq(), 7);
    coordinator.handleHeartbeatResponse(first, 'A');
    assert.equal(coordinator.getLastSeenAuthSeq(), 8);
    coordinator.handleIncomingAuthEvent(second);
    assert.equal(coordinator.getLastSeenAuthSeq(), 9);
    const third = completion('A', 10);
    coordinator.handleHeartbeatResponse(third, 'A');
    coordinator.handleBroadcast(third);
    coordinator.handleBroadcast(second);
    assert.deepEqual(emitted, [first, second, third]);
  });

  it('never lets a forged broadcast suppress a different server event', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse(null, 'A');
    const forged = completion('A', Number.MAX_SAFE_INTEGER);
    const mismatched = { ...completion('A', 1), poolId: 4 };
    coordinator.handleBroadcast(forged);
    coordinator.handleBroadcast(mismatched);
    assert.equal(coordinator.getLastSeenAuthSeq(), 0);
    coordinator.handleHeartbeatResponse(completion('A', 1), 'A');
    assert.deepEqual(emitted, [forged, mismatched, completion('A', 1)]);
    assert.equal(coordinator.getLastSeenAuthSeq(), 1);
  });

  it('accepts a lower sequence after restart and rejects late events from retired generations', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse(completion('A', 7), 'A');
    coordinator.handleHeartbeatResponse(completion('B', 1), 'B');
    coordinator.handleIncomingAuthEvent(completion('A', 8));
    coordinator.handleBroadcast(completion('A', 9));
    coordinator.handleHeartbeatResponse(completion('A', 10), 'A');
    assert.equal(coordinator.getLastSeenAuthSeq(), 1);
    coordinator.handleHeartbeatResponse(null, 'C');
    assert.equal(coordinator.getLastSeenAuthSeq(), 0);
    coordinator.handleHeartbeatResponse(completion('C', 1), 'C');
    coordinator.handleBroadcast(completion('D', 1));
    coordinator.handleIncomingAuthEvent(completion('D', 1));
    coordinator.handleHeartbeatResponse(completion('D', 1), 'D');
    assert.deepEqual(emitted, [completion('B', 1), completion('C', 1), completion('D', 1)]);
  });

  it('silently baselines the first valid heartbeat after a failed or malformed claim', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleClaimResponse(undefined);
    coordinator.handleHeartbeatResponse(undefined, 'A');
    coordinator.handleHeartbeatResponse({ seq: 1, authGeneration: 'A' }, 'A');
    coordinator.handleHeartbeatResponse(null, '');
    coordinator.handleHeartbeatResponse(completion('B', 1), 'A');
    coordinator.handleHeartbeatResponse(completion('A', 7), 'A');
    assert.deepEqual(emitted, []);
    assert.equal(coordinator.getLastSeenAuthSeq(), 7);
    coordinator.handleHeartbeatResponse(completion('A', 8), 'A');
    assert.deepEqual(emitted, [completion('A', 8)]);
  });

  it('keeps pushes immediate during fallback and accepts an explicit null baseline', () => {
    const emitted: AuthCompletedPayload[] = [];
    const coordinator = createAuthCompletedCoordinator((payload) => emitted.push(payload));
    coordinator.handleBroadcast(completion('A', 1));
    assert.deepEqual(emitted, [completion('A', 1)]);
    coordinator.handleHeartbeatResponse(null, 'A');
    coordinator.handleHeartbeatResponse(completion('A', 1), 'A');
    coordinator.handleHeartbeatResponse(completion('A', 2), 'A');
    assert.deepEqual(emitted, [completion('A', 1), completion('A', 2)]);
  });

  it('skips hidden startup, releases on hide and rejects stale claims and heartbeats after reclaim', async () => {
    const events: string[] = [];
    const lifecycle = createLeaseLifecycle(() => events.push('claim'), () => events.push('hidden'));
    lifecycle.setVisible(false);
    assert.equal(lifecycle.hidden, true);
    assert.deepEqual(events, ['hidden']);
    lifecycle.setVisible(true);
    lifecycle.setVisible(true);
    const old = lifecycle.begin();
    const staleResponse = Promise.resolve().then(() => lifecycle.isCurrent(old));
    assert.equal(lifecycle.isCurrent(old), true);
    lifecycle.setVisible(false);
    lifecycle.setVisible(false);
    assert.equal(lifecycle.isCurrent(old), false);
    lifecycle.setVisible(true);
    const current = lifecycle.begin();
    assert.equal(await staleResponse, false);
    assert.equal(lifecycle.isCurrent(current), true);
    lifecycle.invalidate();
    assert.equal(lifecycle.isCurrent(current), false);
    assert.deepEqual(events, ['hidden', 'claim', 'hidden', 'claim']);
  });

  it('keeps a persisted page hidden until its fresh claim succeeds', async () => {
    const statuses: string[] = [];
    let attempt = 0;
    const lifecycle = createLeaseLifecycle(
      () => { attempt = lifecycle.begin(); },
      (status) => statuses.push(status),
    );
    const respond = (request: number, granted: boolean) => {
      if (lifecycle.isCurrent(request)) statuses.push(leaseResponseStatus(200, granted));
    };

    lifecycle.setVisible(true);
    respond(attempt, true);
    const original = attempt;
    lifecycle.pageHide();
    assert.deepEqual(statuses, ['active', 'hidden']);
    lifecycle.setVisible(true);
    lifecycle.pageShow(false);
    assert.equal(attempt, original);
    lifecycle.pageShow(true);
    assert.notEqual(attempt, original);
    respond(original, true);
    const restored = attempt;
    const pending = Promise.resolve().then(() => respond(restored, true));
    assert.deepEqual(statuses, ['active', 'hidden']);
    await pending;
    assert.deepEqual(statuses, ['active', 'hidden', 'active']);

    lifecycle.pageHide();
    lifecycle.pageShow(true);
    respond(attempt, false);
    assert.deepEqual(statuses.slice(-2), ['hidden', 'unavailable']);
  });

  it('refuses upload attempts without a live owner before opening a request', async () => {
    const file = new File(['data'], 'document.txt');
    const callbacks = {
      onProgress: () => assert.fail('Unexpected upload progress'),
      onRegisterXhr: () => assert.fail('Unexpected XHR registration'),
    };
    const expected = { code: 'INSTANCE_NOT_ACTIVE', retryable: false };
    for (const instanceId of [null, '', 'previous-owner']) {
      const params = { instanceId, file, virtualPath: '/document.txt', poolId: 1, conflictMode: 'reject' } as const;
      await assert.rejects(initChunkedUpload(params), expected);
      const outcomes = [
        await uploadSmallFileXhr({ ...params, ...callbacks }),
        await probeChunkedUpload({ instanceId, jobId: 'job', sizeBytes: file.size, mtimeMs: file.lastModified }),
        await uploadChunkXhr({
          ...callbacks, instanceId, jobId: 'job', chunkBlob: file,
          start: 0, end: file.size - 1, total: file.size, mimeType: 'text/plain',
        }),
      ];
      for (const result of outcomes) {
        assert.equal(result.outcome, 'error');
        assert.deepEqual({ code: result.code, retryable: result.retryable }, expected);
      }
    }
    assert.deepEqual(await pauseServerUploadJob('job', 'previous-owner'), { outcome: 'not_active' });
  });

  it('requires an affirmative server lease and distinguishes pairing, conflicts, and outages', () => {
    assert.equal(getActiveInstanceId(), null);
    assert.equal(leaseResponseStatus(200, true), 'active');
    for (const grant of [false, null, undefined, 'true', 1]) {
      assert.equal(leaseResponseStatus(200, grant), 'unavailable');
    }
    assert.equal(leaseResponseStatus(401, true), 'pairing');
    assert.equal(leaseResponseStatus(409, true), 'blocked');
    for (const status of [0, 204, 403, 429, 500, 503]) {
      assert.equal(leaseResponseStatus(status, true), 'unavailable');
    }
  });
});

describe('Workspace lease recovery', () => {
  it('only retries timeouts, transport failures and 5xx while active', () => {
    const cases = [
      [classifyLeaseFailure(null, undefined, new DOMException('', 'TimeoutError')), 'timeout', null],
      [classifyLeaseFailure(200, undefined, new DOMException('', 'AbortError'), true), 'timeout', 200],
      [classifyLeaseFailure(null, undefined, new TypeError('fetch failed')), 'network', null],
      [classifyLeaseFailure(200, undefined, new TypeError('stream reset')), 'network', 200],
      [classifyLeaseFailure(500), 'http_5xx', 500],
      [classifyLeaseFailure(503, undefined, new SyntaxError()), 'http_5xx', 503],
    ] as const;
    for (const [failure, category, status] of cases) {
      assert.deepEqual(failure, { category, status });
      assert.equal(canRetryHeartbeat(failure), true);
    }
  });

  it('does not mask definitive statuses, false grants, or malformed JSON', () => {
    const cases = [
      [classifyLeaseFailure(401, undefined, new TypeError(), true), 'pairing'],
      [classifyLeaseFailure(409, undefined, new SyntaxError()), 'conflict'],
      [classifyLeaseFailure(403, 'INVALID_ELECTRON_PROOF'), 'invalid_proof'],
      [classifyLeaseFailure(403, 'LAN_ACCESS_DISABLED'), 'unexpected_response'],
      [classifyLeaseFailure(429), 'unexpected_response'],
      [classifyLeaseFailure(200), 'unexpected_response'],
      [classifyLeaseFailure(200, undefined, new SyntaxError()), 'unexpected_response'],
    ] as const;
    for (const [failure, category] of cases) {
      assert.equal(failure.category, category);
      assert.equal(canRetryHeartbeat(failure), false);
    }
  });

  it('bounds successive heartbeat attempts by the successful send time and resets only on confirmation', () => {
    const lease = createLeaseWindow();
    assert.equal(lease.requestTimeout(1_000), 0);
    assert.equal(lease.confirm(1_000, 4_000), true);
    assert.equal(lease.remaining(4_000), 12_000);
    assert.equal(lease.requestTimeout(6_000), 4_000);
    assert.equal(lease.requestTimeout(11_000), 4_000);
    assert.equal(lease.requestTimeout(15_000), 1_000);
    assert.equal(lease.requestTimeout(15_999), 1);
    assert.equal(lease.confirm(15_000, 15_999), true);
    assert.equal(lease.remaining(16_000), 14_000);
    assert.equal(lease.requestTimeout(16_000), 4_000);
    lease.clear();
    assert.equal(lease.remaining(16_000), 0);
  });

  it('rejects late successes at expiry and after sleep until a fresh claim', () => {
    const lease = createLeaseWindow();
    assert.equal(lease.confirm(1_000, 16_000), false);
    assert.equal(lease.confirm(1_000, 1_100), true);
    assert.equal(lease.requestTimeout(16_000), 0);
    assert.equal(lease.confirm(14_000, 16_000), false);
    assert.equal(lease.confirm(15_000, 61_000), false);
    assert.equal(lease.remaining(61_000), 0);
    lease.clear();
    assert.equal(lease.confirm(61_000, 61_500), true);
    assert.equal(lease.remaining(61_500), 14_500);
  });

  it('coalesces reclaim triggers from lock acquisition through claim and invalidates hidden attempts', () => {
    const attempts: number[] = [];
    const lifecycle = createLeaseLifecycle(() => { attempts.push(lifecycle.begin()); }, () => {});
    lifecycle.setVisible(true);
    lifecycle.tryAcquire();
    assert.equal(attempts.length, 1);
    lifecycle.invalidate();
    lifecycle.tryAcquire();
    lifecycle.tryAcquire();
    lifecycle.tryAcquire();
    assert.equal(attempts.length, 2);
    assert.equal(lifecycle.isCurrent(attempts[0]), false);
    assert.equal(lifecycle.isCurrent(attempts[1]), true);
    lifecycle.setVisible(false);
    lifecycle.tryAcquire();
    assert.equal(lifecycle.isCurrent(attempts[1]), false);
    lifecycle.pageHide();
    lifecycle.tryAcquire();
    assert.equal(attempts.length, 2);
    lifecycle.pageShow(true);
    lifecycle.tryAcquire();
    assert.equal(attempts.length, 3);
    assert.equal(lifecycle.isCurrent(attempts[2]), true);
  });
});

describe('createDiscrepancyScanScheduler', () => {
  it('caps concurrent scans at DISCREPANCY_SCAN_CONCURRENCY and visits every account once', async () => {
    assert.equal(DISCREPANCY_SCAN_CONCURRENCY, 2);
    const accountIds = Array.from({ length: 12 }, (_, index) => `acc-${index + 1}`);
    const cooldownMap = new Map<string, number>();
    const nowMs = 50_000;
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => nowMs,
    });
    const visited: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];

    const runPromise = scheduler.enqueue(5, accountIds, {
      isCurrent: () => true,
      scanAccount: async (accountId) => {
        visited.push(accountId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return true;
        } finally {
          inFlight -= 1;
        }
      },
    });

    while (visited.length < accountIds.length || resolvers.length > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(inFlight <= DISCREPANCY_SCAN_CONCURRENCY);
      const nextResolve = resolvers.shift();
      if (nextResolve) {
        nextResolve();
      }
    }

    await runPromise;
    assert.equal(maxInFlight, 2);
    assert.equal(visited.length, accountIds.length);
    assert.equal(new Set(visited).size, accountIds.length);
    for (const accountId of accountIds) {
      assert.equal(cooldownMap.get(discrepancyCooldownKey(5, accountId)), nowMs);
    }
  });

  it('keeps the pool scan running, prioritizes a forced single-account refresh, and resolves it independently', async () => {
    const accountIds = Array.from({ length: 6 }, (_, index) => `acc-${index + 1}`);
    const cooldownMap = new Map<string, number>();
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => 20_000,
    });
    const launchOrder: Array<{ accountId: string; force: boolean }> = [];
    const resolvers = new Map<string, () => void>();
    let inFlight = 0;
    let maxInFlight = 0;
    let poolResolved = false;
    let forcedResolved = false;

    const scanAccount = async (accountId: string, force: boolean, signal: AbortSignal) => {
      assert.equal(signal.aborted, false);
      launchOrder.push({ accountId, force });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise<void>((resolve) => {
          resolvers.set(`${accountId}:${force ? '1' : '0'}`, resolve);
        });
        return true;
      } finally {
        inFlight -= 1;
      }
    };

    const poolPromise = scheduler
      .enqueue(5, accountIds, { force: false, isCurrent: () => true, scanAccount })
      .then(() => {
        poolResolved = true;
      });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launchOrder, [
      { accountId: 'acc-1', force: false },
      { accountId: 'acc-2', force: false },
    ]);

    const forcedPromise = scheduler
      .enqueue(5, ['acc-6'], { force: true, isCurrent: () => true, scanAccount })
      .then(() => {
        forcedResolved = true;
      });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(maxInFlight, 2);
    assert.equal(launchOrder.length, 2);

    resolvers.get('acc-1:0')!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launchOrder[2], { accountId: 'acc-6', force: true });
    assert.equal(maxInFlight, 2);

    resolvers.get('acc-6:1')!();
    await forcedPromise;
    assert.equal(forcedResolved, true);
    assert.equal(poolResolved, false);

    while (poolResolved === false) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const next = resolvers.entries().next().value;
      if (next) {
        resolvers.delete(next[0]);
        next[1]();
      }
    }

    await poolPromise;
    assert.equal(maxInFlight, 2);
    assert.equal(launchOrder.length, accountIds.length);
    for (const accountId of accountIds) {
      assert.equal(cooldownMap.has(discrepancyCooldownKey(5, accountId)), true);
    }
  });

  it('reruns a currently in-flight account when force-refreshed without exceeding concurrency or stamping the stale attempt', async () => {
    const cooldownMap = new Map<string, number>();
    let nowMs = 30_000;
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => nowMs,
    });
    const launches: Array<{ accountId: string; force: boolean }> = [];
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const scanAccount = async (accountId: string, force: boolean) => {
      launches.push({ accountId, force });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return true;
      } finally {
        inFlight -= 1;
      }
    };

    const initialPromise = scheduler.enqueue(5, ['acc-1', 'acc-2'], {
      force: false,
      isCurrent: () => true,
      scanAccount,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launches, [
      { accountId: 'acc-1', force: false },
      { accountId: 'acc-2', force: false },
    ]);

    let forcedDone = false;
    const forcedPromise = scheduler
      .enqueue(5, ['acc-1'], { force: true, isCurrent: () => true, scanAccount })
      .then(() => {
        forcedDone = true;
      });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(maxInFlight, 2);

    resolvers.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(forcedDone, false);
    assert.equal(cooldownMap.has(discrepancyCooldownKey(5, 'acc-1')), false);
    assert.deepEqual(launches[2], { accountId: 'acc-1', force: true });

    nowMs = 35_000;
    resolvers.shift()!();
    resolvers.shift()!();
    await Promise.all([initialPromise, forcedPromise]);

    assert.equal(maxInFlight, 2);
    assert.equal(forcedDone, true);
    assert.equal(cooldownMap.get(discrepancyCooldownKey(5, 'acc-1')), 35_000);
    assert.equal(cooldownMap.get(discrepancyCooldownKey(5, 'acc-2')), 35_000);
  });

  it('stamps only succeeded accounts so a retry runs only transient failures', async () => {
    const accountIds = ['acc-1', 'acc-2', 'acc-3', 'acc-4'];
    const cooldownMap = new Map<string, number>();
    let nowMs = 100_000;
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => nowMs,
    });
    const firstVisits: string[] = [];

    await scheduler.enqueue(5, accountIds, {
      force: false,
      isCurrent: () => true,
      scanAccount: async (accountId) => {
        firstVisits.push(accountId);
        if (accountId === 'acc-2') return false;
        if (accountId === 'acc-3') throw new Error('transient network failure');
        return true;
      },
    });

    assert.equal(firstVisits.length, 4);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-1', false, 105_000), true);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-2', false, 105_000), false);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-3', false, 105_000), false);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-4', false, 105_000), true);

    nowMs = 105_000;
    const retryVisits: string[] = [];
    await scheduler.enqueue(5, accountIds, {
      force: false,
      isCurrent: () => true,
      scanAccount: async (accountId) => {
        retryVisits.push(accountId);
        return true;
      },
    });

    assert.deepEqual(retryVisits, ['acc-2', 'acc-3']);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-2', false, 106_000), true);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-3', false, 106_000), true);
  });

  it('coalesces staggered duplicate non-forced calls with zero extra requests and max concurrency 2', async () => {
    const accountIds = Array.from({ length: 8 }, (_, index) => `acc-${index + 1}`);
    const cooldownMap = new Map<string, number>();
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => 10_000,
    });
    const launched: string[] = [];
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const scanAccount = async (accountId: string) => {
      launched.push(accountId);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return true;
      } finally {
        inFlight -= 1;
      }
    };

    const run1 = scheduler.enqueue(5, accountIds, { force: false, isCurrent: () => true, scanAccount });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launched, ['acc-1', 'acc-2']);

    resolvers.shift()!();
    resolvers.shift()!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launched, ['acc-1', 'acc-2', 'acc-3', 'acc-4']);

    const run2 = scheduler.enqueue(5, accountIds, { force: false, isCurrent: () => true, scanAccount });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(launched, ['acc-1', 'acc-2', 'acc-3', 'acc-4']);
    assert.equal(maxInFlight, 2);

    while (launched.length < accountIds.length || resolvers.length > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(inFlight <= DISCREPANCY_SCAN_CONCURRENCY);
      const next = resolvers.shift();
      if (next) next();
    }

    await Promise.all([run1, run2]);
    assert.equal(maxInFlight, 2);
    assert.equal(launched.length, accountIds.length);
    assert.equal(new Set(launched).size, accountIds.length);
  });

  it('aborts queued accounts on pool switch without stamping unfinished accounts and lets return scan remaining', async () => {
    const accountIds = Array.from({ length: 6 }, (_, index) => `acc-${index + 1}`);
    const cooldownMap = new Map<string, number>();
    let nowMs = 10_000;
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => nowMs,
    });
    const activeSignals: AbortSignal[] = [];
    const started1: string[] = [];
    const resolvers1: Array<() => void> = [];

    const firstRun = scheduler.enqueue(5, accountIds, {
      force: false,
      isCurrent: () => true,
      scanAccount: async (accountId, _force, signal) => {
        started1.push(accountId);
        activeSignals.push(signal);
        await new Promise<void>((resolve) => {
          resolvers1.push(resolve);
        });
        return true;
      },
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started1, ['acc-1', 'acc-2']);
    assert.equal(activeSignals.every((sig) => !sig.aborted), true);

    scheduler.abortPool(5);
    assert.equal(activeSignals.every((sig) => sig.aborted), true);
    for (const resolve of resolvers1) {
      resolve();
    }
    const firstCompleted = await firstRun;
    assert.equal(firstCompleted, false);

    assert.deepEqual(started1, ['acc-1', 'acc-2']);
    assert.equal(cooldownMap.size, 0);

    nowMs = 15_000;
    const started2: string[] = [];
    const secondCompleted = await scheduler.enqueue(5, accountIds, {
      force: false,
      isCurrent: () => true,
      scanAccount: async (accountId) => {
        started2.push(accountId);
        return true;
      },
    });

    assert.equal(secondCompleted, true);
    assert.deepEqual(started2, accountIds);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-1', false, 74_999), true);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-1', false, 75_000), false);
    assert.equal(isAccountDiscrepancyOnCooldown(cooldownMap, 5, 'acc-1', true, 20_000), false);

    clearDiscrepancyCooldownForPool(cooldownMap, 5);
    assert.equal(cooldownMap.size, 0);
  });

  it('awaits draining non-ok response body before releasing the worker slot', async () => {
    let drained = false;
    let releaseBody!: () => void;
    const res = {
      arrayBuffer: () =>
        new Promise<ArrayBuffer>((resolve) => {
          releaseBody = () => {
            drained = true;
            resolve(new ArrayBuffer(0));
          };
        }),
    };

    let drainResolved = false;
    const drainPromise = drainDiscrepancyErrorResponse(res).then((result) => {
      drainResolved = true;
      return result;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(drained, false);
    assert.equal(drainResolved, false);

    releaseBody();
    const result = await drainPromise;
    assert.equal(drained, true);
    assert.equal(drainResolved, true);
    assert.equal(result, null);

    let textDrained = false;
    const textResult = await drainDiscrepancyErrorResponse({
      text: async () => {
        textDrained = true;
        return 'internal error';
      },
    });
    assert.equal(textDrained, true);
    assert.equal(textResult, null);

    const failedDrainResult = await drainDiscrepancyErrorResponse({
      arrayBuffer: async () => {
        throw new Error('stream closed');
      },
    });
    assert.equal(failedDrainResult, null);
  });

  it('returns false when a caller awaited scan is cancelled or becomes non-current mid-flight', async () => {
    const cooldownMap = new Map<string, number>();
    const scheduler = createDiscrepancyScanScheduler({
      cooldownMap,
      now: () => 50_000,
    });
    let current = true;
    let releaseScan!: () => void;

    const scanPromise = scheduler.enqueue(1, ['acc-1'], {
      force: true,
      isCurrent: () => current,
      scanAccount: async () => {
        await new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        return true;
      },
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    current = false;
    releaseScan();

    const completed = await scanPromise;
    assert.equal(completed, false);
    assert.equal(cooldownMap.size, 0);
  });
});
