import { getParentDir, normalizeVirtualPath } from '../utils/virtualPath.js';
import {
  generateDemoId,
  getDemoBaseName,
  loadDemoState,
  runStoreMutation,
  withDemoWriteLock,
  type DemoFileRecord,
  type DemoFolderRecord,
  type DemoTransferLogRecord,
} from './db.js';

export interface DemoDownloadTargetInput {
  kind: 'file' | 'folder';
  id: string;
}

export type DemoBatchDownloadResult =
  | { ok: true; filename: string }
  | { ok: false; error: string };

interface DemoZipEntry {
  path: string;
  isDirectory: boolean;
  data: Uint8Array;
  mtime: Date;
}

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const ILLEGAL_SEGMENT_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/g;
const textEncoder = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

function buildStoreZip(entries: DemoZipEntry[]): Uint8Array<ArrayBuffer> {
  const prepared = entries.map((entry) => {
    const nameBytes = textEncoder.encode(entry.path);
    const data = entry.isDirectory ? new Uint8Array(0) : entry.data;
    const checksum = data.byteLength > 0 ? crc32(data) : 0;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    return { entry, nameBytes, data, checksum, dosTime, dosDate, offset: 0 };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const item of prepared) {
    item.offset = localTotal;
    localTotal += 30 + item.nameBytes.byteLength + item.data.byteLength;
    centralTotal += 46 + item.nameBytes.byteLength;
  }

  const buffer = new ArrayBuffer(localTotal + centralTotal + 22);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let cursor = 0;

  for (const item of prepared) {
    view.setUint32(cursor, 0x04034b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 0x0800, true);
    view.setUint16(cursor + 8, 0, true);
    view.setUint16(cursor + 10, item.dosTime, true);
    view.setUint16(cursor + 12, item.dosDate, true);
    view.setUint32(cursor + 14, item.checksum, true);
    view.setUint32(cursor + 18, item.data.byteLength, true);
    view.setUint32(cursor + 22, item.data.byteLength, true);
    view.setUint16(cursor + 26, item.nameBytes.byteLength, true);
    view.setUint16(cursor + 28, 0, true);
    cursor += 30;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.byteLength;
    if (item.data.byteLength > 0) {
      out.set(item.data, cursor);
      cursor += item.data.byteLength;
    }
  }

  const centralStart = cursor;
  for (const item of prepared) {
    view.setUint32(cursor, 0x02014b50, true);
    view.setUint16(cursor + 4, 20, true);
    view.setUint16(cursor + 6, 20, true);
    view.setUint16(cursor + 8, 0x0800, true);
    view.setUint16(cursor + 10, 0, true);
    view.setUint16(cursor + 12, item.dosTime, true);
    view.setUint16(cursor + 14, item.dosDate, true);
    view.setUint32(cursor + 16, item.checksum, true);
    view.setUint32(cursor + 20, item.data.byteLength, true);
    view.setUint32(cursor + 24, item.data.byteLength, true);
    view.setUint16(cursor + 28, item.nameBytes.byteLength, true);
    view.setUint16(cursor + 30, 0, true);
    view.setUint16(cursor + 32, 0, true);
    view.setUint16(cursor + 34, 0, true);
    view.setUint16(cursor + 36, 0, true);
    view.setUint32(cursor + 38, item.entry.isDirectory ? 0x10 : 0, true);
    view.setUint32(cursor + 42, item.offset, true);
    cursor += 46;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.byteLength;
  }

  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 4, 0, true);
  view.setUint16(cursor + 6, 0, true);
  view.setUint16(cursor + 8, prepared.length, true);
  view.setUint16(cursor + 10, prepared.length, true);
  view.setUint32(cursor + 12, centralTotal, true);
  view.setUint32(cursor + 16, centralStart, true);
  view.setUint16(cursor + 20, 0, true);

  return out;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatCompactLocalTimestamp(now = new Date()): string {
  const yyyy = String(now.getFullYear()).padStart(4, '0');
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const min = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `${yyyy}${mm}${dd}${hh}${min}${ss}${ms}`;
}

function sanitizeArchiveSegment(raw: string, fallback = 'download'): string {
  let cleaned = raw.replace(ILLEGAL_SEGMENT_CHARS_RE, '_').replace(/[. ]+$/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `${cleaned}_`;
  }
  return cleaned.slice(0, 180);
}

function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

function allocateUniquePath(
  basePath: string,
  isDirectory: boolean,
  occupiedLower: Set<string>
): string {
  const normalized = basePath.replace(/^\/+|\/+$/g, '');
  const key = normalized.toLowerCase();
  if (!occupiedLower.has(key)) {
    occupiedLower.add(key);
    return normalized;
  }

  const slashIdx = normalized.lastIndexOf('/');
  const dirPrefix = slashIdx === -1 ? '' : normalized.slice(0, slashIdx + 1);
  const leaf = slashIdx === -1 ? normalized : normalized.slice(slashIdx + 1);
  const { stem, ext } = isDirectory ? { stem: leaf, ext: '' } : splitExtension(leaf);

  for (let counter = 2; counter < 100_000; counter++) {
    const candidate = `${dirPrefix}${stem} (${counter})${ext}`;
    const candidateKey = candidate.toLowerCase();
    if (!occupiedLower.has(candidateKey)) {
      occupiedLower.add(candidateKey);
      return candidate;
    }
  }

  const fallback = `${dirPrefix}${stem} (${Date.now()})${ext}`;
  occupiedLower.add(fallback.toLowerCase());
  return fallback;
}

function isStrictDescendant(candidatePath: string, folderPath: string): boolean {
  if (folderPath === '/') return candidatePath !== '/';
  return candidatePath.startsWith(`${folderPath}/`);
}

function computeLowestCommonParentDir(paths: string[]): string {
  if (paths.length === 0) return '/';
  const segmentLists = paths.map((p) => {
    const parent = getParentDir(normalizeVirtualPath(p));
    return parent === '/' ? [] : parent.split('/').filter(Boolean);
  });

  const first = segmentLists[0];
  let commonLen = first.length;
  for (let i = 1; i < segmentLists.length; i++) {
    const cur = segmentLists[i];
    commonLen = Math.min(commonLen, cur.length);
    for (let j = 0; j < commonLen; j++) {
      if (first[j] !== cur[j]) {
        commonLen = j;
        break;
      }
    }
  }
  return commonLen === 0 ? '/' : `/${first.slice(0, commonLen).join('/')}`;
}

function stripParentPrefix(virtualPath: string, lcpDir: string): string {
  const normalized = normalizeVirtualPath(virtualPath);
  if (lcpDir === '/') return normalized.replace(/^\/+/, '');
  if (normalized.startsWith(`${lcpDir}/`)) {
    return normalized.slice(lcpDir.length + 1);
  }
  return normalized.replace(/^\/+/, '');
}

function sanitizeRelativePath(relPath: string): string {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => sanitizeArchiveSegment(seg, 'item'))
    .join('/');
}

