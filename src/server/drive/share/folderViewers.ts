import { createHash } from 'node:crypto';
import type { drive_v3 } from 'googleapis';
import {
  EDITOR_PLAN_REQUIRED,
  type FolderGrantRole,
  type ViewerProgressEvent,
  type ViewerProgressPhase,
  type ViewerRequest,
  type ViewerResult,
  type ViewerStatus,
} from '../../../shared/folderViewerShare.js';
import { buildDirectoryPrefixBounds, sqlite } from '../../db/index.js';
import { hasDriveFolderPathInSubtrees } from '../../db/driveFolderPaths.js';
import { accountExists, statCatalogPath, type DriveFolderMapping } from '../../storage/catalogQuery.js';
import { getPoolSummaryById } from '../../storage/pools.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import { authPool } from '../core/auth.js';
import { getDriveClient } from '../core/client.js';
import {
  getDriveErrorReason, getDriveErrorStatus, isAuthInvalidError, isRetryableDriveError,
  runBoundedConcurrency, withDriveRetry,
} from '../core/errors.js';
import { isStrictDescendant } from '../core/pathHelpers.js';
import { SHARE_POOL_RESERVE_ID } from '../core/poolRegistry.js';
import { extractOutboxTargets, getStmts, type OutboxRow } from '../outbox/queue.js';

type PermissionResult = ViewerResult['permissions'][number]
  | { folderId: string; status: 'failed'; code: string }
  | { folderId: string; status: 'not_started' };

export class FolderViewerError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502,
    readonly code: string,
    message: string,
    readonly details?: { index: number } | { permissions: PermissionResult[] }
  ) {
    super(message);
  }
}

interface Folder {
  accountId: string;
  rootFolderId: string;
  folderId: string;
  path: string;
  index: number;
}

function staleMapping() {
  return new FolderViewerError(409, 'STALE_FOLDER_MAPPING', 'A Drive folder changed. Sync the pool and retry.');
}

function planChanged() {
  return new FolderViewerError(409, 'PLAN_CHANGED', 'The folder selection changed. Preview it again before sharing.');
}

function verificationFailed() {
  return new FolderViewerError(502, 'UPSTREAM_ERROR', 'Could not verify the Drive folder.');
}

function overlaps(a: string, b: string): boolean {
  return a === b || isStrictDescendant(a, b) || isStrictDescendant(b, a);
}

function pendingChanges(accountId: string) {
  const rows = getStmts().selectActiveForAccount.all(accountId) as OutboxRow[];
  return rows.filter(row => row.op_type !== 'pool_meta_sync').map(extractOutboxTargets);
}

