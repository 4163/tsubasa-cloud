import type { drive_v3 } from 'googleapis';
import { runBoundedConcurrency, withDriveRetry } from './errors.js';

export const MAX_APP_PROPERTY_BYTES = 124;
export const VIRTUAL_PATH_APP_PROPERTY_KEY = 'tsubasa_virtual_path';
export const MAX_VIRTUAL_PATH_APP_PROPERTY_BYTES =
  MAX_APP_PROPERTY_BYTES - Buffer.byteLength(VIRTUAL_PATH_APP_PROPERTY_KEY, 'utf8');

export interface VirtualPathLimitViolation {
  virtualPath: string;
  byteLength: number;
  maxBytes: number;
  excessBytes: number;
}

export class PathLimitExceededError extends Error {
  readonly code = 'PATH_TOO_LONG' as const;
  readonly maxBytes: number;
  readonly violations: VirtualPathLimitViolation[];
  readonly hint: string;

  constructor(violations: VirtualPathLimitViolation[], maxBytes = MAX_VIRTUAL_PATH_APP_PROPERTY_BYTES) {
    const first = violations[0];
    const message =
      violations.length === 1 && first
        ? `Virtual path "${first.virtualPath}" is ${first.byteLength} UTF-8 bytes, exceeding Google Drive's ${maxBytes}-byte appProperties limit by ${first.excessBytes} byte(s).`
        : `${violations.length} virtual path(s) exceed Google Drive's ${maxBytes}-byte UTF-8 appProperties limit (e.g. "${first?.virtualPath ?? ''}" is ${first?.byteLength ?? 0} bytes).`;
    super(message);
    this.name = 'PathLimitExceededError';
    this.maxBytes = maxBytes;
    this.violations = violations;
    this.hint = `Shorten the offending folder or file names so each virtual path fits within ${maxBytes} UTF-8 bytes (Google Drive allows 124 bytes total for key + value).`;
  }
}

export function getVirtualPathAppPropertyBytes(virtualPath: string): number {
  return Buffer.byteLength(virtualPath, 'utf8');
}

export function checkVirtualPathAppPropertyLimit(virtualPath: string): VirtualPathLimitViolation | null {
  const byteLength = getVirtualPathAppPropertyBytes(virtualPath);
  if (byteLength <= MAX_VIRTUAL_PATH_APP_PROPERTY_BYTES) {
    return null;
  }
  return {
    virtualPath,
    byteLength,
    maxBytes: MAX_VIRTUAL_PATH_APP_PROPERTY_BYTES,
    excessBytes: byteLength - MAX_VIRTUAL_PATH_APP_PROPERTY_BYTES,
  };
}

export function collectVirtualPathLimitViolations(
  virtualPaths: Iterable<string>
): VirtualPathLimitViolation[] {
  const seen = new Set<string>();
  const violations: VirtualPathLimitViolation[] = [];
  for (const virtualPath of virtualPaths) {
    if (seen.has(virtualPath)) continue;
    seen.add(virtualPath);
    const violation = checkVirtualPathAppPropertyLimit(virtualPath);
    if (violation) {
      violations.push(violation);
    }
  }
  return violations;
}

export function assertVirtualPathAppPropertyLimits(virtualPaths: Iterable<string>): void {
  const violations = collectVirtualPathLimitViolations(virtualPaths);
  if (violations.length > 0) {
    throw new PathLimitExceededError(violations);
  }
}

export const CLEARED_TSUBASA_APP_PROPERTIES = {
  tsubasa_managed: null,
  tsubasa_virtual_path: null,
  tsubasa_virtual_id: null,
  tsubasa_checksum: null,
} as const;

export interface TsubasaAppPropertiesOptions {
  virtualPath: string;
  virtualId: string;
  checksum?: string | null;
  includeChecksum?: boolean;
}

export function buildTsubasaAppProperties(options: TsubasaAppPropertiesOptions): Record<string, string> {
  const props: Record<string, string> = {
    tsubasa_managed: 'true',
    tsubasa_virtual_path: options.virtualPath,
    tsubasa_virtual_id: options.virtualId,
  };
  if (options.includeChecksum || 'checksum' in options) {
    props.tsubasa_checksum = options.checksum || '';
  }
  return props;
}

export async function clearOrphanAppProperties(
  drive: drive_v3.Drive,
  orphanDriveIds: string[]
): Promise<void> {
  await runBoundedConcurrency(orphanDriveIds, 5, async (orphanId) => {
    try {
      await withDriveRetry(() =>
        drive.files.update({
          fileId: orphanId,
          requestBody: {
            appProperties: CLEARED_TSUBASA_APP_PROPERTIES as any,
          },
          supportsAllDrives: false,
        })
      );
    } catch (err) {
      console.warn(`Failed to clear orphan appProperties for ${orphanId}:`, err);
    }
  });
}
