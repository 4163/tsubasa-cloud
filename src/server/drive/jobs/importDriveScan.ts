import path from 'node:path';
import type { drive_v3 } from 'googleapis';
import { sqlite } from '../../db/index.js';
import { getEligibleAccounts, MAX_SINGLE_FILE_BYTES } from '../../storage/index.js';
import { normalizeVirtualPath } from '../../virtualPath.js';
import type { VirtualPathLimitViolation } from '../core/appProperties.js';
import {
  normalizeMd5,
  SharePoolReadOnlyError,
  UploadValidationError,
  withDriveRetry,
} from '../core/errors.js';
import { isSharePoolId } from '../core/poolRegistry.js';
import { acquireSourceOAuthClient, type SourceAuthScopeMode } from '../core/sourceAuth.js';
import { allocateUniqueVirtualPath } from '../operations/db.js';

export const GOOGLE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
export const GOOGLE_WORKSPACE_MIME_PREFIX = 'application/vnd.google-apps.';

export type ImportDriveMode = 'copy' | 'stream';
export type ImportDriveConflictMode = 'skip' | 'reject' | 'replace' | 'keep_both';
export type ImportSkipReason =
  | 'skipped_workspace_doc'
  | 'skipped_shortcut'
  | 'skipped_not_copyable'
  | 'skipped_exceeds_ceiling'
  | 'skipped_conflict';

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
  homeDir?: string;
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
  availablePoolHeadroomBytes: number;
  availableDailyBudgetBytes: number;
  hasSufficientHeadroom: boolean;
  dailyCapPauseExpected: boolean;
  pathLimitViolations: VirtualPathLimitViolation[];
  items: Array<{
    sourceDriveFileId: string;
    relativePath: string;
    destVirtualPath: string;
    sizeBytes: number;
    md5Checksum: string | null;
    effectiveMode: ImportDriveMode;
    shareScopeFolderId: string | null;
    status: 'import' | ImportSkipReason;
  }>;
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

export async function detectIsRootFolder(drive: drive_v3.Drive, folderId: string): Promise<boolean> {
  if (folderId === 'root') {
    return true;
  }
  try {
    const rootRes = await withDriveRetry(() =>
      drive.files.get({
        fileId: 'root',
        fields: 'id',
        supportsAllDrives: true,
      })
    );
    return Boolean(rootRes.data.id && rootRes.data.id === folderId);
  } catch {
    return false;
  }
}