function resolvePlan(request: ViewerRequest, role: FolderGrantRole) {
  const folders: Folder[] = [];
  const selected = new Set<string>();
  const pathsByRoot = new Map<string, string[]>();
  const mappings = new Map<string, DriveFolderMapping[]>();
  const pending = new Map<string, ReturnType<typeof pendingChanges>>();
  const poolAccounts = sqlite.prepare<[number], { id: string; disabled: number; rootId: string | null }>(
    'SELECT id, is_disabled AS disabled, root_folder_id AS rootId FROM accounts WHERE pool_id = ?'
  );
  const containsFiles = sqlite.prepare(`
    SELECT 1 FROM files WHERE pool_id = @poolId AND is_trashed = 0
      AND virtual_path >= @lower AND virtual_path < @upper AND account_id = @accountId LIMIT 1
  `);
  const targets = request.targets.map(({ poolId, accountId, path: rawPath }, index) => {
    const path = normalizeVirtualPath(rawPath);
    const pool = getPoolSummaryById(poolId);
    if (pool?.isSharePool || poolId === SHARE_POOL_RESERVE_ID) {
      throw new FolderViewerError(403, 'SHARE_POOL_READ_ONLY', 'Select a standard pool.', { index });
    }
    if (!pool) throw new FolderViewerError(404, 'POOL_NOT_FOUND', 'The selected pool does not exist.', { index });
    const accounts = poolAccounts.all(poolId).filter(a => !accountId || a.id === accountId);
    if (accountId && !accounts.length) {
      if (!accountExists(accountId)) throw new FolderViewerError(404, 'ACCOUNT_NOT_FOUND', 'Account not found.', { index });
      throw new FolderViewerError(400, 'ACCOUNT_POOL_MISMATCH', 'The account belongs to another pool.', { index });
    }
    const key = `${poolId}:${path}`;
    let rows = mappings.get(key);
    if (!rows) {
      const result = statCatalogPath(poolId, path, { includeDriveFolders: true });
      if (!result) throw new FolderViewerError(404, 'PATH_NOT_FOUND', 'Directory not found.', { index });
      if (result.kind !== 'folder') throw new FolderViewerError(400, 'NOT_A_FOLDER', 'Select a directory.', { index });
      rows = result.item.driveFolders ?? [];
      mappings.set(key, rows);
    }
    const matches = rows.filter(row => !accountId || row.accountId === accountId);
    const mapped = new Set(matches.map(row => row.accountId));
    for (const account of accounts) {
      let changes = pending.get(account.id);
      if (!changes) {
        changes = pendingChanges(account.id);
        pending.set(account.id, changes);
      }
      if (changes.some(change => change.isGlobal || !change.folderPaths.length ||
          change.folderPaths.some(other => overlaps(path, other)) ||
          matches.some(row => change.driveIds.has(row.driveFolderId)))) {
        throw new FolderViewerError(409, 'PENDING_DRIVE_CHANGES', 'Resolve outstanding Drive changes and retry.', { index });
      }
      if (!mapped.has(account.id)) {
        if (accountId || (account.rootId && hasDriveFolderPathInSubtrees(account.id, account.rootId, [path])) ||
            containsFiles.get({ accountId: account.id, poolId, ...buildDirectoryPrefixBounds(path) })) {
          throw new FolderViewerError(409, 'ACCOUNT_FOLDER_UNMAPPED', 'An account has no Drive mapping for this directory.', { index });
        }
        continue;
      }
      if (account.disabled || !authPool.getRecord(account.id)?.authorized) {
        throw new FolderViewerError(409, 'ACCOUNT_DISABLED', 'Enable and authorize the selected account before sharing.', { index });
      }
      const root = JSON.stringify([poolId, account.id, account.rootId]);
      const paths = pathsByRoot.get(root) ?? [];
      if (paths.some(other => overlaps(path, other))) {
        throw new FolderViewerError(409, 'OVERLAPPING_TARGETS', 'Select each folder or its ancestor only once.', { index });
      }
      paths.push(path);
      pathsByRoot.set(root, paths);
    }
    if (!matches.length) {
      throw new FolderViewerError(409, 'NO_DRIVE_FOLDER', 'This virtual directory has no physical Drive folder.', { index });
    }
    const folderIds = matches.map(({ accountId: owner, rootFolderId, driveFolderId: folderId }) => {
      if (![rootFolderId, folderId].every(id => id !== 'root' && /^[A-Za-z0-9_-]+$/.test(id))) throw staleMapping();
      if (selected.has(folderId)) {
        throw new FolderViewerError(409, 'OVERLAPPING_TARGETS', 'A Drive folder was selected more than once.', { index });
      }
      selected.add(folderId);
      folders.push({ accountId: owner, rootFolderId, folderId, path, index });
      return folderId;
    }).sort();
    return { poolId, accountId: accountId ?? null, path, folderIds };
  });
  const plan = role === 'writer'
    ? [2, role, request.serviceAccountEmail, targets]
    : [1, request.serviceAccountEmail, targets];
  const planKey = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  if (request.expectedPlanKey && request.expectedPlanKey !== planKey) throw planChanged();
  return {
    planKey, folders,
    targets: targets.map(({ folderIds }, index) => ({ index, folderIds })),
  };
}

