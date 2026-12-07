import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { and, asc, eq, gte, lt, or } from 'drizzle-orm';
import { db, buildDirectoryPrefixBounds } from '../db/index.js';
import { files, folders } from '../db/schema.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { recordTransfer } from '../storage/index.js';
import { authPool } from './auth.js';
import { getAccessToken } from './client.js';
import { buildDriveMediaDownloadUrl } from './endpoint.js';
import { isAuthInvalidError, ItemNotFoundError, withDriveRetry } from './errors.js';
import { allocateUniqueVirtualPath } from './operationsDb.js';
import {
  computeLowestCommonParentDir,
  formatCompactLocalTimestamp,
  type ShareTargetInput,
} from './sharePlanner.js';
import {
  calculateZipLayout,
  createStreamingZip,
  type ZipArchivePlan,
  type ZipStreamEntry,
} from './zipStream.js';

export class DownloadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DownloadValidationError';
  }
}

export class DownloadAuthError extends Error {
  readonly status: 401 | 502;
  readonly code: 'AUTH_REQUIRED' | 'UPSTREAM_ERROR';

  constructor(message: string, status: 401 | 502, code: 'AUTH_REQUIRED' | 'UPSTREAM_ERROR') {
    super(message);
    this.name = 'DownloadAuthError';
    this.status = status;
    this.code = code;
  }
}

export interface DownloadArchiveEntry extends ZipStreamEntry {
  kind: 'file' | 'directory';
  fileId?: string;
  accountId?: string;
  driveFileId?: string;
}

