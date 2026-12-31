import type { DiscrepancyReport, PathConflictDiscrepancy } from './types.js';
import { normalizeVirtualPath } from '../../virtualPath.js';

export const DISCREPANCY_CACHE_TTL_MS = 30_000;

export interface DiscrepancyCacheEntry {
  report: DiscrepancyReport;
  folderPaths?: Set<string>;
  expiresAt: number;
}

export interface InFlightDiscrepancyScan {
  promise: Promise<DiscrepancyReport>;
  controller: AbortController;
  waiterCount: number;
}

export const discrepancyCache = new Map<string, DiscrepancyCacheEntry>();
export const inFlightScans = new Map<string, InFlightDiscrepancyScan>();
export const scanGenerationByAccount = new Map<string, number>();

export interface DiscrepancyCacheDebugSnapshot {
  cachedAccounts: string[];
  inFlightScanAccounts: string[];
}

export function getDiscrepancyCacheDebugSnapshot(): DiscrepancyCacheDebugSnapshot {
  return {
    cachedAccounts: Array.from(discrepancyCache.keys()),
    inFlightScanAccounts: Array.from(inFlightScans.keys()),
  };
}

export function resetDiscrepancyCacheStateForTests(): void {
  for (const entry of inFlightScans.values()) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new DOMException('Discrepancy scan reset', 'AbortError'));
    }
  }
  discrepancyCache.clear();
  inFlightScans.clear();
  scanGenerationByAccount.clear();
}

export function bumpScanGeneration(accountId?: string): void {
  if (accountId) {
    scanGenerationByAccount.set(accountId, (scanGenerationByAccount.get(accountId) ?? 0) + 1);
    return;
  }
  const allAccountIds = new Set([
    ...scanGenerationByAccount.keys(),
    ...discrepancyCache.keys(),
    ...inFlightScans.keys(),
  ]);
  for (const id of allAccountIds) {
    scanGenerationByAccount.set(id, (scanGenerationByAccount.get(id) ?? 0) + 1);
  }
}

export function invalidateDiscrepancyCache(accountId?: string): void {
  if (accountId) {
    discrepancyCache.delete(accountId);
  } else {
    discrepancyCache.clear();
  }
  bumpScanGeneration(accountId);
}

export function getCachedDiscrepancyReport(accountId: string): DiscrepancyReport | null {
  const entry = discrepancyCache.get(accountId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    discrepancyCache.delete(accountId);
    return null;
  }
  return entry.report;
}

export function removeDriveIdFromCachedReport(accountId: string, driveFileId: string): void {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return;
  report.unindexed = report.unindexed.filter((item) => item.driveFileId !== driveFileId);
  report.modified = report.modified.filter((item) => item.driveFileId !== driveFileId);
  report.conflicts = report.conflicts.filter((item) => item.driveFileId !== driveFileId);
  report.overCeiling = report.overCeiling.filter((item) => item.driveFileId !== driveFileId);
  report.missingRemote = report.missingRemote.filter((item) => item.driveFileId !== driveFileId);
}

export function findCachedDiscrepancyItem(
  accountId: string,
  driveFileId: string
): { virtualPath: string; sizeBytes: number; mimeType: string; hash: string | null } | null {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return null;
  const match =
    report.unindexed.find((i) => i.driveFileId === driveFileId) ||
    report.modified.find((i) => i.driveFileId === driveFileId) ||
    report.overCeiling.find((i) => i.driveFileId === driveFileId) ||
    report.conflicts.find((i) => i.driveFileId === driveFileId);
  if (!match) return null;
  return {
    virtualPath: match.virtualPath,
    sizeBytes: match.sizeBytes,
    mimeType: match.mimeType,
    hash: match.hash,
  };
}

export function collectCachedDiscrepancyPaths(accountId: string, excludeDriveFileId?: string): Set<string> {
  const paths = new Set<string>();
  const entry = discrepancyCache.get(accountId);
  if (!entry) return paths;
  if (entry.expiresAt <= Date.now()) {
    discrepancyCache.delete(accountId);
    return paths;
  }
  const { report, folderPaths } = entry;
  for (const list of [report.unindexed, report.modified, report.conflicts, report.overCeiling]) {
    for (const item of list) {
      if (excludeDriveFileId && item.driveFileId === excludeDriveFileId) continue;
      paths.add(normalizeVirtualPath(item.virtualPath));
    }
  }
  if (folderPaths) {
    for (const folderPath of folderPaths) {
      if (folderPath !== '/') {
        paths.add(normalizeVirtualPath(folderPath));
      }
    }
  }
  return paths;
}

export function findCachedSiblingAtPath(
  accountId: string,
  virtualPath: string,
  excludeDriveFileId: string
): { driveFileId: string } | null {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return null;
  const normalizedTarget = normalizeVirtualPath(virtualPath);
  for (const list of [report.unindexed, report.modified]) {
    for (const item of list) {
      if (item.driveFileId !== excludeDriveFileId && normalizeVirtualPath(item.virtualPath) === normalizedTarget) {
        return { driveFileId: item.driveFileId };
      }
    }
  }
  const conflictMatch = report.conflicts.find(
    (item) => item.driveFileId === excludeDriveFileId && normalizeVirtualPath(item.virtualPath) === normalizedTarget
  );
  if (conflictMatch?.existingFile.driveFileId && conflictMatch.existingFile.driveFileId !== excludeDriveFileId) {
    return { driveFileId: conflictMatch.existingFile.driveFileId };
  }
  const otherConflictMatch = report.conflicts.find(
    (item) => item.driveFileId !== excludeDriveFileId && normalizeVirtualPath(item.virtualPath) === normalizedTarget
  );
  if (otherConflictMatch) {
    return { driveFileId: otherConflictMatch.driveFileId };
  }
  return null;
}

export function hasOtherCachedConflictAtPath(
  accountId: string,
  virtualPath: string,
  excludeDriveFileId: string
): boolean {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return false;
  const normalizedTarget = normalizeVirtualPath(virtualPath);
  return report.conflicts.some(
    (item) => item.driveFileId !== excludeDriveFileId && normalizeVirtualPath(item.virtualPath) === normalizedTarget
  );
}

export function findCachedConflictItem(
  accountId: string,
  driveFileId: string
): PathConflictDiscrepancy | null {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return null;
  return report.conflicts.find((item) => item.driveFileId === driveFileId) ?? null;
}

export function getCachedUnindexedConflictTargetDriveIds(accountId: string): Set<string> {
  const ids = new Set<string>();
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return ids;
  for (const conflict of report.conflicts) {
    if (conflict.conflictSource === 'unindexed' && conflict.existingFile.driveFileId) {
      ids.add(conflict.existingFile.driveFileId);
    }
  }
  return ids;
}

export function promoteCachedConflictTarget(
  accountId: string,
  target: { driveFileId: string; fileId: string; virtualPath?: string }
): boolean {
  const report = getCachedDiscrepancyReport(accountId);
  if (!report) return false;
  const normalizedTargetPath = target.virtualPath ? normalizeVirtualPath(target.virtualPath) : null;
  let promoted = false;
  for (const conflict of report.conflicts) {
    if (conflict.conflictSource !== 'unindexed') continue;
    if (conflict.existingFile.driveFileId !== target.driveFileId) continue;
    if (normalizedTargetPath && normalizeVirtualPath(conflict.virtualPath) !== normalizedTargetPath) continue;
    conflict.conflictSource = 'indexed';
    conflict.existingFile.fileId = target.fileId;
    promoted = true;
  }
  return promoted;
}