function safeFailure(error: unknown): FolderViewerError {
  if (error instanceof FolderViewerError) return error;
  const status = getDriveErrorStatus(error);
  const reason = getDriveErrorReason(error);
  if (isAuthInvalidError(error)) return new FolderViewerError(401, 'AUTH_REQUIRED', 'Authorize the account and retry.');
  if (status === 404) return staleMapping();
  if (reason === 'sharingRateLimitExceeded') {
    return new FolderViewerError(429, 'SHARING_RATE_LIMIT_EXCEEDED', 'Drive limited sharing. Retry later.');
  }
  if (status === 429 || (status === 403 && isRetryableDriveError(error))) {
    return new FolderViewerError(429, 'DRIVE_RATE_LIMITED', 'Drive rate limit reached. Retry later.');
  }
  if (status === 403 || status === 400) {
    return new FolderViewerError(403, 'DRIVE_PERMISSION_DENIED', 'Drive refused access to the selected folder.');
  }
  return verificationFailed();
}

function readDrive<T>(read: () => Promise<T>): Promise<T> {
  return withDriveRetry(async () => {
    try {
      return await read();
    } catch (error) {
      throw safeFailure(error);
    }
  }, { maxRetries: 2, label: 'share.folderViewers.read' });
}

type MetadataCache = Map<string, Promise<drive_v3.Schema$File>>;

async function verifyFolder(drive: drive_v3.Drive, folder: Folder, cache: MetadataCache) {
  const parts = folder.path === '/' ? [] : folder.path.slice(1).split('/');
  let id = folder.folderId;
  let canShare = false;
  for (let depth = parts.length; depth >= 0; depth--) {
    if (id === 'root' || (depth === 0) !== (id === folder.rootFolderId)) throw staleMapping();
    const key = JSON.stringify([folder.accountId, id]);
    let pending = cache.get(key);
    if (!pending) {
      const fileId = id;
      pending = readDrive(async () => (await drive.files.get({
        fileId, supportsAllDrives: false,
        fields: 'id,name,mimeType,trashed,parents,capabilities(canShare)',
      })).data);
      cache.set(key, pending);
    }
    const file = await pending;
    if (file.id !== id || file.mimeType !== 'application/vnd.google-apps.folder' ||
        file.trashed !== false || !file.parents?.length) throw staleMapping();
    if (depth === parts.length) canShare = file.capabilities?.canShare === true;
    if (depth && file.name !== parts[depth - 1]) throw staleMapping();
    id = file.parents[0];
  }
  return canShare;
}

function isStrongerRole(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'organizer' || role === 'fileOrganizer';
}

function isDirectWriter(permission: drive_v3.Schema$Permission): boolean {
  if (!permission.id?.trim() || permission.role !== 'writer' || permission.expirationTime != null) return false;
  const details = permission.permissionDetails;
  if (details === undefined) return true;
  if (!Array.isArray(details) || details.length !== 1) return false;
  const detail = details[0];
  return detail?.role === 'writer' && detail.inherited === false && detail.inheritedFrom == null &&
    (detail.permissionType == null || detail.permissionType === 'file');
}

