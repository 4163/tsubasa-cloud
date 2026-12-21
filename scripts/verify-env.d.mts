export const RUN_MANIFEST_VERSION: number;

export interface VerifyEnvAccountSummary {
  accountId: string;
  email: string;
  displayName: string;
  rootFolderId: string;
  poolId: number;
}

export interface VerifyEnvRunManifest {
  version: number;
  createdAt: string;
  runDir: string;
  runJsonPath: string;
  homeDir: string;
  userDataDir: string;
  dbPath: string;
  writerLockPath: string;
  oauthsDir: string;
  dbFingerprint: string;
  expectedSchemaVersion: number;
  expectedPoolCount: number;
  pids: {
    daemon: number;
    server: number;
    fakeDrive: number;
  };
  ports: {
    server: number;
    fakeDrive: number;
    control: number;
  };
  urls: {
    server: string;
    fakeDrive: string;
    control: string;
  };
  control: {
    shutdownUrl: string;
    shutdownToken: string;
  };
  env: {
    TSUBASA_HOME: string;
    TSUBASA_ELECTRON_USER_DATA: string;
    TSUBASA_NO_ERROR_DIALOG: string;
    TSUBASA_DEBUG: string;
    TSUBASA_DRIVE_RETRY_SCALE: string;
    TSUBASA_DRIVE_ENDPOINT: string;
  };
  accounts: VerifyEnvAccountSummary[];
}

export type ParsedVerifyEnvArgs =
  | { command: 'daemon'; configPath: string }
  | { command: 'up'; accounts: number; serveStatic: boolean | null; runDir: string | null }
  | { command: 'doctor'; runTarget: string; expectedPools: number | null; cdpPort: number | null }
  | { command: 'down'; runTarget: string };

export interface RunVerifyEnvUpOptions {
  accounts?: number;
  serveStatic?: boolean | null;
  runDir?: string | null;
  timeoutMs?: number;
}

export interface RunVerifyEnvDoctorOptions {
  runTarget: string;
  expectedPools?: number | null;
  cdpPort?: number | null;
}

export interface VerifyEnvDoctorChecks {
  manifestValid: boolean;
  pidsAlive: boolean;
  healthOk: boolean;
  fingerprintMatch: boolean;
  debugStateOk: boolean;
  zeroInFlightReservations: boolean;
  poolCountMatch: boolean;
  fakeDriveOk: boolean;
  cdpOk: boolean | null;
}

export interface VerifyEnvDoctorResult {
  ok: boolean;
  runJsonPath: string;
  checks: VerifyEnvDoctorChecks;
  errors: string[];
}

export interface RunVerifyEnvDownOptions {
  runTarget: string;
  timeoutMs?: number;
}

export interface VerifyEnvDownResult {
  ok: boolean;
  alreadyCleaned: boolean;
  runDir: string;
  stoppedPids: number[];
  removedRunDir: boolean;
  writerLockExists: boolean;
}

export function canonicalizeVerifyPath(targetPath: string): string;
export function computeVerifyDbFingerprint(dbPath: string): string;
export function assertIsolatedRunDir(runDir: string, projectRoot?: string): string;
export function buildIsolatedVerifyEnv(
  runDir: string,
  extra?: Record<string, string | undefined>
): Record<string, string>;
export function parseVerifyEnvArgs(argv: readonly string[]): ParsedVerifyEnvArgs;
export function resolveRunManifestPaths(runTarget: string): {
  runDir: string;
  runJsonPath: string;
};
export function readRunManifest(runTarget: string): {
  manifest: VerifyEnvRunManifest;
  runDir: string;
  runJsonPath: string;
};
export function isPidAlive(pid: number): boolean;
export function hasDaemonWriterLock(serverCore: unknown, daemonPid: number): boolean;
export function runVerifyEnvUp(options?: RunVerifyEnvUpOptions): Promise<VerifyEnvRunManifest>;
export function runVerifyEnvDoctor(
  options: RunVerifyEnvDoctorOptions
): Promise<VerifyEnvDoctorResult>;
export function runVerifyEnvDown(options: RunVerifyEnvDownOptions): Promise<VerifyEnvDownResult>;
