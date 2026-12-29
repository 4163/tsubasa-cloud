import type { ChildProcess, StdioOptions } from 'node:child_process';

export const SHUTDOWN_TIMEOUT_MS: number;

export interface RunStartOptions {
  args?: string[];
  projectRoot?: string;
  shutdownTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  exit?: (code: number) => void;
}

export interface RunningStartHandle {
  readonly child: ChildProcess;
  requestGracefulShutdown(signal?: NodeJS.Signals): void;
}

export function findMissingBuildArtifacts(projectRoot?: string): string[];

export function runStart(options?: RunStartOptions): RunningStartHandle | null;