async function hasFolderAccess(
  drive: drive_v3.Drive, fileId: string, recipient: string, role: FolderGrantRole
): Promise<boolean> {
  let pageToken: string | undefined;
  const seen = new Set<string>();
  let existing = false;
  do {
    const page: drive_v3.Schema$PermissionList = await readDrive(async () => (await drive.permissions.list({
      fileId, pageToken, pageSize: 100, supportsAllDrives: false,
      fields: 'nextPageToken,permissions(id,type,role,emailAddress,deleted,expirationTime,permissionDetails)',
    })).data);
    if (!Array.isArray(page.permissions)) throw verificationFailed();
    for (const permission of page.permissions) {
      if (permission.deleted || permission.type !== 'user' ||
          permission.emailAddress?.trim().toLowerCase() !== recipient) continue;
      if (role === 'writer') {
        const details = permission.permissionDetails;
        if (isStrongerRole(permission.role) || (Array.isArray(details) && details.some(detail => isStrongerRole(detail?.role)))) {
          throw new FolderViewerError(409, 'STRONGER_PERMISSION', 'The recipient already has access above Editor.');
        }
        if (existing || !isDirectWriter(permission)) {
          throw new FolderViewerError(409, 'ROLE_CONFLICT', 'Drive could not verify a single direct, permanent Editor permission for the recipient.');
        }
      } else if (!permission.id || permission.role !== 'reader' || permission.expirationTime ||
          permission.permissionDetails?.some(detail => detail.role && detail.role !== 'reader')) {
        throw new FolderViewerError(409, 'STRONGER_PERMISSION',
          'The recipient has a different or expiring permission. Review it in Drive before sharing.');
      }
      existing = true;
    }
    pageToken = page.nextPageToken || undefined;
    if (pageToken && seen.has(pageToken)) throw verificationFailed();
    if (pageToken) seen.add(pageToken);
  } while (pageToken);
  return existing;
}

async function reconcileGrant(
  drive: drive_v3.Drive, fileId: string, emailAddress: string, role: FolderGrantRole
): Promise<ViewerStatus> {
  try {
    await withDriveRetry(async () => {
      if (!await hasFolderAccess(drive, fileId, emailAddress, role)) {
        throw new FolderViewerError(502, 'GRANT_UNCONFIRMED', 'Drive has not confirmed folder access.');
      }
    }, { maxRetries: 2, label: 'share.folderViewers.reconcile' });
    return 'reconciled';
  } catch (error) {
    if (error instanceof FolderViewerError && (error.code === 'STRONGER_PERMISSION' || error.code === 'ROLE_CONFLICT')) throw error;
    throw new FolderViewerError(502, 'GRANT_UNCONFIRMED', 'Drive may have granted access. Retry to verify.');
  }
}

async function grantPermission(
  drive: drive_v3.Drive, fileId: string, emailAddress: string, role: FolderGrantRole, stopped: () => boolean
): Promise<ViewerStatus | null> {
  const result = await withDriveRetry<ViewerStatus | null | 'uncertain'>(async () => {
    if (stopped()) return null;
    if (await hasFolderAccess(drive, fileId, emailAddress, role)) return 'existing';
    if (stopped()) return null;
    try {
      const { data } = await drive.permissions.create({
        fileId, supportsAllDrives: false, sendNotificationEmail: false,
        requestBody: { type: 'user', role, emailAddress },
        fields: role === 'writer' ? 'id,type,role,emailAddress,deleted,expirationTime,permissionDetails'
          : 'id,type,role,emailAddress,deleted,expirationTime',
      }, { retry: false });
      if (data.id && data.type === 'user' && data.role === role && !data.deleted &&
          !data.expirationTime && data.emailAddress?.trim().toLowerCase() === emailAddress &&
          (role === 'reader' || isDirectWriter(data))) return 'granted';
    } catch (error) {
      const status = getDriveErrorStatus(error);
      if (isAuthInvalidError(error) || (status !== null && status < 500 && status !== 408 && status !== 409)) {
        throw safeFailure(error);
      }
    }
    return 'uncertain';
  }, { maxRetries: 2, label: 'share.folderViewers.grant' });
  return result === 'uncertain' ? reconcileGrant(drive, fileId, emailAddress, role) : result;
}

type SerializeAcl = <T>(folderId: string, work: () => Promise<T>) => Promise<T>;

export interface FolderViewerOptions {
  onProgress?: (event: ViewerProgressEvent) => void;
}

