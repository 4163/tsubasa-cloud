import path from 'node:path';
import type { drive_v3 } from 'googleapis';
import { sqlite } from '../../db/index.js';
import {
  getEligibleAccountsSync,
  MAX_SINGLE_FILE_BYTES,
  planImportPlacement,
  type PlacementFailureReason,
} from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import type { VirtualPathLimitViolation } from '../core/appProperties.js';
import {
  ItemNotFoundError,
  normalizeMd5,
  SharePoolReadOnlyError,
  UploadValidationError,
  withDriveRetry,
} from '../core/errors.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import {
  acquireSourceOAuthClient,
  parseSourceCredentialFile,
  type SourceAuthScopeMode,
} from '../core/sourceAuth.js';
import { allocateUniqueVirtualPath } from '../operations/db.js';

export const SCAN_CONCURRENCY = 4;
export const DEFAULT_PLAN_ITEMS_LIMIT = 20;

export const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
export const GOOGLE_WORKSPACE_MIME_PREFIX = 'application/vnd.google-apps.';

export class ServerShuttingDownError extends Error {
  readonly code = 'SERVER_SHUTTING_DOWN' as const;
  readonly httpStatus = 503 as const;

  constructor(message = 'Server is shutting down and not accepting new transfer jobs') {
    super(message);
    this.name = 'ServerShuttingDownError';
  }
}

let importPlanAdmissionClosed = false;

export function setImportPlanAdmissionClosed(closed: boolean): void {
  importPlanAdmissionClosed = closed;
}

export function isImportPlanAdmissionClosed(): boolean {
  return importPlanAdmissionClosed;
}

export type ImportDriveMode = 'copy' | 'stream';
export type ImportDriveConflictMode = 'skip' | 'reject' | 'replace' | 'keep_both';
export type ImportSkipReason =
  | 'skipped_workspace_doc'
  | 'skipped_shortcut'
  | 'skipped_not_copyable'
  | 'skipped_exceeds_ceiling'
  | 'skipped_conflict';

export function createEmptySkipReasonRecord(): Record<ImportSkipReason, number> {
  return {
    skipped_workspace_doc: 0,
    skipped_shortcut: 0,
    skipped_not_copyable: 0,
    skipped_exceeds_ceiling: 0,
    skipped_conflict: 0,
  };
}

export interface DiscoveredSourceItem {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  md5Checksum: string | null;
  relativePath: string;
  destVirtualPath: string;
  shareScopeFolderId: string | null;
  effectiveMode: ImportDriveMode;
  skipReason: ImportSkipReason | null;
  canCopy: boolean;
  canShare: boolean;
}

export interface ImportDrivePlanOptions {
  folderIdOrUrl: string;
  destPath?: string;
  poolId?: number;
  sourceAuthPath: string;
  mode?: ImportDriveMode;
  conflictMode?: ImportDriveConflictMode;
  noBrowser?: boolean;
  interactive?: boolean;
  expectedSourcePermissionId?: string | null;
  expectedEmail?: string | null;
  itemsLimit?: number;
  signal?: AbortSignal;
  homeDir?: string;
}

export interface ImportDriveProjectedAccountSummary {
  accountId: string;
  email: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  projectedHeadroomAfterBytes: number;
}

export interface ImportDrivePlanItem {
  sourceDriveFileId: string;
  relativePath: string;
  destVirtualPath: string;
  sizeBytes: number;
  md5Checksum: string | null;
  effectiveMode: ImportDriveMode;
  shareScopeFolderId: string | null;
  status: 'import' | ImportSkipReason;
  plannedAccountId: string | null;
  unplaceable: boolean;
}

