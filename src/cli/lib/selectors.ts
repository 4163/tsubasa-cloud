import {
  RESERVED_POOL_SLUGS,
  deriveUniquePoolSlug,
  slugifyPoolName as sharedSlugifyPoolName,
  validatePoolSlug as sharedValidatePoolSlug,
} from '../../shared/poolSlug.js';
export {
  RESERVED_POOL_SLUGS,
  deriveUniquePoolSlug,
} from '../../shared/poolSlug.js';
export {
  type AccountCandidate,
  AmbiguousAccountSelectorError,
  resolveAccountSelector,
} from '../../shared/redact.js';

const REMOTE_PREFIX_PATTERN = /^([a-zA-Z0-9][a-zA-Z0-9-]{1,62}):\/(.*)$/;
const MALFORMED_REMOTE_PREFIX_PATTERN = /^([a-zA-Z0-9][a-zA-Z0-9-]{1,62}):(.*)$/;

export class InvalidRemoteSelectorError extends Error {
  readonly code = 'USAGE_ERROR' as const;
  readonly exitCode = 2 as const;
  readonly hint: string;

  constructor(message: string, hint: string) {
    super(message);
    this.name = 'InvalidRemoteSelectorError';
    this.hint = hint;
  }
}

export function validatePoolSlug(
  slug: string,
  options?: { allowReserved?: boolean; allowReservedShare?: boolean }
): { ok: true; slug: string } | { ok: false; error: string } {
  const res = sharedValidatePoolSlug(slug, {
    allowReservedShare: options?.allowReservedShare ?? options?.allowReserved,
  });
  if (res.ok) {
    return { ok: true, slug: res.slug };
  }
  if (options?.allowReserved && RESERVED_POOL_SLUGS.has(slug.trim())) {
    return { ok: true, slug: slug.trim() };
  }
  return { ok: false, error: res.error };
}

export function slugifyPoolName(name: string, existingSlugs?: Iterable<string>): string {
  if (existingSlugs) {
    return deriveUniquePoolSlug(name, existingSlugs);
  }
  return sharedSlugifyPoolName(name);
}

export function parseRemoteSelector(input: string): {
  pool?: string;
  path: string;
  isRemote: boolean;
} {
  const match = REMOTE_PREFIX_PATTERN.exec(input);
  if (!match) {
    const malformed = MALFORMED_REMOTE_PREFIX_PATTERN.exec(input);
    if (malformed) {
      const rawPool = malformed[1];
      const rawRest = (malformed[2] ?? '').replace(/^\\+/, '');
      throw new InvalidRemoteSelectorError(
        `Malformed remote selector '${input}': missing leading '/' after ':'.`,
        `Use '${rawPool}:/${rawRest}' (or '/${input}' for a literal path in the default pool).`
      );
    }
    return { path: input, isRemote: false };
  }

  const rawPool = match[1];
  const rawRest = match[2] ?? '';
  if (!rawPool || rawPool.length < 2) {
    return { path: input, isRemote: false };
  }

  const normalizedRest = rawRest.replace(/^\/+/, '');
  const normalizedPath = normalizedRest.length > 0 ? `/${normalizedRest}` : '/';

  return {
    pool: rawPool.toLowerCase(),
    path: normalizedPath,
    isRemote: true,
  };
}
