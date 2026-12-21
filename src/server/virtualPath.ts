import path from 'node:path';

export function normalizeVirtualPath(rawPath: string): string {
  const normalized = path.posix.normalize(`/${rawPath.replace(/\\/g, '/')}`);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}
