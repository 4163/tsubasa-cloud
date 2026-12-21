import type { SpawnSyncOptions } from 'node:child_process';

export const BACKDROP_FILE: string;
export const CHROME_SOURCE_FILES: readonly string[];

export interface SyncDemoCliOptions {
  check: boolean;
}

export interface DemoFileDigestMismatch {
  path: string;
  sourceSha256: string;
  targetSha256: string;
}

export interface DemoSyncCheckResult {
  ok: boolean;
  sourceDir: string;
  targetDir: string;
  fileCount: number;
  missingInTarget: string[];
  extraInTarget: string[];
  mismatchedFiles: DemoFileDigestMismatch[];
  errors: string[];
}

export interface RunSyncDemoCheckOptions {
  sourceDir?: string;
  targetDir?: string;
}

export interface WarnOnBackdropDriftOptions {
  repoRoot?: string;
  warn?: (message: string) => void;
}

export interface SyncDemoSpawnResult {
  status: number | null;
  error?: Error;
}

export interface SyncDemoMainOptions {
  spawnSync?: (
    command: string,
    args: readonly string[],
    options: SpawnSyncOptions
  ) => SyncDemoSpawnResult;
  error?: (message: string) => void;
}

export function parseSyncDemoArgs(argv: readonly string[]): SyncDemoCliOptions;

export function collectDirectoryDigests(dirPath: string): Map<string, string>;

export function compareDemoDirectories(
  sourceDir: string,
  targetDir: string
): DemoSyncCheckResult;

export function runSyncDemoCheck(options?: RunSyncDemoCheckOptions): DemoSyncCheckResult;

export function replaceInPlace(sourceDir: string, destinationDir: string): void;

export function syncBuiltDemoDir(sourceDir?: string, targetDir?: string): void;

export function warnOnBackdropDrift(options?: WarnOnBackdropDriftOptions): string | null;

export function main(argv?: readonly string[], options?: SyncDemoMainOptions): number;