export interface ImportDrivePlanSummary {
  sourceFolderId: string;
  isRootTarget: boolean;
  destPath: string;
  poolId: number;
  mode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  sourceEmail: string | null;
  totalDiscovered: number;
  importableCount: number;
  importableBytes: number;
  rootLooseStreamCount: number;
  shareFolderCount: number;
  skipCounts: Record<ImportSkipReason, number>;
  skippedBytesByReason: Record<ImportSkipReason, number>;
  totalSkippedBytes: number;
  availablePoolHeadroomBytes: number;
  availableDailyBudgetBytes: number;
  hasSufficientHeadroom: boolean;
  dailyCapPauseExpected: boolean;
  feasible: boolean;
  canPack: boolean;
  packingStrategy: 'branch' | 'bfd' | 'none';
  packingFailureReason: PlacementFailureReason | null;
  unplaceableCount: number;
  unplaceableBytes: number;
  projectedAccountSummary: ImportDriveProjectedAccountSummary[];
  pathLimitViolations: VirtualPathLimitViolation[];
  itemsLimit: number;
  itemsTotal: number;
  itemsTruncated: boolean;
  items: ImportDrivePlanItem[];
}

const RAW_DRIVE_ID_RE = /^[a-zA-Z0-9_-]{3,200}$/;

export function parseDriveFolderIdOrUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new UploadValidationError('Source Drive folder ID or URL is required');
  }

  if (trimmed.toLowerCase() === 'root') {
    return 'root';
  }

  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('drive.google.com')) {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      throw new UploadValidationError(`Invalid Google Drive folder URL: ${input}`);
    }

    if (/\/drive\/(?:u\/\d+\/)?my-drive\/?$/i.test(url.pathname)) {
      return 'root';
    }

    const folderMatch = /\/folders\/([a-zA-Z0-9_-]+)/.exec(url.pathname);
    if (folderMatch?.[1]) {
      return folderMatch[1];
    }

    const idParam = url.searchParams.get('id')?.trim();
    if (idParam && (idParam.toLowerCase() === 'root' || RAW_DRIVE_ID_RE.test(idParam))) {
      return idParam.toLowerCase() === 'root' ? 'root' : idParam;
    }

    throw new UploadValidationError(`Could not extract a Google Drive folder ID from URL: ${input}`);
  }

  if (!RAW_DRIVE_ID_RE.test(trimmed)) {
    throw new UploadValidationError(`Invalid Google Drive folder ID: ${input}`);
  }

  return trimmed;
}

export function classifySourceDriveItem(params: {
  mimeType: string;
  sizeBytes: number;
  canCopy?: boolean;
}): ImportSkipReason | null {
  const { mimeType, sizeBytes, canCopy } = params;
  if (mimeType === GOOGLE_SHORTCUT_MIME) {
    return 'skipped_shortcut';
  }
  if (mimeType.startsWith(GOOGLE_WORKSPACE_MIME_PREFIX) && mimeType !== GOOGLE_FOLDER_MIME) {
    return 'skipped_workspace_doc';
  }
  if (canCopy === false) {
    return 'skipped_not_copyable';
  }
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    return 'skipped_exceeds_ceiling';
  }
  return null;
}

export function resolveRootSplitTransferStrategy(params: {
  isRootTarget: boolean;
  requestedMode: ImportDriveMode;
  sourceRootFolderId: string;
  topLevelSubfolderId: string | null;
}): { shareScopeFolderId: string | null; effectiveMode: ImportDriveMode } {
  if (params.requestedMode === 'stream') {
    return { shareScopeFolderId: null, effectiveMode: 'stream' };
  }
  if (params.isRootTarget) {
    if (!params.topLevelSubfolderId) {
      return { shareScopeFolderId: null, effectiveMode: 'stream' };
    }
    return { shareScopeFolderId: params.topLevelSubfolderId, effectiveMode: 'copy' };
  }
  return { shareScopeFolderId: params.sourceRootFolderId, effectiveMode: 'copy' };
}

function sanitizeSegment(rawName: string): string {
  const cleaned = rawName.replace(/[\\/]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'unnamed';
  }
  return cleaned;
}

