import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { AccountMoveJob } from '../../src/client/types.js';
import type { TsubasaDebugInspector, TsubasaDebugTabLockSnapshot } from '../../src/client/vite-env.js';
import {
  computeDebugIsIdle,
  createDebugInspector,
  installTsubasaDebugHook,
  registerDebugDemoReset,
  resetDebugHookStateForTests,
  updateDebugWorkspaceState,
} from '../../src/client/utils/debugHook.js';
import {
  DEFAULT_SURFACES,
  VIEWPORTS,
  buildCaptureFilename,
  buildCapturePath,
  parseCaptureCliArgs,
} from '../../scripts/capture-frontend-audit.mjs';

function makeMoveJob(status: AccountMoveJob['status'], jobId = 'job-1'): AccountMoveJob {
  return {
    jobId,
    poolId: 1,
    sourceAccountId: 'acc-a',
    sourceAccountName: 'Account A',
    targetAccountId: 'acc-b',
    targetAccountName: 'Account B',
    origin: 'modal',
    rootFolderIds: [],
    folderCount: 0,
    items: [],
    status,
    totalFiles: 3,
    completedFiles: status === 'done' ? 3 : 1,
    failedFiles: status === 'error' ? 1 : 0,
    totalBytes: 1024,
    movedBytes: status === 'done' ? 1024 : 512,
    activePath: status === 'running' ? '/docs/report.pdf' : null,
  };
}

const DEFAULT_TAB_LOCK: TsubasaDebugTabLockSnapshot = {
  status: 'active',
  ownerKind: 'browser',
  authCompleted: null,
  started: true,
  lastSeenAuthSeq: 0,
};

afterEach(() => {
  resetDebugHookStateForTests();
});

describe('debugHook inspector and idle transitions', () => {
  it('computes isIdle strictly from pendingOpsCount, inFlightReads, and running move jobs', () => {
    assert.equal(
      computeDebugIsIdle({
        pendingOpsCount: 0,
        inFlightReads: [],
        accountMoveJobs: [],
      }),
      true
    );

    assert.equal(
      computeDebugIsIdle({
        pendingOpsCount: 1,
        inFlightReads: [],
        accountMoveJobs: [],
      }),
      false
    );

    assert.equal(
      computeDebugIsIdle({
        pendingOpsCount: 0,
        inFlightReads: ['pool:1:files'],
        accountMoveJobs: [],
      }),
      false
    );

    assert.equal(
      computeDebugIsIdle({
        pendingOpsCount: 0,
        inFlightReads: [],
        accountMoveJobs: [{ status: 'running' }],
      }),
      false
    );

    assert.equal(
      computeDebugIsIdle({
        pendingOpsCount: 0,
        inFlightReads: [],
        accountMoveJobs: [{ status: 'done' }, { status: 'partial' }, { status: 'error' }],
      }),
      true
    );
  });

  it('tracks live workspace updates and resets query caches, tab lock, and demo state', async () => {
    let inFlight = ['files:1:/'];
    let cacheResetCalls = 0;
    let tabLockResetCalls = 0;
    let demoResetCalls = 0;

    registerDebugDemoReset(async () => {
      demoResetCalls += 1;
    });

    const host: { __tsubasaDebug?: TsubasaDebugInspector } = {};
    const inspector = installTsubasaDebugHook(host, {
      getInFlightReads: () => [...inFlight],
      resetQueryCaches: () => {
        cacheResetCalls += 1;
        inFlight = [];
      },
      getTabLock: () => ({ ...DEFAULT_TAB_LOCK }),
      resetTabLock: () => {
        tabLockResetCalls += 1;
      },
    });

    assert.equal(host.__tsubasaDebug, inspector);

    updateDebugWorkspaceState(2, [makeMoveJob('running', 'job-run'), makeMoveJob('done', 'job-done')]);
    const busyState = inspector.getState();
    assert.equal(busyState.pendingOpsCount, 2);
    assert.deepEqual(busyState.inFlightReads, ['files:1:/']);
    assert.equal(busyState.accountMoveJobs.length, 2);
    assert.equal(busyState.accountMoveJobs[0]?.jobId, 'job-run');
    assert.equal(busyState.tabLock.status, 'active');
    assert.equal(busyState.isIdle, false);

    await inspector.reset();
    assert.equal(cacheResetCalls, 1);
    assert.equal(tabLockResetCalls, 1);
    assert.equal(demoResetCalls, 1);

    const idleState = inspector.getState();
    assert.equal(idleState.pendingOpsCount, 0);
    assert.deepEqual(idleState.inFlightReads, []);
    assert.deepEqual(idleState.accountMoveJobs, []);
    assert.equal(idleState.isIdle, true);
  });

  it('clamps negative pendingOpsCount to zero and returns detached job snapshots', () => {
    const inspector = createDebugInspector({
      getInFlightReads: () => [],
      resetQueryCaches: () => {},
      getTabLock: () => ({ ...DEFAULT_TAB_LOCK }),
      resetTabLock: () => {},
    });

    updateDebugWorkspaceState(-3, [makeMoveJob('done', 'job-immutable')]);
    const first = inspector.getState();
    assert.equal(first.pendingOpsCount, 0);
    assert.equal(first.isIdle, true);

    first.accountMoveJobs[0].status = 'running';
    const second = inspector.getState();
    assert.equal(second.accountMoveJobs[0]?.status, 'done');
    assert.equal(second.isIdle, true);
  });
});