export interface DownloadArchiveTicket {
  ticket: string;
  poolId: number;
  filename: string;
  contentLength: number;
  fileCount: number;
  folderCount: number;
  totalBytes: number;
  zipPlan: ZipArchivePlan<DownloadArchiveEntry>;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CreateDownloadTicketResult {
  ticket: string;
  filename: string;
  contentLength: number;
  fileCount: number;
  folderCount: number;
  totalBytes: number;
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const TICKET_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_TICKETS = 256;
const TICKET_SWEEP_INTERVAL_MS = 60 * 1000;

const activeTickets = new Map<string, DownloadArchiveTicket>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function sweepExpiredTickets(nowMs = Date.now()): void {
  for (const [id, entry] of activeTickets) {
    if (nowMs >= entry.expiresAtMs) {
      activeTickets.delete(id);
    }
  }
}

function ensureSweepTimerStarted(): void {
  if (sweepTimer !== null) {
    return;
  }
  sweepTimer = setInterval(() => {
    sweepExpiredTickets();
  }, TICKET_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

export interface DownloadArchiveDebugSnapshot {
  activeTicketCount: number;
  sweepTimerActive: boolean;
}

export function getDownloadArchiveDebugSnapshot(): DownloadArchiveDebugSnapshot {
  return {
    activeTicketCount: activeTickets.size,
    sweepTimerActive: sweepTimer !== null,
  };
}

export function resetDownloadArchiveStateForTests(): void {
  activeTickets.clear();
  if (sweepTimer !== null) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

export function sanitizeArchiveSegment(rawName: string, fallback = 'download'): string {
  const replaced = rawName.replace(INVALID_FILENAME_CHARS_RE, '_').trim().replace(/[. ]+$/g, '');
  if (!replaced || replaced === '.' || replaced === '..') {
    return fallback;
  }

  const dotIdx = replaced.indexOf('.');
  const stem = dotIdx === -1 ? replaced : replaced.slice(0, dotIdx);
  const rest = dotIdx === -1 ? '' : replaced.slice(dotIdx);
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    return `${stem}_${rest}`;
  }

  return replaced;
}

export function sanitizeArchiveFilename(baseName: string): string {
  const safe = sanitizeArchiveSegment(baseName, 'download');
  return safe.toLowerCase().endsWith('.zip') ? safe : `${safe}.zip`;
}

function isStrictDescendant(candidatePath: string, folderPath: string): boolean {
  return folderPath === '/'
    ? candidatePath !== '/'
    : candidatePath.startsWith(`${folderPath}/`);
}

function stripParentPrefix(virtualPath: string, lcpDir: string): string {
  const normalized = normalizeVirtualPath(virtualPath);
  if (lcpDir === '/') return normalized;
  if (normalized.startsWith(`${lcpDir}/`)) {
    return normalized.slice(lcpDir.length);
  }
  return normalized;
}

function allocateCaseInsensitiveUniquePath(
  targetDir: string,
  baseName: string,
  kind: 'file' | 'folder',
  occupiedLowerPaths: Set<string>
): string {
  const allocated = allocateUniqueVirtualPath({
    targetDir,
    baseName,
    kind,
    style: 'numbered',
    startCounter: 2,
    isTaken: (candidatePath) => occupiedLowerPaths.has(candidatePath.toLowerCase()),
  });
  occupiedLowerPaths.add(allocated.toLowerCase());
  return allocated;
}

function toZipRelPath(virtualPath: string): string {
  return normalizeVirtualPath(virtualPath).replace(/^\/+/, '');
}

function ensureSanitizedDirectoryPath(
  rawSegments: string[],
  folderZipPathMap: Map<string, string>,
  occupiedLowerPaths: Set<string>
): string {
  let currentSource = '';
  let currentTarget = '/';

  for (const rawSeg of rawSegments) {
    currentSource = `${currentSource}/${rawSeg}`;
    const existing = folderZipPathMap.get(currentSource);
    if (existing) {
      currentTarget = existing;
      continue;
    }

    const safeSeg = sanitizeArchiveSegment(rawSeg, 'folder');
    const allocated = allocateCaseInsensitiveUniquePath(
      currentTarget,
      safeSeg,
      'folder',
      occupiedLowerPaths
    );
    folderZipPathMap.set(currentSource, allocated);
    currentTarget = allocated;
  }

  return currentTarget;
}

export interface ResolvedDownloadSelection {
  filename: string;
  entries: DownloadArchiveEntry[];
  fileCount: number;
  folderCount: number;
  totalBytes: number;
}

export async function resolveDownloadSelection(
  poolId: number,
  items: ShareTargetInput[]
): Promise<ResolvedDownloadSelection> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new DownloadValidationError('Select at least one file or folder to download');
  }

  const selectedFilesById = new Map<string, typeof files.$inferSelect>();
  const selectedFoldersByPath = new Map<string, typeof folders.$inferSelect>();

  for (const item of items) {
    if (!item?.id) continue;

    if (item.kind === 'file') {
      const file = await db.query.files.findFirst({
        where: and(
          eq(files.poolId, poolId),
          eq(files.isTrashed, false),
          or(eq(files.id, item.id), eq(files.virtualPath, item.id))
        ),
      });
      if (file) {
        selectedFilesById.set(file.id, file);
      }
      continue;
    }

    if (item.kind === 'folder') {
      const folder = await db.query.folders.findFirst({
        where: and(
          eq(folders.poolId, poolId),
          or(eq(folders.id, item.id), eq(folders.virtualPath, item.id))
        ),
      });
      if (folder) {
        selectedFoldersByPath.set(normalizeVirtualPath(folder.virtualPath), folder);
      }
    }
  }

  const allSelectedFolderPaths = Array.from(selectedFoldersByPath.keys());

  const topLevelFolders = Array.from(selectedFoldersByPath.values())
    .filter((folder) => {
      const folderPath = normalizeVirtualPath(folder.virtualPath);
      return !allSelectedFolderPaths.some(
        (otherPath) => otherPath !== folderPath && isStrictDescendant(folderPath, otherPath)
      );
    })
    .sort((a, b) => a.virtualPath.localeCompare(b.virtualPath));

  const topLevelFiles = Array.from(selectedFilesById.values())
    .filter((file) => {
      const filePath = normalizeVirtualPath(file.virtualPath);
      return !allSelectedFolderPaths.some((folderPath) => isStrictDescendant(filePath, folderPath));
    })
    .sort((a, b) => a.virtualPath.localeCompare(b.virtualPath));

  if (topLevelFolders.length === 0 && topLevelFiles.length === 0) {
    throw new ItemNotFoundError('No active files or folders found for download');
  }

  const isSingleFolder = topLevelFolders.length === 1 && topLevelFiles.length === 0;
  const isSingleFile = topLevelFolders.length === 0 && topLevelFiles.length === 1;

  const filename = isSingleFolder
    ? sanitizeArchiveFilename(topLevelFolders[0].name)
    : isSingleFile
      ? sanitizeArchiveFilename(topLevelFiles[0].name)
      : `Tsubasa~ Download ${formatCompactLocalTimestamp()}.zip`;

  const topLevelPaths = [
    ...topLevelFolders.map((f) => normalizeVirtualPath(f.virtualPath)),
    ...topLevelFiles.map((f) => normalizeVirtualPath(f.virtualPath)),
  ];
  const lcpDir = isSingleFolder
    ? path.posix.dirname(normalizeVirtualPath(topLevelFolders[0].virtualPath))
    : computeLowestCommonParentDir(topLevelPaths);

  // Track occupied paths case-insensitively so Windows and macOS extractors never collide.
  const occupiedLowerPaths = new Set<string>();
  const folderZipPathMap = new Map<string, string>();
  const seenFileIds = new Set<string>();
  const seenFolderPaths = new Set<string>();

  const entries: DownloadArchiveEntry[] = [];
  let fileCount = 0;
  let folderCount = 0;
  let totalBytes = 0;

  const resolveRelSegments = (sourceVirtualPath: string): string[] => {
    const stripped = stripParentPrefix(sourceVirtualPath, lcpDir);
    return stripped.split('/').filter(Boolean);
  };

  for (const folder of topLevelFolders) {
    const sourceFolderPath = normalizeVirtualPath(folder.virtualPath);
    const { lower, upper } = buildDirectoryPrefixBounds(sourceFolderPath);

    const matchingFolders = await db
      .select()
      .from(folders)
      .where(
        and(
          eq(folders.poolId, poolId),
          or(
            eq(folders.virtualPath, sourceFolderPath),
            and(gte(folders.virtualPath, lower), lt(folders.virtualPath, upper))
          )
        )
      )
      .orderBy(asc(folders.virtualPath));

    for (const subFolder of matchingFolders) {
      const subPath = normalizeVirtualPath(subFolder.virtualPath);
      if (subPath !== sourceFolderPath && !isStrictDescendant(subPath, sourceFolderPath)) {
        continue;
      }
      if (seenFolderPaths.has(subPath)) continue;
      seenFolderPaths.add(subPath);

      const relSegments = resolveRelSegments(subPath);
      if (relSegments.length === 0) continue;

      const mappedVirtualPath = ensureSanitizedDirectoryPath(
        relSegments,
        folderZipPathMap,
        occupiedLowerPaths
      );

      entries.push({
        kind: 'directory',
        zipPath: `${toZipRelPath(mappedVirtualPath)}/`,
        sizeBytes: 0,
        mtime: subFolder.updatedAt,
      });
      folderCount += 1;
    }

    const matchingFiles = await db
      .select()
      .from(files)
      .where(
        and(
          eq(files.poolId, poolId),
          eq(files.isTrashed, false),
          or(
            eq(files.virtualPath, sourceFolderPath),
            and(gte(files.virtualPath, lower), lt(files.virtualPath, upper))
          )
        )
      )
      .orderBy(asc(files.virtualPath));

    for (const subFile of matchingFiles) {
      const subPath = normalizeVirtualPath(subFile.virtualPath);
      if (subPath !== sourceFolderPath && !isStrictDescendant(subPath, sourceFolderPath)) {
        continue;
      }
      if (seenFileIds.has(subFile.id)) continue;
      seenFileIds.add(subFile.id);

      const relSegments = resolveRelSegments(subPath);
      if (relSegments.length === 0) continue;

      const parentSegments = relSegments.slice(0, -1);
      const rawFileName = relSegments[relSegments.length - 1];
      const targetParentDir =
        parentSegments.length > 0
          ? ensureSanitizedDirectoryPath(parentSegments, folderZipPathMap, occupiedLowerPaths)
          : '/';
      const safeFileName = sanitizeArchiveSegment(rawFileName, 'file');
      const mappedVirtualPath = allocateCaseInsensitiveUniquePath(
        targetParentDir,
        safeFileName,
        'file',
        occupiedLowerPaths
      );

      entries.push({
        kind: 'file',
        zipPath: toZipRelPath(mappedVirtualPath),
        sizeBytes: subFile.sizeBytes,
        mtime: subFile.updatedAt,
        fileId: subFile.id,
        accountId: subFile.accountId,
        driveFileId: subFile.driveFileId,
      });
      fileCount += 1;
      totalBytes += subFile.sizeBytes;
    }
  }

  for (const file of topLevelFiles) {
    if (seenFileIds.has(file.id)) continue;
    seenFileIds.add(file.id);

    const sourcePath = normalizeVirtualPath(file.virtualPath);
    const relSegments = resolveRelSegments(sourcePath);
    if (relSegments.length === 0) continue;

    const parentSegments = relSegments.slice(0, -1);
    const rawFileName = relSegments[relSegments.length - 1];
    const targetParentDir =
      parentSegments.length > 0
        ? ensureSanitizedDirectoryPath(parentSegments, folderZipPathMap, occupiedLowerPaths)
        : '/';
    const safeFileName = sanitizeArchiveSegment(rawFileName, 'file');
    const mappedVirtualPath = allocateCaseInsensitiveUniquePath(
      targetParentDir,
      safeFileName,
      'file',
      occupiedLowerPaths
    );

    entries.push({
      kind: 'file',
      zipPath: toZipRelPath(mappedVirtualPath),
      sizeBytes: file.sizeBytes,
      mtime: file.updatedAt,
      fileId: file.id,
      accountId: file.accountId,
      driveFileId: file.driveFileId,
    });
    fileCount += 1;
    totalBytes += file.sizeBytes;
  }

  return {
    filename,
    entries,
    fileCount,
    folderCount,
    totalBytes,
  };
}

async function prevalidateDownloadAccounts(entries: readonly DownloadArchiveEntry[]): Promise<void> {
  const accountIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'file' && entry.sizeBytes > 0 && entry.accountId) {
      accountIds.add(entry.accountId);
    }
  }