function buildDemoPlaceholderBytes(file: DemoFileRecord): Uint8Array {
  if (file.sizeBytes <= 0) {
    return new Uint8Array(0);
  }
  if (typeof file.contentText === 'string') {
    return textEncoder.encode(file.contentText);
  }
  const lines = [
    'Tsubasa~ Cloud live demo placeholder file',
    `Name: ${file.name}`,
    `Path: ${file.virtualPath}`,
    `Recorded size: ${file.sizeBytes} bytes`,
    'No real file bytes are stored in this browser demo.',
  ];
  return textEncoder.encode(lines.join('\n') + '\n');
}

function parseEntryDate(iso: string | undefined): Date {
  if (!iso) return new Date();
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export async function runDemoBatchDownload(
  poolId: number,
  items: DemoDownloadTargetInput[]
): Promise<DemoBatchDownloadResult> {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, error: 'Select at least one file or folder to download' };
  }

  const state = await loadDemoState();
  const poolFiles = state.files.filter((f) => f.poolId === poolId && !f.isTrashed);
  const poolFolders = state.folders.filter((f) => f.poolId === poolId);

  const selectedFilesById = new Map<string, DemoFileRecord>();
  const selectedFoldersByPath = new Map<string, DemoFolderRecord>();

  for (const item of items) {
    if (!item?.id) continue;
    if (item.kind === 'file') {
      const found = poolFiles.find((f) => f.id === item.id || f.virtualPath === item.id);
      if (found) selectedFilesById.set(found.id, found);
    } else if (item.kind === 'folder') {
      const found = poolFolders.find((f) => f.id === item.id || f.virtualPath === item.id);
      if (found) selectedFoldersByPath.set(normalizeVirtualPath(found.virtualPath), found);
    }
  }

  const allSelectedFolderPaths = Array.from(selectedFoldersByPath.keys());
  const topLevelFolders = Array.from(selectedFoldersByPath.values()).filter((folder) => {
    const folderPath = normalizeVirtualPath(folder.virtualPath);
    return !allSelectedFolderPaths.some(
      (otherPath) => otherPath !== folderPath && isStrictDescendant(folderPath, otherPath)
    );
  });
  const topLevelFiles = Array.from(selectedFilesById.values()).filter((file) => {
    const filePath = normalizeVirtualPath(file.virtualPath);
    return !allSelectedFolderPaths.some((folderPath) => isStrictDescendant(filePath, folderPath));
  });

  if (topLevelFolders.length === 0 && topLevelFiles.length === 0) {
    return { ok: false, error: 'No matching active items found to download' };
  }

  const isSingleFolder = topLevelFolders.length === 1 && topLevelFiles.length === 0;
  const isSingleFile = topLevelFiles.length === 1 && topLevelFolders.length === 0;
  const archiveFilename = isSingleFolder
    ? `${sanitizeArchiveSegment(topLevelFolders[0].name || getDemoBaseName(topLevelFolders[0].virtualPath))}.zip`
    : isSingleFile
      ? `${sanitizeArchiveSegment(topLevelFiles[0].name || getDemoBaseName(topLevelFiles[0].virtualPath))}.zip`
      : `Tsubasa~ Download ${formatCompactLocalTimestamp()}.zip`;

  const topLevelPaths = [
    ...topLevelFolders.map((f) => normalizeVirtualPath(f.virtualPath)),
    ...topLevelFiles.map((f) => normalizeVirtualPath(f.virtualPath)),
  ];
  const lcpDir = isSingleFolder
    ? getParentDir(normalizeVirtualPath(topLevelFolders[0].virtualPath))
    : computeLowestCommonParentDir(topLevelPaths);

  const occupiedLower = new Set<string>();
  const zipEntries: DemoZipEntry[] = [];
  const resolvedFilesForLogs = new Map<string, DemoFileRecord>();

  for (const folder of topLevelFolders) {
    const sourceRoot = normalizeVirtualPath(folder.virtualPath);
    const rawRootRel = isSingleFolder
      ? sanitizeArchiveSegment(folder.name || getDemoBaseName(sourceRoot))
      : sanitizeRelativePath(stripParentPrefix(sourceRoot, lcpDir));
    const mappedRoot = allocateUniquePath(rawRootRel, true, occupiedLower);

    const folderPathMap = new Map<string, string>([[sourceRoot, mappedRoot]]);
    zipEntries.push({
      path: `${mappedRoot}/`,
      isDirectory: true,
      data: new Uint8Array(0),
      mtime: parseEntryDate(folder.updatedAt),
    });

    const descendantFolders = poolFolders
      .filter((f) => isStrictDescendant(normalizeVirtualPath(f.virtualPath), sourceRoot))
      .sort((a, b) => a.virtualPath.length - b.virtualPath.length);

    for (const sub of descendantFolders) {
      const subNorm = normalizeVirtualPath(sub.virtualPath);
      const subRelSuffix = sanitizeRelativePath(subNorm.slice(sourceRoot.length + 1));
      const candidatePath = subRelSuffix ? `${mappedRoot}/${subRelSuffix}` : mappedRoot;
      const mappedSub = allocateUniquePath(candidatePath, true, occupiedLower);
      folderPathMap.set(subNorm, mappedSub);
      zipEntries.push({
        path: `${mappedSub}/`,
        isDirectory: true,
        data: new Uint8Array(0),
        mtime: parseEntryDate(sub.updatedAt),
      });
    }

    const descendantFiles = poolFiles
      .filter((f) => isStrictDescendant(normalizeVirtualPath(f.virtualPath), sourceRoot))
      .sort((a, b) => a.virtualPath.localeCompare(b.virtualPath));

    for (const subFile of descendantFiles) {
      const fileNorm = normalizeVirtualPath(subFile.virtualPath);
      const parentNorm = getParentDir(fileNorm);
      const mappedParent =
        folderPathMap.get(parentNorm) ??
        `${mappedRoot}/${sanitizeRelativePath(parentNorm.slice(sourceRoot.length + 1))}`.replace(/\/+$/, '');
      const safeName = sanitizeArchiveSegment(subFile.name || getDemoBaseName(fileNorm), 'file');
      const mappedFilePath = allocateUniquePath(`${mappedParent}/${safeName}`, false, occupiedLower);
      resolvedFilesForLogs.set(subFile.id, subFile);
      zipEntries.push({
        path: mappedFilePath,
        isDirectory: false,
        data: buildDemoPlaceholderBytes(subFile),
        mtime: parseEntryDate(subFile.updatedAt),
      });
    }
  }

  for (const file of topLevelFiles) {
    const fileNorm = normalizeVirtualPath(file.virtualPath);
    const rawRel = isSingleFile
      ? sanitizeArchiveSegment(file.name || getDemoBaseName(fileNorm), 'file')
      : sanitizeRelativePath(stripParentPrefix(fileNorm, lcpDir));
    const mappedFilePath = allocateUniquePath(rawRel, false, occupiedLower);
    resolvedFilesForLogs.set(file.id, file);
    zipEntries.push({
      path: mappedFilePath,
      isDirectory: false,
      data: buildDemoPlaceholderBytes(file),
      mtime: parseEntryDate(file.updatedAt),
    });
  }

  const zipBytes = buildStoreZip(zipEntries);
  const blob = new Blob([zipBytes], { type: 'application/zip' });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = archiveFilename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

  const nonZeroFiles = Array.from(resolvedFilesForLogs.values()).filter((f) => f.sizeBytes > 0);
  if (nonZeroFiles.length > 0) {
    const nowMs = Date.now();
    await withDemoWriteLock(async () => {
      await runStoreMutation(['transferLogs'], (tx) => {
        const store = tx.objectStore('transferLogs');
        for (const file of nonZeroFiles) {
          const logRecord: DemoTransferLogRecord = {
            id: generateDemoId('tx'),
            accountId: file.accountId,
            transferType: 'download',
            byteCount: file.sizeBytes,
            timestamp: nowMs,
          };
          store.put(logRecord);
        }
      });
    });
  }

  return { ok: true, filename: archiveFilename };
}