export async function detectIsRootFolder(
  drive: drive_v3.Drive,
  folderId: string,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  if (folderId === 'root') {
    return true;
  }
  try {
    const rootRes = await withDriveRetry(
      () =>
        drive.files.get(
          {
            fileId: 'root',
            fields: 'id',
            supportsAllDrives: true,
          },
          { signal }
        ),
      { signal, label: 'importDriveScan.detectIsRootFolder' }
    );
    return Boolean(rootRes.data.id && rootRes.data.id === folderId);
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return false;
  }
}

async function listDirectChildren(
  drive: drive_v3.Drive,
  parentId: string,
  signal?: AbortSignal
): Promise<drive_v3.Schema$File[]> {
  const results: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined;

  do {
    signal?.throwIfAborted();
    const res = await withDriveRetry(
      () =>
        drive.files.list(
          {
            q: `'${parentId.replace(/'/g, "\\'")}' in parents and trashed = false`,
            spaces: 'drive',
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            pageSize: 1000,
            pageToken,
            fields:
              'nextPageToken, files(id, name, mimeType, size, md5Checksum, parents, capabilities(canCopy,canShare), shortcutDetails)',
          },
          { signal }
        ),
      { signal, label: 'importDriveScan.listDirectChildren' }
    );

    const files = res.data.files ?? [];
    for (const f of files) {
      if (f.id && f.name) {
        results.push(f);
      }
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);

  return results;
}

function recordFolderAncestors(folderPaths: Set<string>, folderVirtualPath: string): void {
  let current = normalizeVirtualPath(folderVirtualPath);
  while (current && current !== '/' && current !== '.') {
    folderPaths.add(current);
    current = path.posix.dirname(current);
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function scanExternalDriveTree(params: {
  drive: drive_v3.Drive;
  sourceFolderId: string;
  isRootTarget: boolean;
  destBasePath: string;
  poolId: number;
  requestedMode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
  signal?: AbortSignal;
}): Promise<DiscoveredSourceItem[]> {
  const {
    drive,
    sourceFolderId,
    isRootTarget,
    destBasePath,
    poolId,
    requestedMode,
    conflictMode,
    signal,
  } = params;

  signal?.throwIfAborted();

  interface QueueEntry {
    folderId: string;
    relativeDir: string;
    topLevelSubfolderId: string | null;
    depth: number;
  }

  interface RawDiscoveredFile {
    child: drive_v3.Schema$File;
    id: string;
    relPath: string;
    topLevelSubfolderId: string | null;
  }

  const visitedFolders = new Set<string>([sourceFolderId]);
  const discoveredFolderPaths = new Set<string>();
  const rawFiles: RawDiscoveredFile[] = [];

  const queue: QueueEntry[] = [
    { folderId: sourceFolderId, relativeDir: '', topLevelSubfolderId: null, depth: 0 },
  ];

  let inFlight = 0;
  let firstError: unknown;
  let hasError = false;
  let resolveDone!: () => void;
  let rejectDone!: (err: unknown) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const onAbort = () => {
    if (!hasError) {
      hasError = true;
      firstError = signal?.reason ?? new DOMException('The operation was aborted', 'AbortError');
    }
    if (inFlight === 0) {
      rejectDone(firstError);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const pump = () => {
    while (!hasError && !signal?.aborted && inFlight < SCAN_CONCURRENCY && queue.length > 0) {
      const current = queue.shift()!;
      inFlight += 1;
      void listDirectChildren(drive, current.folderId, signal)
        .then((children) => {
          if (hasError || signal?.aborted) {
            return;
          }
          children.sort(
            (a, b) => compareStrings(a.name || '', b.name || '') || compareStrings(a.id || '', b.id || '')
          );

          for (const child of children) {
            const childId = child.id!;
            const safeName = sanitizeSegment(child.name || childId);
            const mimeType = child.mimeType || 'application/octet-stream';
            const relPath = current.relativeDir ? `${current.relativeDir}/${safeName}` : safeName;

            if (mimeType === GOOGLE_FOLDER_MIME) {
              const folderVirtualPath = normalizeVirtualPath(
                destBasePath === '/' ? `/${relPath}` : `${destBasePath}/${relPath}`
              );
              recordFolderAncestors(discoveredFolderPaths, folderVirtualPath);
              if (!visitedFolders.has(childId)) {
                visitedFolders.add(childId);
                queue.push({
                  folderId: childId,
                  relativeDir: relPath,
                  topLevelSubfolderId: current.depth === 0 ? childId : current.topLevelSubfolderId,
                  depth: current.depth + 1,
                });
              }
              continue;
            }

            rawFiles.push({
              child,
              id: childId,
              relPath,
              topLevelSubfolderId: current.topLevelSubfolderId,
            });
          }
        })
        .catch((err) => {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        })
        .finally(() => {
          inFlight -= 1;
          if (hasError) {
            if (inFlight === 0) {
              rejectDone(firstError);
            }
            return;
          }
          if (queue.length === 0 && inFlight === 0) {
            resolveDone();
            return;
          }
          pump();
        });
    }
  };

  try {
    pump();
    await donePromise;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  signal?.throwIfAborted();

  rawFiles.sort((a, b) => compareStrings(a.relPath, b.relPath) || compareStrings(a.id, b.id));

  const discovered: DiscoveredSourceItem[] = [];
  const usedVirtualPaths = new Set<string>();

  const existingFileStmt = sqlite.prepare(
    'SELECT id, hash FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );
  const existingFolderStmt = sqlite.prepare(
    'SELECT 1 FROM folders WHERE pool_id = ? AND virtual_path = ? LIMIT 1'
  );

  const isFolderOrUsedPath = (candidate: string): boolean =>
    usedVirtualPaths.has(candidate) ||
    discoveredFolderPaths.has(candidate) ||
    Boolean(existingFolderStmt.get(poolId, candidate));

  for (const entry of rawFiles) {
    const { child, id: childId, relPath, topLevelSubfolderId } = entry;
    const mimeType = child.mimeType || 'application/octet-stream';
    const parsedSize = child.size !== undefined && child.size !== null ? Number(child.size) : 0;
    const sizeBytes = Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
    const md5Checksum = normalizeMd5(child.md5Checksum);
    const canCopy = child.capabilities?.canCopy !== false;
    const canShare = child.capabilities?.canShare !== false;

    let destVirtualPath = normalizeVirtualPath(
      destBasePath === '/' ? `/${relPath}` : `${destBasePath}/${relPath}`
    );

    if (isFolderOrUsedPath(destVirtualPath)) {
      destVirtualPath = allocateUniqueVirtualPath({
        targetDir: path.posix.dirname(destVirtualPath),
        baseName: path.posix.basename(destVirtualPath),
        kind: 'file',
        style: 'numbered',
        startCounter: 1,
        isTaken: isFolderOrUsedPath,
      });
    }
    usedVirtualPaths.add(destVirtualPath);

    let skipReason = classifySourceDriveItem({ mimeType, sizeBytes, canCopy });

    if (!skipReason) {
      const existing = existingFileStmt.get(poolId, destVirtualPath) as
        | { id: string; hash: string | null }
        | undefined;
      if (existing) {
        if (conflictMode === 'skip') {
          skipReason = 'skipped_conflict';
        } else if (conflictMode === 'keep_both') {
          destVirtualPath = allocateUniqueVirtualPath({
            targetDir: path.posix.dirname(destVirtualPath),
            baseName: path.posix.basename(destVirtualPath),
            kind: 'file',
            style: 'numbered',
            startCounter: 1,
            isTaken: (cand) => isFolderOrUsedPath(cand) || Boolean(existingFileStmt.get(poolId, cand)),
          });
          usedVirtualPaths.add(destVirtualPath);
        }
      }
    }

    const { shareScopeFolderId, effectiveMode } = resolveRootSplitTransferStrategy({
      isRootTarget,
      requestedMode,
      sourceRootFolderId: sourceFolderId,
      topLevelSubfolderId,
    });

    discovered.push({
      id: childId,
      name: path.posix.basename(destVirtualPath),
      mimeType,
      sizeBytes,
      md5Checksum,
      relativePath: relPath,
      destVirtualPath,
      shareScopeFolderId,
      effectiveMode,
      skipReason,
      canCopy,
      canShare,
    });
  }

  return discovered;
}

export async function planImportDrive(
  options: ImportDrivePlanOptions
): Promise<ImportDrivePlanSummary> {
  if (importPlanAdmissionClosed) {
    throw new ServerShuttingDownError();
  }
  options.signal?.throwIfAborted();

  const poolId = options.poolId ?? 1;
  if (isSharePoolId(poolId)) {
    throw new SharePoolReadOnlyError('Importing directly into Share Pool is disabled');
  }
  const poolExists = sqlite.prepare('SELECT 1 FROM pools WHERE id = ? LIMIT 1').get(poolId);
  if (!poolExists) {
    throw new ItemNotFoundError(`Target pool ${poolId} not found`);
  }

  const sourceFolderId = parseDriveFolderIdOrUrl(options.folderIdOrUrl);
  const destPath = normalizeVirtualPath(options.destPath || '/');
  const mode: ImportDriveMode = options.mode ?? 'copy';
  const conflictMode: ImportDriveConflictMode = options.conflictMode ?? 'skip';
  const scopeMode: SourceAuthScopeMode = mode === 'stream' ? 'drive.readonly' : 'drive';

  parseSourceCredentialFile(options.sourceAuthPath);

  const rawLimit = options.itemsLimit ?? DEFAULT_PLAN_ITEMS_LIMIT;
  if (!Number.isInteger(rawLimit) || rawLimit < 0) {
    throw new UploadValidationError('itemsLimit must be a non-negative integer');
  }
  const itemsLimit = rawLimit;

  const sourceAuth = await acquireSourceOAuthClient({
    credPath: options.sourceAuthPath,
    scopeMode,
    noBrowser: options.noBrowser,
    interactive: options.interactive,
    expectedSourcePermissionId: options.expectedSourcePermissionId,
    expectedEmail: options.expectedEmail,
    signal: options.signal,
    homeDir: options.homeDir,
  });

  const isRootTarget = await detectIsRootFolder(sourceAuth.drive, sourceFolderId, options.signal);
  const discovered = await scanExternalDriveTree({
    drive: sourceAuth.drive,
    sourceFolderId,
    isRootTarget,
    destBasePath: destPath,
    poolId,
    requestedMode: mode,
    conflictMode,
    signal: options.signal,
  });

  const skipCounts = createEmptySkipReasonRecord();
  const skippedBytesByReason = createEmptySkipReasonRecord();
  let totalSkippedBytes = 0;

  let importableCount = 0;
  let importableBytes = 0;
  let rootLooseStreamCount = 0;
  const shareFolders = new Set<string>();
  const importableIndices: number[] = [];

  for (let idx = 0; idx < discovered.length; idx++) {
    const item = discovered[idx];
    if (item.skipReason) {
      skipCounts[item.skipReason] += 1;
      skippedBytesByReason[item.skipReason] += item.sizeBytes;
      totalSkippedBytes += item.sizeBytes;
      continue;
    }
    importableCount += 1;
    importableBytes += item.sizeBytes;
    importableIndices.push(idx);
    if (item.effectiveMode === 'stream' && isRootTarget && !item.shareScopeFolderId) {
      rootLooseStreamCount += 1;
    }
    if (item.shareScopeFolderId) {
      shareFolders.add(item.shareScopeFolderId);
    }
  }

  const eligible = getEligibleAccountsSync(poolId);
  const availablePoolHeadroomBytes = eligible.reduce((sum, acc) => sum + acc.headroomBytes, 0);
  const availableDailyBudgetBytes = eligible.reduce(
    (sum, acc) => sum + acc.transferStats.remainingUploadBytes24h,
    0
  );

  const placement = await planImportPlacement(
    importableIndices.map((idx) => ({
      virtualPath: discovered[idx].destVirtualPath,
      sizeBytes: discovered[idx].sizeBytes,
    })),
    eligible,
    poolId
  );

  const decisionByDiscoveredIndex = new Map<number, string | null>();
  for (let i = 0; i < importableIndices.length; i++) {
    const discIdx = importableIndices[i];
    const decision = placement.decisionByInputIndex[i];
    decisionByDiscoveredIndex.set(discIdx, decision ? decision.accountId : null);
  }

  const eligibleById = new Map(eligible.map((acc) => [acc.id, acc]));
  const projectedAccountSummary: ImportDriveProjectedAccountSummary[] = Object.entries(
    placement.accountAllocations
  )
    .map(([accountId, alloc]) => {
      const candidate = eligibleById.get(accountId);
      return {
        accountId,
        email: candidate?.email ?? '',
        filesCount: alloc.filesCount,
        bytesAllocated: alloc.bytesAllocated,
        headroomBeforeBytes: candidate?.headroomBytes ?? alloc.projectedHeadroomAfterBytes + alloc.bytesAllocated,
        projectedHeadroomAfterBytes: alloc.projectedHeadroomAfterBytes,
      };
    })
    .sort((a, b) => b.bytesAllocated - a.bytesAllocated || compareStrings(a.accountId, b.accountId));

  const pathLimitViolations: VirtualPathLimitViolation[] = [];

  const allItems: ImportDrivePlanItem[] = discovered.map((item, idx) => {
    const isImport = item.skipReason === null;
    const plannedAccountId = isImport ? (decisionByDiscoveredIndex.get(idx) ?? null) : null;
    const unplaceable = isImport && plannedAccountId === null;
    return {
      sourceDriveFileId: item.id,
      relativePath: item.relativePath,
      destVirtualPath: item.destVirtualPath,
      sizeBytes: item.sizeBytes,
      md5Checksum: item.md5Checksum,
      effectiveMode: item.effectiveMode,
      shareScopeFolderId: item.shareScopeFolderId,
      status: item.skipReason ?? 'import',
      plannedAccountId,
      unplaceable,
    };
  });

  const prioritizedItems =
    itemsLimit === 0
      ? []
      : [
          ...allItems.filter((it) => it.unplaceable),
          ...allItems.filter((it) => it.status !== 'import'),
          ...allItems.filter((it) => it.status === 'import' && !it.unplaceable),
        ].slice(0, itemsLimit);

  const hasSufficientHeadroom =
    importableCount === 0 || (placement.canPack || placement.failureReason === 'DAILY_TRANSFER_CAP');
  const dailyCapPauseExpected =
    importableBytes > availableDailyBudgetBytes || placement.failureReason === 'DAILY_TRANSFER_CAP';
  const feasible = placement.canPack && pathLimitViolations.length === 0;

  return {
    sourceFolderId,
    isRootTarget,
    destPath,
    poolId,
    mode,
    conflictMode,
    sourceEmail: sourceAuth.email,
    totalDiscovered: discovered.length,
    importableCount,
    importableBytes,
    rootLooseStreamCount,
    shareFolderCount: shareFolders.size,
    skipCounts,
    skippedBytesByReason,
    totalSkippedBytes,
    availablePoolHeadroomBytes,
    availableDailyBudgetBytes,
    hasSufficientHeadroom,
    dailyCapPauseExpected,
    feasible,
    canPack: placement.canPack,
    packingStrategy: placement.strategyUsed,
    packingFailureReason: placement.failureReason,
    unplaceableCount: placement.unplaceableCount,
    unplaceableBytes: placement.unplaceableBytes,
    projectedAccountSummary,
    pathLimitViolations,
    itemsLimit,
    itemsTotal: discovered.length,
    itemsTruncated: prioritizedItems.length < discovered.length,
    items: prioritizedItems,
  };
}