  if (accountIds.size === 0) {
    return;
  }

  await Promise.all(
    Array.from(accountIds).map(async (accountId) => {
      const record = authPool.getRecord(accountId);
      if (!record || !record.authorized) {
        throw new DownloadAuthError(
          `Drive account "${accountId}" is not authorized. Re-authorize it before downloading.`,
          401,
          'AUTH_REQUIRED'
        );
      }

      try {
        await getAccessToken(accountId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (isAuthInvalidError(err) || message.includes('not registered in auth pool')) {
          throw new DownloadAuthError(
            `Authorization expired or invalid for Drive account "${accountId}". Re-authorize it before downloading.`,
            401,
            'AUTH_REQUIRED'
          );
        }
        throw new DownloadAuthError(
          `Failed to validate Google Drive authorization for "${accountId}": ${message}`,
          502,
          'UPSTREAM_ERROR'
        );
      }
    })
  );
}

export async function createDownloadArchiveTicket(
  poolId: number,
  items: ShareTargetInput[]
): Promise<CreateDownloadTicketResult> {
  const resolved = await resolveDownloadSelection(poolId, items);
  await prevalidateDownloadAccounts(resolved.entries);

  const zipPlan = calculateZipLayout(resolved.entries);
  const nowMs = Date.now();
  sweepExpiredTickets(nowMs);

  while (activeTickets.size >= MAX_ACTIVE_TICKETS) {
    const oldestKey = activeTickets.keys().next().value;
    if (!oldestKey) break;
    activeTickets.delete(oldestKey);
  }

  const ticketId = randomBytes(24).toString('base64url');
  const ticket: DownloadArchiveTicket = {
    ticket: ticketId,
    poolId,
    filename: resolved.filename,
    contentLength: zipPlan.contentLength,
    fileCount: resolved.fileCount,
    folderCount: resolved.folderCount,
    totalBytes: resolved.totalBytes,
    zipPlan,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + TICKET_TTL_MS,
  };
  activeTickets.set(ticketId, ticket);
  ensureSweepTimerStarted();

  return {
    ticket: ticket.ticket,
    filename: ticket.filename,
    contentLength: ticket.contentLength,
    fileCount: ticket.fileCount,
    folderCount: ticket.folderCount,
    totalBytes: ticket.totalBytes,
  };
}

export function getDownloadArchiveTicket(ticketId: string): DownloadArchiveTicket | null {
  const ticket = activeTickets.get(ticketId);
  if (!ticket) return null;
  if (Date.now() >= ticket.expiresAtMs) {
    activeTickets.delete(ticketId);
    return null;
  }
  return ticket;
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;

interface DriveDownloadHttpError extends Error {
  status?: number;
  reason?: string;
  errors?: unknown[];
  response?: {
    status: number;
    headers: Headers;
    data?: Record<string, unknown>;
  };
}

async function readBoundedErrorBody(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) {
    return '';
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      const remaining = MAX_ERROR_BODY_BYTES - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch (err) {
    if (signal.aborted) {
      throw signal.reason ?? err;
    }
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  return chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
}

async function buildDriveDownloadHttpError(
  res: Response,
  zipPath: string,
  signal: AbortSignal
): Promise<DriveDownloadHttpError> {
  const rawBody = (await readBoundedErrorBody(res, signal)).trim();
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Download aborted', 'AbortError');
  }

  let parsedData: Record<string, unknown> | undefined;
  if (rawBody.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedData = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON error bodies and rely on HTTP status and headers.
    }
  }

  const errorField = parsedData?.error;
  const errorObj =
    errorField && typeof errorField === 'object' && !Array.isArray(errorField)
      ? (errorField as { errors?: unknown; message?: unknown; status?: unknown })
      : null;

  const errors = Array.isArray(errorObj?.errors) ? errorObj.errors : undefined;

  let reason: string | undefined;
  if (errors) {
    for (const item of errors) {
      if (item && typeof item === 'object' && typeof (item as { reason?: unknown }).reason === 'string') {
        const candidate = (item as { reason: string }).reason.trim();
        if (candidate) {
          reason = candidate;
          break;
        }
      }
    }
  }
  if (!reason && typeof errorField === 'string' && errorField.trim()) {
    reason = errorField.trim();
  }

  const detailMessage =
    typeof errorObj?.message === 'string' && errorObj.message.trim()
      ? errorObj.message.trim()
      : typeof parsedData?.error_description === 'string' && parsedData.error_description.trim()
        ? parsedData.error_description.trim()
        : undefined;

  const detailSuffix =
    reason && detailMessage
      ? ` (${reason}: ${detailMessage})`
      : reason
        ? ` (${reason})`
        : detailMessage
          ? ` (${detailMessage})`
          : '';

  const err = new Error(
    `Google Drive download failed for "${zipPath}" with status ${res.status}${detailSuffix}`
  ) as DriveDownloadHttpError;
  err.status = res.status;
  err.response = {
    status: res.status,
    headers: res.headers,
    ...(parsedData ? { data: parsedData } : {}),
  };
  if (errors) {
    err.errors = errors;
  }
  if (reason) {
    err.reason = reason;
  }
  return err;
}

async function openDriveEntryStream(
  entry: DownloadArchiveEntry,
  signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> {
  if (!entry.accountId || !entry.driveFileId) {
    throw new Error(`Missing Drive metadata for ZIP entry "${entry.zipPath}"`);
  }

  const accountId = entry.accountId;
  const driveFileId = entry.driveFileId;

  const driveRes = await withDriveRetry(
    async () => {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('Download aborted', 'AbortError');
      }

      const accessToken = await getAccessToken(accountId);
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('Download aborted', 'AbortError');
      }

      const res = await fetch(
        buildDriveMediaDownloadUrl(driveFileId),
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal,
        }
      );

      if (!res.ok || !res.body) {
        throw await buildDriveDownloadHttpError(res, entry.zipPath, signal);
      }

      return res;
    },
    { maxRetries: 3, baseDelayMs: 400, signal, label: 'downloadArchive.openDriveEntryStream' }
  );

  const reader = driveRes.body!.getReader();
  let bytesStreamed = 0;
  let recorded = false;

  const flushTransferLog = () => {
    if (recorded || bytesStreamed <= 0) {
      return;
    }
    recorded = true;
    void recordTransfer(accountId, 'download', bytesStreamed).catch((err) => {
      console.warn(`Failed to record archive download transfer for ${entry.fileId ?? entry.zipPath}:`, err);
    });
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          flushTransferLog();
          controller.close();
          return;
        }
        bytesStreamed += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        flushTransferLog();
        controller.error(err);
      }
    },
    async cancel(reason) {
      flushTransferLog();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export function openDownloadArchiveStream(
  ticket: DownloadArchiveTicket,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  return createStreamingZip(ticket.zipPlan, openDriveEntryStream, signal);
}
