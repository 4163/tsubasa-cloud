import {
  SHARE_POOL_RESERVE_ID,
  SHARE_POOL_SLUG,
} from '../../../shared/poolSlug.js';
import {
  getItemNameError,
  getParentDir,
  normalizeVirtualPath,
} from '../../utils/virtualPath.js';
import type {
  DemoAccountRecord,
  DemoDatabaseState,
  DemoFileRecord,
  DemoFolderRecord,
  DemoPoolRecord,
  DemoShareLinkRecord,
} from '../schema.js';
import {
  extractParentFolderPaths,
  formatDemoFolderId,
  getDemoBaseName,
  joinDemoPath,
} from '../db.js';
import { isDescendantPath, splitFileNameExtension } from '../pathHelpers.js';
import { DemoFileExceedsCeilingError, DemoInsufficientStorageError } from '../placement.js';

export { SHARE_POOL_SLUG, isDescendantPath };

export class DemoHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly payload?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code?: string,
    payload?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'DemoHttpError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export interface DemoUploadParams {
  poolId: number;
  virtualPath: string;
  name?: string;
  sizeBytes: number;
  mimeType: string;
  lastModified?: number;
  accountId?: string;
  conflictMode: 'reject' | 'replace' | 'keep_both';
  startOffsetBytes?: number;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}

export type DemoUploadResult =
  | { ok: true }
  | { ok: false; aborted: true; uploadedBytes: number }
  | { ok: false; aborted?: false; error: string };

export interface DemoAuthorizeResult {
  ok: boolean;
  accountId?: string;
  poolId?: number;
  conflictsCount?: number;
  error?: string;
}

export interface DemoMoveResult {
  id: string;
  kind: 'file' | 'folder';
  type?: 'file' | 'folder';
  oldPath: string;
  newPath: string;
  success: boolean;
  skipped?: boolean;
  error?: string;
}

export interface DemoCopyResult {
  id: string;
  kind: 'file' | 'folder';
  type?: 'file' | 'folder';
  sourcePath: string;
  destPath: string;
  success: boolean;
  error?: string;
}

export interface DemoRebalanceOperationResult {
  fileId: string;
  virtualPath: string;
  sourceAccountId: string;
  targetAccountId: string;
  newDriveFileId: string;
  bytesMoved: number;
}

export interface DemoBatchRebalanceResult {
  sourceAccountId: string;
  targetAccountId: string;
  totalFiles: number;
  totalBytesMoved: number;
  results: DemoRebalanceOperationResult[];
}

export interface PreparedDemoRebalanceBatch {
  sourceAccountId: string;
  targetAccountId: string;
  batchFiles: DemoFileRecord[];
  totalBytes: number;
  resetGeneration: number;
  release: () => void;
}

function isSharePoolRecord(pool: DemoPoolRecord | undefined, poolId: number): boolean {
  return Boolean(pool?.isSharePool) || poolId === SHARE_POOL_RESERVE_ID;
}

export function assertNotSharePool(state: DemoDatabaseState, poolId: number, message: string): void {
  const pool = state.pools.find((p) => p.id === poolId);
  if (isSharePoolRecord(pool, poolId)) {
    throw new DemoHttpError(403, message, 'SHARE_POOL_READ_ONLY');
  }
}

export function assertAccountNotInSharePool(
  state: DemoDatabaseState,
  accountId: string,
  message: string
): DemoAccountRecord {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) {
    throw new DemoHttpError(404, `Account ${accountId} not found`, 'NOT_FOUND');
  }
  assertNotSharePool(state, account.poolId, message);
  return account;
}

export function validateNameOrThrow(rawName: string, label = 'Name'): string {
  const trimmed = rawName.trim();
  const err = getItemNameError(trimmed, label);
  if (err) {
    throw new DemoHttpError(400, err, 'VALIDATION_ERROR');
  }
  return trimmed;
}

export function assertDemoFolderPathNotOccupiedByFile(
  folderPath: string,
  poolId: number,
  files: readonly DemoFileRecord[]
): void {
  const normalized = normalizeVirtualPath(folderPath);
  if (normalized === '/') return;

  const activeFilePaths = new Set<string>();
  for (const f of files) {
    if (f.poolId === poolId && !f.isTrashed) {
      activeFilePaths.add(f.virtualPath);
    }
  }

  const segments = normalized.split('/').filter(Boolean);
  let current = '';
  for (const segment of segments) {
    current += `/${segment}`;
    if (activeFilePaths.has(current)) {
      throw new DemoHttpError(
        409,
        `Cannot use destination folder "${normalized}" because a file exists at "${current}"`,
        'ITEM_EXISTS'
      );
    }
  }
}

