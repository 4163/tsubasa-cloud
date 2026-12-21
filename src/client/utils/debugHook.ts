import type { AccountMoveJob } from '../types.js';
import type {
  TsubasaDebugInspector,
  TsubasaDebugMoveJobSnapshot,
  TsubasaDebugState,
  TsubasaDebugTabLockSnapshot,
} from '../vite-env.js';

export interface DebugHookDependencies {
  getInFlightReads: () => string[];
  resetQueryCaches: () => void;
  getTabLock: () => TsubasaDebugTabLockSnapshot;
  resetTabLock: () => void;
  resetDemo?: () => Promise<void>;
}

let workspacePendingOpsCount = 0;
let workspaceAccountMoveJobs: TsubasaDebugMoveJobSnapshot[] = [];
let registeredDemoReset: (() => Promise<void>) | null = null;

export function toDebugMoveJobSnapshots(
  jobs: readonly AccountMoveJob[]
): TsubasaDebugMoveJobSnapshot[] {
  return jobs.map((job) => ({
    jobId: job.jobId,
    poolId: job.poolId,
    status: job.status,
    totalFiles: job.totalFiles,
    completedFiles: job.completedFiles,
    failedFiles: job.failedFiles,
  }));
}

export function updateDebugWorkspaceState(
  pendingOpsCount: number,
  accountMoveJobs: readonly AccountMoveJob[]
): void {
  workspacePendingOpsCount = Math.max(0, pendingOpsCount);
  workspaceAccountMoveJobs = toDebugMoveJobSnapshots(accountMoveJobs);
}

export function registerDebugDemoReset(resetFn: (() => Promise<void>) | null): void {
  registeredDemoReset = resetFn;
}

export function computeDebugIsIdle(state: {
  pendingOpsCount: number;
  inFlightReads: readonly string[];
  accountMoveJobs: readonly Pick<TsubasaDebugMoveJobSnapshot, 'status'>[];
}): boolean {
  const activeMoveJobs = state.accountMoveJobs.filter((job) => job.status === 'running').length;
  return state.pendingOpsCount === 0 && state.inFlightReads.length === 0 && activeMoveJobs === 0;
}

export function createDebugInspector(deps: DebugHookDependencies): TsubasaDebugInspector {
  return {
    getState(): TsubasaDebugState {
      const inFlightReads = deps.getInFlightReads();
      const accountMoveJobs = workspaceAccountMoveJobs.map((job) => ({ ...job }));
      const pendingOpsCount = workspacePendingOpsCount;
      const tabLock = deps.getTabLock();
      const isIdle = computeDebugIsIdle({
        pendingOpsCount,
        inFlightReads,
        accountMoveJobs,
      });

      return {
        pendingOpsCount,
        inFlightReads,
        accountMoveJobs,
        tabLock,
        isIdle,
      };
    },
    async reset(): Promise<void> {
      deps.resetQueryCaches();
      deps.resetTabLock();
      workspacePendingOpsCount = 0;
      workspaceAccountMoveJobs = [];
      const demoReset = deps.resetDemo ?? registeredDemoReset;
      if (demoReset) {
        await demoReset();
      }
    },
  };
}

export function installTsubasaDebugHook(
  target: { __tsubasaDebug?: TsubasaDebugInspector },
  deps: DebugHookDependencies
): TsubasaDebugInspector {
  const inspector = createDebugInspector(deps);
  target.__tsubasaDebug = inspector;
  return inspector;
}

export function resetDebugHookStateForTests(): void {
  workspacePendingOpsCount = 0;
  workspaceAccountMoveJobs = [];
  registeredDemoReset = null;
}