describe('capture-frontend-audit helpers', () => {
  it('formats filenames and paths matching .agents/frontend-audit/server.mjs contract', () => {
    assert.deepEqual(VIEWPORTS, {
      'desktop-16x9': { width: 1366, height: 768 },
      mobile: { width: 390, height: 844 },
    });

    assert.equal(
      buildCaptureFilename({ state: 'main', breakpoint: 'desktop-16x9', theme: 'light' }),
      'main--desktop-16x9.png'
    );
    assert.equal(
      buildCaptureFilename({ state: 'main', breakpoint: 'desktop-16x9', theme: 'dark' }),
      'main--desktop-16x9--dark.png'
    );
    assert.equal(
      buildCaptureFilename({ state: 'view', breakpoint: 'mobile', theme: 'light' }),
      'view--mobile.png'
    );
    assert.equal(
      buildCaptureFilename({ state: 'view', breakpoint: 'mobile', theme: 'dark' }),
      'view--mobile--dark.png'
    );

    const fullPath = buildCapturePath({
      outDir: '/tmp/audit',
      surface: 'Workspace',
      state: 'main',
      breakpoint: 'desktop-16x9',
      theme: 'dark',
    });
    assert.equal(fullPath, path.join('/tmp/audit', 'Workspace', 'main--desktop-16x9--dark.png'));
  });

  it('parses CLI flags for --url, --out, --dist, and --surfaces', () => {
    const defaults = parseCaptureCliArgs([], '/repo');
    assert.equal(defaults.url, null);
    assert.equal(defaults.outDir, path.resolve('/repo', '.agents/frontend-audit'));
    assert.equal(defaults.distDir, path.resolve('/repo', 'dist/demo'));
    assert.deepEqual(defaults.surfaces, DEFAULT_SURFACES);

    const custom = parseCaptureCliArgs(
      ['--url', 'http://127.0.0.1:4173', '--out', 'tmp/audit', '--surfaces', 'Trash,NewFolder/modal'],
      '/repo'
    );
    assert.equal(custom.url, 'http://127.0.0.1:4173');
    assert.equal(custom.outDir, path.resolve('/repo', 'tmp/audit'));
    assert.deepEqual(custom.surfaces, [
      { name: 'Trash', state: 'view' },
      { name: 'NewFolder', state: 'modal' },
    ]);

    assert.throws(
      () => parseCaptureCliArgs(['--surfaces', 'NonExistent'], '/repo'),
      /No matching surfaces/
    );
  });
});
