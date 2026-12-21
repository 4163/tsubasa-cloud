import type { drive_v3 } from 'googleapis';
import {
  POOL_META_TS_APP_PROPERTY_KEY,
  POOL_NAME_APP_PROPERTY_KEY,
  POOL_SLUG_APP_PROPERTY_KEY,
  POOL_UID_APP_PROPERTY_KEY,
  validatePoolName,
  validatePoolSlug,
} from '../../../shared/poolSlug.js';
import { runBoundedConcurrency, withDriveRetry } from './errors.js';

const POOL_UID_MAX_BYTES = 124 - POOL_UID_APP_PROPERTY_KEY.length;

export interface VirtualPathLimitViolation {
  virtualPath: string;
  byteLength: number;
  maxBytes: number;
  excessBytes: number;
}

export interface PoolMetaAppPropertiesInput {
  name: string;
  slug: string;
  metaUpdatedAt: number;
  poolUid: string | null;
}

export interface ParsedPoolMetaAppProperties {
  name: string;
  slug: string | null;
  metaUpdatedAt: number;
  poolUid: string | null;
}

export const CLEARED_TSUBASA_APP_PROPERTIES = {
  tsubasa_managed: null,
  tsubasa_virtual_path: null,
  tsubasa_folder_path: null,
  tsubasa_virtual_id: null,
  tsubasa_checksum: null,
} as const;

export const CLEARED_POOL_META_APP_PROPERTIES = {
  [POOL_NAME_APP_PROPERTY_KEY]: null,
  [POOL_SLUG_APP_PROPERTY_KEY]: null,
  [POOL_META_TS_APP_PROPERTY_KEY]: null,
  [POOL_UID_APP_PROPERTY_KEY]: null,
} as const;

// Google Drive clears appProperties keys when set to null, but googleapis types values as string.
export function getClearedAppPropertiesRequest(): Record<string, string> {
  return CLEARED_TSUBASA_APP_PROPERTIES as unknown as Record<string, string>;
}

export function getClearedPoolMetaAppPropertiesRequest(): Record<string, string> {
  return CLEARED_POOL_META_APP_PROPERTIES as unknown as Record<string, string>;
}

export function buildPoolMetaAppProperties(
  input: PoolMetaAppPropertiesInput
): Record<string, string> {
  if (!Number.isSafeInteger(input.metaUpdatedAt) || input.metaUpdatedAt <= 0) {
    return {};
  }
  const validatedName = validatePoolName(input.name);
  if (!validatedName.ok) {
    return {};
  }
  const props: Record<string, string> = {
    [POOL_NAME_APP_PROPERTY_KEY]: validatedName.name,
    [POOL_META_TS_APP_PROPERTY_KEY]: String(input.metaUpdatedAt),
  };
  const validatedSlug = validatePoolSlug(input.slug);
  if (validatedSlug.ok) {
    props[POOL_SLUG_APP_PROPERTY_KEY] = validatedSlug.slug;
  }
  const trimmedUid = input.poolUid?.trim();
  if (trimmedUid && Buffer.byteLength(trimmedUid, 'utf8') <= POOL_UID_MAX_BYTES) {
    props[POOL_UID_APP_PROPERTY_KEY] = trimmedUid;
  }
  return props;
}

export function parsePoolMetaAppProperties(
  appProperties?: Record<string, string> | null
): ParsedPoolMetaAppProperties | null {
  if (!appProperties) {
    return null;
  }
  const rawTs = appProperties[POOL_META_TS_APP_PROPERTY_KEY];
  if (typeof rawTs !== 'string' || !/^[1-9]\d*$/.test(rawTs)) {
    return null;
  }
  const metaUpdatedAt = Number(rawTs);
  if (!Number.isSafeInteger(metaUpdatedAt) || metaUpdatedAt <= 0) {
    return null;
  }
  const validatedName = validatePoolName(appProperties[POOL_NAME_APP_PROPERTY_KEY]);
  if (!validatedName.ok) {
    return null;
  }
  const rawSlug = appProperties[POOL_SLUG_APP_PROPERTY_KEY];
  const validatedSlug = typeof rawSlug === 'string' ? validatePoolSlug(rawSlug) : null;
  const rawUid = appProperties[POOL_UID_APP_PROPERTY_KEY];
  const trimmedUid = typeof rawUid === 'string' ? rawUid.trim() : '';
  const poolUid =
    trimmedUid.length > 0 && Buffer.byteLength(trimmedUid, 'utf8') <= POOL_UID_MAX_BYTES
      ? trimmedUid
      : null;

  return {
    name: validatedName.name,
    slug: validatedSlug?.ok ? validatedSlug.slug : null,
    metaUpdatedAt,
    poolUid,
  };
}

export interface TsubasaAppPropertiesOptions {
  virtualId: string;
  checksum?: string | null;
  includeChecksum?: boolean;
}

export function buildTsubasaAppProperties(options: TsubasaAppPropertiesOptions): Record<string, string> {
  const props: Record<string, string> = {
    tsubasa_managed: 'true',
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
            appProperties: getClearedAppPropertiesRequest(),
          },
          supportsAllDrives: false,
        })
      );
    } catch (err) {
      console.warn(`Failed to clear orphan appProperties for ${orphanId}:`, err);
    }
  });
}