export function allocateUniquePath(options: {
  targetDir: string;
  baseName: string;
  kind: 'file' | 'folder';
  style: 'numbered' | 'copy' | 'restored';
  isTaken: (candidatePath: string) => boolean;
  startCounter?: number;
  skipBase?: boolean;
}): string {
  const {
    targetDir,
    baseName,
    kind,
    style,
    isTaken,
    startCounter = style === 'numbered' ? 2 : 1,
    skipBase = false,
  } = options;

  if (!skipBase) {
    const baseCandidate = joinDemoPath(targetDir, baseName);
    if (!isTaken(baseCandidate)) {
      return baseCandidate;
    }
  }

  const { stem, ext } = kind === 'file' ? splitFileNameExtension(baseName) : { stem: baseName, ext: '' };
  let counter = startCounter;

  for (let guard = 0; guard < 10_000; guard++) {
    let candidateName: string;
    if (style === 'copy') {
      candidateName = counter === 1 ? `${stem} (copy)${ext}` : `${stem} (copy ${counter})${ext}`;
    } else if (style === 'restored') {
      candidateName =
        counter === 1 ? `${stem} (restored)${ext}` : `${stem} (restored ${counter})${ext}`;
    } else {
      candidateName = `${stem} (${counter})${ext}`;
    }

    const candidatePath = joinDemoPath(targetDir, candidateName);
    if (!isTaken(candidatePath)) {
      return candidatePath;
    }
    counter += 1;
  }

  return joinDemoPath(targetDir, `${stem} (${Date.now()})${ext}`);
}

export function ensureFolderChainRecords(
  poolId: number,
  folderPath: string,
  existingByPath: Map<string, DemoFolderRecord>,
  nowIso: string
): DemoFolderRecord[] {
  const normalized = normalizeVirtualPath(folderPath);
  if (normalized === '/') return [];

  const created: DemoFolderRecord[] = [];
  const allPaths = [...extractParentFolderPaths(normalized), normalized];

  for (const pathItem of allPaths) {
    if (existingByPath.has(pathItem)) continue;
    const parentPath = getParentDir(pathItem);
    const record: DemoFolderRecord = {
      id: formatDemoFolderId(poolId, pathItem),
      poolId,
      virtualPath: pathItem,
      name: getDemoBaseName(pathItem),
      parentFolderId: parentPath === '/' ? null : formatDemoFolderId(poolId, parentPath),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    existingByPath.set(pathItem, record);
    created.push(record);
  }

  return created;
}

export function compareDemoContentMatch(
  sizeA: number,
  hashA: string | null | undefined,
  sizeB: number,
  hashB: string | null | undefined
): 'identical' | 'different' | 'unverified' {
  if (sizeA !== sizeB) return 'different';
  const a = hashA?.trim().toLowerCase() || null;
  const b = hashB?.trim().toLowerCase() || null;
  if (sizeA === 0 && !a && !b) return 'identical';
  if (!a || !b) return 'unverified';
  return a === b ? 'identical' : 'different';
}

export function toEpochSeconds(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

export function projectClientFile(file: DemoFileRecord) {
  return {
    id: file.id,
    poolId: file.poolId,
    virtualPath: file.virtualPath,
    name: file.name,
    sizeBytes: file.sizeBytes,
    mimeType: file.mimeType,
    accountId: file.accountId,
    folderId: file.folderId,
    isTrashed: file.isTrashed,
    trashedAt: file.trashedAt,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
  };
}

export function projectClientFolder(folder: DemoFolderRecord) {
  return {
    id: folder.id,
    poolId: folder.poolId,
    virtualPath: folder.virtualPath,
    name: folder.name,
    parentFolderId: folder.parentFolderId,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
  };
}

export function computeCleanupOrphanShareLinkIds(
  poolId: number,
  files: DemoFileRecord[],
  folders: DemoFolderRecord[],
  shareLinks: DemoShareLinkRecord[]
): string[] {
  const poolFiles = files.filter((f) => f.poolId === poolId);
  const poolFolderPaths = new Set(folders.filter((f) => f.poolId === poolId).map((f) => f.virtualPath));
  const idsToDelete: string[] = [];

  for (const link of shareLinks) {
    if (link.poolId !== poolId) continue;
    const batchPath = `/${link.batchFolderName}`;
    const hasAccountFiles = poolFiles.some(
      (f) =>
        f.accountId === link.accountId &&
        (f.virtualPath === batchPath || f.virtualPath.startsWith(`${batchPath}/`))
    );
    const hasBatchFolder = poolFolderPaths.has(batchPath);
    const hasAnyBatchFiles = poolFiles.some(
      (f) => f.virtualPath === batchPath || f.virtualPath.startsWith(`${batchPath}/`)
    );

    if ((link.filesCount > 0 && !hasAccountFiles) || (!hasBatchFolder && !hasAnyBatchFiles)) {
      idsToDelete.push(link.id);
    }
  }

  return idsToDelete;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function mapDemoErrorToHttp(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof DemoHttpError) {
    return {
      status: err.status,
      body: {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.payload ?? {}),
      },
    };
  }
  if (err instanceof DemoFileExceedsCeilingError) {
    return {
      status: err.status,
      body: { error: err.message, code: err.code },
    };
  }
  if (err instanceof DemoInsufficientStorageError) {
    return {
      status: err.status,
      body: { error: err.message, code: err.code },
    };
  }
  return {
    status: 500,
    body: { error: err instanceof Error ? err.message : String(err) },
  };
}
