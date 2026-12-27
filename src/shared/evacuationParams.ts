export interface EvacuatePlanBody {
  removeAfter?: boolean;
  removeAfterEvacuate?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: string[];
}

export interface EvacuateExecuteBody extends EvacuatePlanBody {
  wait?: boolean;
}

export type EvacuationParamParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const INVALID_CREDENTIAL_ONLY_POOL_ID_ERROR =
  'credentialOnlyPoolId must be a positive integer';

export function normalizeExcludeAccountIds(
  excludeAccountIds?: readonly string[]
): string[] {
  if (!excludeAccountIds || excludeAccountIds.length === 0) {
    return [];
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const rawId of excludeAccountIds) {
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
  }
  return deduped;
}

export function parseExcludeAccountIdsQuery(
  rawValues: readonly string[] | undefined
): string[] | undefined {
  if (!rawValues || rawValues.length === 0) {
    return undefined;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const rawValue of rawValues) {
    for (const segment of rawValue.split(',')) {
      const trimmed = segment.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped.length > 0 ? deduped : undefined;
}

export function parseCredentialOnlyPoolIdQuery(
  rawValues: readonly string[] | undefined
): EvacuationParamParseResult<number | undefined> {
  if (!rawValues || rawValues.length === 0) {
    return { ok: true, value: undefined };
  }
  if (rawValues.length > 1) {
    return { ok: false, error: INVALID_CREDENTIAL_ONLY_POOL_ID_ERROR };
  }
  const raw = rawValues[0];
  if (!/^\d+$/.test(raw)) {
    return { ok: false, error: INVALID_CREDENTIAL_ONLY_POOL_ID_ERROR };
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { ok: false, error: INVALID_CREDENTIAL_ONLY_POOL_ID_ERROR };
  }
  return { ok: true, value: parsed };
}

export function parseEvacuationRequestBody(
  value: unknown,
  includeWait: false
): EvacuationParamParseResult<EvacuatePlanBody>;
export function parseEvacuationRequestBody(
  value: unknown,
  includeWait: true
): EvacuationParamParseResult<EvacuateExecuteBody>;
export function parseEvacuationRequestBody(
  value: unknown,
  includeWait: boolean
): EvacuationParamParseResult<EvacuatePlanBody | EvacuateExecuteBody>;
export function parseEvacuationRequestBody(
  value: unknown,
  includeWait: boolean
): EvacuationParamParseResult<EvacuatePlanBody | EvacuateExecuteBody> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Invalid JSON request body' };
  }
  const body = value as Record<string, unknown>;
  const removeAfterEvacuate = body.removeAfter === true || body.removeAfterEvacuate === true;
  const keepEnabled = body.keepEnabled === true;

  let targetAccountId: string | undefined;
  if (body.targetAccountId !== undefined && body.targetAccountId !== null) {
    if (typeof body.targetAccountId !== 'string' || !body.targetAccountId.trim()) {
      return { ok: false, error: 'targetAccountId must be a non-empty string' };
    }
    targetAccountId = body.targetAccountId.trim();
  }

  let excludeAccountIds: string[] | undefined;
  if (body.excludeAccountIds !== undefined && body.excludeAccountIds !== null) {
    if (!Array.isArray(body.excludeAccountIds)) {
      return { ok: false, error: 'excludeAccountIds must be an array of non-empty strings' };
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawId of body.excludeAccountIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        return { ok: false, error: 'Each excludeAccountId must be a non-empty string' };
      }
      const trimmed = rawId.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        deduped.push(trimmed);
      }
    }
    if (deduped.length > 0) {
      excludeAccountIds = deduped;
    }
  }

  if (targetAccountId && excludeAccountIds?.includes(targetAccountId)) {
    return {
      ok: false,
      error: `targetAccountId '${targetAccountId}' cannot be included in excludeAccountIds`,
    };
  }

  return {
    ok: true,
    value: {
      removeAfter: removeAfterEvacuate,
      removeAfterEvacuate,
      keepEnabled,
      ...(targetAccountId ? { targetAccountId } : {}),
      ...(excludeAccountIds ? { excludeAccountIds } : {}),
      ...(includeWait ? { wait: body.wait === true } : {}),
    },
  };
}
