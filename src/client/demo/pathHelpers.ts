import { getParentDir, normalizeVirtualPath } from '../utils/virtualPath.js';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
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

export function splitFileNameExtension(fileName: string): { stem: string; ext: string } {
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx <= 0) {
    return { stem: fileName, ext: '' };
  }
  return {
    stem: fileName.slice(0, dotIdx),
    ext: fileName.slice(dotIdx),
  };
}

export function isDescendantPath(candidatePath: string, ancestorPath: string): boolean {
  if (ancestorPath === '/') return candidatePath !== '/';
  return candidatePath.startsWith(`${ancestorPath}/`);
}

export function computeLowestCommonParentDir(paths: string[]): string {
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
