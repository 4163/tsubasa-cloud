export const FOLDER_VIEWERS_PATH = '/api/share/folder-viewers';
export const FOLDER_EDITORS_PATH = '/api/share/folder-editors';
export const EDITOR_PLAN_REQUIRED = 'Preview Editor access with --dry-run and supply its planKey as expectedPlanKey.';
export type FolderGrantRole = 'reader' | 'writer';

export function isFolderGrantPath(path: string): boolean {
  return path === FOLDER_VIEWERS_PATH || path === FOLDER_EDITORS_PATH;
}

interface ViewerSelection<T> {
  serviceAccountEmail: string;
  targets: T[];
  expectedPlanKey?: string;
}

export interface ViewerTarget {
  poolId: number;
  accountId?: string;
  path: string;
}

export interface ViewerRequest extends ViewerSelection<ViewerTarget> {
  dryRun: boolean;
}

export type ViewerInput = ViewerSelection<{ pool?: string; account?: string; path: string }>;
export type ViewerStatus = 'would_grant' | 'existing' | 'granted' | 'reconciled';
export interface ViewerResult {
  dryRun: boolean;
  planKey: string;
  targets: { index: number; folderIds: string[] }[];
  permissions: { folderId: string; status: ViewerStatus }[];
  warnings: ('WHOLE_DRIVE_FOLDER' | 'POOL_ROOT')[];
}

export type ViewerProgressPhase = 'verifying' | 'granting';

export interface ViewerProgressEvent {
  phase: ViewerProgressPhase;
  dryRun: boolean;
  completed: number;
  total: number;
  failed: number;
  elapsedMs: number;
  idleMs: number;
  heartbeat?: true;
}

export type ViewerStreamEvent =
  | ({ type: 'progress' } & ViewerProgressEvent)
  | { type: 'result'; result: ViewerResult }
  | {
      type: 'error';
      status: number;
      code: string;
      error: string;
      hint?: string;
      details?: unknown;
    };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSelector(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function parseViewerSelection(value: unknown, mode: 'cli'): ViewerInput | null;
export function parseViewerSelection(value: unknown, mode: 'http'): ViewerRequest | null;
export function parseViewerSelection(value: unknown, mode: 'cli' | 'http'): ViewerInput | ViewerRequest | null {
  if (!isObject(value) || !isSelector(value.serviceAccountEmail) ||
      !Array.isArray(value.targets) || !value.targets.length) return null;
  const serviceAccountEmail = value.serviceAccountEmail.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._+-]*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+gserviceaccount\.com$/.test(serviceAccountEmail)) return null;
  const { expectedPlanKey, dryRun } = value;
  if (expectedPlanKey !== undefined &&
      (typeof expectedPlanKey !== 'string' || !/^[0-9a-f]{64}$/.test(expectedPlanKey))) return null;
  const fields = ['serviceAccountEmail', 'targets', 'expectedPlanKey'];
  if (mode === 'http') fields.push('dryRun');
  if (Object.keys(value).some(key => !fields.includes(key))) return null;

  const selectors: ViewerInput['targets'] = [];
  const targets: ViewerTarget[] = [];
  for (const entry of value.targets) {
    if (!isObject(entry)) return null;
    const { path, pool, account, poolId, accountId } = entry;
    if (typeof path !== 'string' || !path.startsWith('/') || /[\\\x00-\x1f]/.test(path) ||
        path.split('/').some(part => part === '.' || part === '..') || (path !== '/' && /^\/+$/u.test(path))) return null;
    if (mode === 'cli') {
      if (Object.keys(entry).some(key => !['path', 'pool', 'account'].includes(key)) ||
          (pool === undefined && account === undefined) ||
          (pool !== undefined && !isSelector(pool)) || (account !== undefined && !isSelector(account))) return null;
      selectors.push({ pool, account, path });
    } else {
      if (Object.keys(entry).some(key => !['path', 'poolId', 'accountId'].includes(key)) ||
          typeof poolId !== 'number' || !Number.isSafeInteger(poolId) || poolId <= 0 ||
          (accountId !== undefined && !isSelector(accountId))) return null;
      targets.push({ poolId, accountId, path });
    }
  }
  if (mode === 'cli') return { serviceAccountEmail, targets: selectors, expectedPlanKey };
  if (typeof dryRun !== 'boolean') return null;
  return { serviceAccountEmail, targets, expectedPlanKey, dryRun };
}
