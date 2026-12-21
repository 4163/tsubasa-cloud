import path from 'node:path';
import { normalizeVirtualPath } from '../../virtualPath.js';

export interface ShareTargetInput {
  kind: 'file' | 'folder';
  id: string;
}

export function normalizeFolderPath(rawPath: string): string {
  const normalized = normalizeVirtualPath(rawPath);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') || '/' : normalized;
}

export function isStrictDescendant(candidatePath: string, folderPath: string): boolean {
  return folderPath === '/'
    ? candidatePath !== '/'
    : candidatePath.startsWith(`${folderPath}/`);
}

export function stripParentPrefix(virtualPath: string, lcpDir: string): string {
  const normalized = normalizeVirtualPath(virtualPath);
  if (lcpDir === '/') return normalized;
  if (normalized.startsWith(`${lcpDir}/`)) {
    return normalized.slice(lcpDir.length);
  }
  return normalized;
}

export function computeLowestCommonParentDir(paths: string[]): string {
  if (paths.length === 0) return '/';

  const segmentLists = paths.map((p) => {
    const parent = path.posix.dirname(normalizeVirtualPath(p));
    return parent === '/' || parent === '.' ? [] : parent.split('/').filter(Boolean);
  });

  const first = segmentLists[0];
  let commonLen = first.length;

  for (let i = 1; i < segmentLists.length; i++) {
    const current = segmentLists[i];
    commonLen = Math.min(commonLen, current.length);
    for (let j = 0; j < commonLen; j++) {
      if (first[j] !== current[j]) {
        commonLen = j;
        break;
      }
    }
  }

  if (commonLen === 0) return '/';
  return `/${first.slice(0, commonLen).join('/')}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatCompactLocalTimestamp(now = new Date()): string {
  const yyyy = String(now.getFullYear()).padStart(4, '0');
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const min = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return `${yyyy}${mm}${dd}${hh}${min}${ss}${ms}`;
}