async function listDirectChildren(
  drive: drive_v3.Drive,
  parentId: string
): Promise<drive_v3.Schema$File[]> {
  const results: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined;

  do {
    const res = await withDriveRetry(() =>
      drive.files.list({
        q: `'${parentId.replace(/'/g, "\\'")}' in parents and trashed = false`,
        spaces: 'drive',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        pageSize: 1000,
        pageToken,
        fields:
          'nextPageToken, files(id, name, mimeType, size, md5Checksum, parents, capabilities(canCopy,canShare), shortcutDetails)',
      })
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

export async function scanExternalDriveTree(params: {
  drive: drive_v3.Drive;
  sourceFolderId: string;
  isRootTarget: boolean;
  destBasePath: string;
  poolId: number;
  requestedMode: ImportDriveMode;
  conflictMode: ImportDriveConflictMode;
}): Promise<DiscoveredSourceItem[]> {
  const { drive, sourceFolderId, isRootTarget, destBasePath, poolId, requestedMode, conflictMode } = params;
  const discovered: DiscoveredSourceItem[] = [];
  const visitedFolders = new Set<string>([sourceFolderId]);
  const usedVirtualPaths = new Set<string>();

  const existingFileStmt = sqlite.prepare(
    'SELECT id, hash FROM files WHERE pool_id = ? AND virtual_path = ? AND is_trashed = 0 LIMIT 1'
  );

  interface QueueEntry {
    folderId: string;
    relativeDir: string;
    topLevelSubfolderId: string | null;
    depth: number;
  }

  const queue: QueueEntry[] = [
    { folderId: sourceFolderId, relativeDir: '', topLevelSubfolderId: null, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = await listDirectChildren(drive, current.folderId);

    children.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    for (const child of children) {
      const childId = child.id!;
      const safeName = sanitizeSegment(child.name || childId);
      const mimeType = child.mimeType || 'application/octet-stream';
      const relPath = current.relativeDir ? `${current.relativeDir}/${safeName}` : safeName;

      if (mimeType === GOOGLE_FOLDER_MIME) {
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

      const parsedSize = child.size !== undefined && child.size !== null ? Number(child.size) : 0;
      const sizeBytes = Number.isSafeInteger(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
      const md5Checksum = normalizeMd5(child.md5Checksum);
      const canCopy = child.capabilities?.canCopy !== false;
      const canShare = child.capabilities?.canShare !== false;

      let destVirtualPath = normalizeVirtualPath(
        destBasePath === '/' ? `/${relPath}` : `${destBasePath}/${relPath}`
      );

      if (usedVirtualPaths.has(destVirtualPath)) {
        destVirtualPath = allocateUniqueVirtualPath({
          targetDir: path.posix.dirname(destVirtualPath),
          baseName: path.posix.basename(destVirtualPath),
          kind: 'file',
          style: 'numbered',
          startCounter: 1,
          isTaken: (cand) => usedVirtualPaths.has(cand),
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
              isTaken: (cand) =>
                usedVirtualPaths.has(cand) || Boolean(existingFileStmt.get(poolId, cand)),
            });
            usedVirtualPaths.add(destVirtualPath);
          }
        }
      }

      const { shareScopeFolderId, effectiveMode } = resolveRootSplitTransferStrategy({
        isRootTarget,
        requestedMode,
        sourceRootFolderId: sourceFolderId,
        topLevelSubfolderId: current.topLevelSubfolderId,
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
  }

  return discovered;
}

export async function planImportDrive(
  options: ImportDrivePlanOptions
): Promise<ImportDrivePlanSummary> {
  const poolId = options.poolId ?? 1;
  if (isSharePoolId(poolId)) {
    throw new SharePoolReadOnlyError('Importing directly into Share Pool is disabled');
  }

  const sourceFolderId = parseDriveFolderIdOrUrl(options.folderIdOrUrl);
  const destPath = normalizeVirtualPath(options.destPath || '/');
  const mode: ImportDriveMode = options.mode ?? 'copy';
  const conflictMode: ImportDriveConflictMode = options.conflictMode ?? 'skip';
  const scopeMode: SourceAuthScopeMode = mode === 'stream' ? 'drive.readonly' : 'drive';

  const sourceAuth = await acquireSourceOAuthClient({
    credPath: options.sourceAuthPath,
    scopeMode,
    noBrowser: options.noBrowser,
    homeDir: options.homeDir,
  });

  const isRootTarget = await detectIsRootFolder(sourceAuth.drive, sourceFolderId);
  const discovered = await scanExternalDriveTree({
    drive: sourceAuth.drive,
    sourceFolderId,
    isRootTarget,
    destBasePath: destPath,
    poolId,
    requestedMode: mode,
    conflictMode,
  });

  const skipCounts: Record<ImportSkipReason, number> = {
    skipped_workspace_doc: 0,
    skipped_shortcut: 0,
    skipped_not_copyable: 0,
    skipped_exceeds_ceiling: 0,
    skipped_conflict: 0,
  };

  let importableCount = 0;
  let importableBytes = 0;
  let rootLooseStreamCount = 0;
  const shareFolders = new Set<string>();

  for (const item of discovered) {
    if (item.skipReason) {
      skipCounts[item.skipReason] += 1;
      continue;
    }
    importableCount += 1;
    importableBytes += item.sizeBytes;
    if (item.effectiveMode === 'stream' && isRootTarget && !item.shareScopeFolderId) {
      rootLooseStreamCount += 1;
    }
    if (item.shareScopeFolderId) {
      shareFolders.add(item.shareScopeFolderId);
    }
  }

  const eligible = await getEligibleAccounts(poolId);
  const availablePoolHeadroomBytes = eligible.reduce((sum, acc) => sum + acc.headroomBytes, 0);
  const availableDailyBudgetBytes = eligible.reduce(
    (sum, acc) => sum + acc.transferStats.remainingUploadBytes24h,
    0
  );

  const pathLimitViolations: VirtualPathLimitViolation[] = [];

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
    availablePoolHeadroomBytes,
    availableDailyBudgetBytes,
    hasSufficientHeadroom: availablePoolHeadroomBytes >= importableBytes,
    dailyCapPauseExpected: importableBytes > availableDailyBudgetBytes,
    pathLimitViolations,
    items: discovered.map((item) => ({
      sourceDriveFileId: item.id,
      relativePath: item.relativePath,
      destVirtualPath: item.destVirtualPath,
      sizeBytes: item.sizeBytes,
      md5Checksum: item.md5Checksum,
      effectiveMode: item.effectiveMode,
      shareScopeFolderId: item.shareScopeFolderId,
      status: item.skipReason ?? 'import',
    })),
  };
}
