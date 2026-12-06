import path from 'node:path';

/**
 * Normalizes a virtual path to posix format with a leading slash, collapsed
 * separators/dot segments clamped at root '/', and no trailing slash (except '/').
 */
export function normalizeVirtualPath(rawPath: string): string {
  const normalized = path.posix.normalize(`/${rawPath.replace(/\\/g, '/')}`);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}