export async function grantFolderAccess(
  role: FolderGrantRole,
  request: ViewerRequest,
  serialize: SerializeAcl,
  options?: FolderViewerOptions
): Promise<ViewerResult> {
  if (role === 'writer' && !request.dryRun && !request.expectedPlanKey) {
    throw new FolderViewerError(400, 'VALIDATION_ERROR', EDITOR_PLAN_REQUIRED);
  }
  const startedAt = Date.now();
  authPool.ensureScanned();
  const snapshot = sqlite.transaction(() => resolvePlan(request, role));
  const { planKey, targets, folders } = snapshot();
  const total = folders.length;
  const emitProgress = (phase: ViewerProgressPhase, completed: number, failed: number) => {
    if (!options?.onProgress) return;
    try {
      void Promise.resolve(
        options.onProgress({
          phase,
          dryRun: request.dryRun,
          completed,
          total,
          failed,
          elapsedMs: Date.now() - startedAt,
          idleMs: 0,
        })
      ).catch(() => {});
    } catch {
    }
  };
  const metadata: MetadataCache = new Map();
  const permissions: PermissionResult[] = folders.map(({ folderId }) => ({ folderId, status: 'not_started' }));
  const work = folders.map((folder, i) => ({ folder, i }));
  const recipient = request.serviceAccountEmail;
  let verified = 0;
  emitProgress('verifying', 0, 0);
  await runBoundedConcurrency(work, 4, async ({ folder, i }) => {
    try {
      const drive = getDriveClient(folder.accountId);
      const canShare = await verifyFolder(drive, folder, metadata);
      const existing = await hasFolderAccess(drive, folder.folderId, recipient, role);
      if (!existing && !canShare) {
        throw new FolderViewerError(403, 'DRIVE_PERMISSION_DENIED', 'Drive does not allow sharing this folder.');
      }
      if (request.dryRun || existing) {
        permissions[i] = { folderId: folder.folderId, status: existing ? 'existing' : 'would_grant' };
      }
      verified += 1;
      emitProgress('verifying', verified, 0);
    } catch (error) {
      const failure = safeFailure(error);
      throw new FolderViewerError(failure.status, failure.code, failure.message, { index: folder.index });
    }
  });

  const refreshed = snapshot();
  if (refreshed.planKey !== planKey || refreshed.folders.some((folder, i) =>
    folder.accountId !== folders[i].accountId || folder.rootFolderId !== folders[i].rootFolderId ||
    folder.folderId !== folders[i].folderId)) throw planChanged();

  if (!request.dryRun) {
    let stopped = false;
    let grantCompleted = 0;
    let grantFailed = 0;
    emitProgress('granting', 0, 0);
    try {
      await runBoundedConcurrency(work, 4, async ({ folder, i }) => {
        const { folderId } = folder;
        let settled = false;
        try {
          await serialize(folderId, async () => {
            if (stopped) return;
            const drive = getDriveClient(folder.accountId);
            const status = await grantPermission(drive, folderId, recipient, role, () => stopped);
            if (status) {
              permissions[i] = { folderId, status };
              settled = true;
            }
          });
          if (settled) {
            grantCompleted += 1;
            emitProgress('granting', grantCompleted, grantFailed);
          }
        } catch (error) {
          stopped = true;
          const failure = safeFailure(error);
          permissions[i] = { folderId, status: 'failed', code: failure.code };
          grantCompleted += 1;
          grantFailed += 1;
          emitProgress('granting', grantCompleted, grantFailed);
          throw failure;
        }
      });
    } catch (error) {
      if (permissions.some(p => p.status === 'granted' || p.status === 'reconciled')) {
        throw new FolderViewerError(502, 'PARTIAL_GRANT', 'Some folders could not be shared. Confirmed grants remain in place.', { permissions });
      }
      const failure = safeFailure(error);
      throw new FolderViewerError(failure.status, failure.code, failure.message, { permissions });
    }
  }

  const warnings: ViewerResult['warnings'] = ['WHOLE_DRIVE_FOLDER'];
  if (folders.some(folder => folder.path === '/')) warnings.push('POOL_ROOT');
  return {
    dryRun: request.dryRun, planKey, targets, warnings,
    permissions: permissions.map(permission => {
      if (permission.status === 'failed' || permission.status === 'not_started') throw verificationFailed();
      return permission;
    }),
  };
}
