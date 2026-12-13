import type { ChildProcess } from 'node:child_process';

export const PORTABLE_MARKER_NAME: string;
export const PORTABLE_MARKER_CONTENT: string;

export interface TerminateChildTreeOptions {
  signal?: NodeJS.Signals;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

export interface TerminateChildTreeResult {
  killed: boolean;
  timedOut: boolean;
}

export interface SignalTerminationHandlerOptions {
  getActiveChild: () => ChildProcess | null;
  restoreSqlite: () => void | Promise<void>;
  exit?: (code: number) => void;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  logError?: (message: string, err: unknown) => void;
}

export function findRecentZipArtifacts(releaseDir: string, buildStartMs: number): string[];

export function injectPortableMarkerIntoZip(zipPath: string): void;

export function terminateChildTree(
  child: ChildProcess | null | undefined,
  options?: TerminateChildTreeOptions
): Promise<TerminateChildTreeResult>;

export function createSignalTerminationHandler(
  options: SignalTerminationHandlerOptions
): (signal: 'SIGINT' | 'SIGTERM') => Promise<void>;
