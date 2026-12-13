import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

(globalThis as { __DEMO_MODE__?: boolean }).__DEMO_MODE__ = false;

const {
  acceptAuthCompleted,
  createAuthCompletedCoordinator,
  createAuthSeqTracker,
  getTabLockDebugState,
  parseLastAuthCompleted,
  resetTabLockForTests,
  shouldTriggerVisibilityHeartbeat,
  snapshotAuthSeq,
  subscribeAuthCompleted,
} = await import('../../src/client/utils/useTabLock.js');

type AuthCompletedPayload = Parameters<Parameters<typeof subscribeAuthCompleted>[0]>[0];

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

  it('emits untagged IPC payloads without breaking monotonic seq tracking', () => {
    const tracker = createAuthSeqTracker(7);
    assert.equal(snapshotAuthSeq(tracker, parseLastAuthCompleted({ seq: 7, account: 'a' })), 7);

    const untagged = acceptAuthCompleted(tracker, {
      account: 'acc-legacy',
      poolId: 2,
      conflicts: 3,
    });
    assert.deepEqual(untagged, { account: 'acc-legacy', poolId: 2, conflicts: 3 });
    assert.equal(tracker.lastSeenAuthSeq, 7);

    assert.equal(
      acceptAuthCompleted(tracker, { seq: 7, account: 'acc-stale', poolId: 2, conflicts: 0 }),
      null,
    );
    assert.deepEqual(
      acceptAuthCompleted(tracker, { seq: 8, account: 'acc-next', poolId: 2, conflicts: 0 }),
      { seq: 8, account: 'acc-next', poolId: 2, conflicts: 0 },
    );
    assert.equal(tracker.lastSeenAuthSeq, 8);
  });

  it('exposes clean getTabLockDebugState and resetTabLockForTests behavior', () => {
    const initial = getTabLockDebugState();
    assert.deepEqual(initial, {
      status: 'checking',
      ownerKind: 'browser',
      authCompleted: null,
      started: false,
      lastSeenAuthSeq: 0,
    });

    const unsubscribe = subscribeAuthCompleted(() => {});
    unsubscribe();
    resetTabLockForTests();

    assert.deepEqual(getTabLockDebugState(), {
      status: 'checking',
      ownerKind: 'browser',
      authCompleted: null,
      started: false,
      lastSeenAuthSeq: 0,
    });
  });
});
