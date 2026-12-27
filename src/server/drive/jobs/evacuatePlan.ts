import type {
  AccountEvacuationPlan,
  AccountEvacuationPlanTargetSummary,
  VirtualPathLimitViolation,
} from '../../../shared/domainTypes.js';
import { sqlite } from '../../db/index.js';
import {
  FileExceedsCeilingError,
  getEligibleAccounts,
  InsufficientStorageError,
  simulateBatchPlacement,
} from '../../storage/index.js';
import { authPool } from '../core/auth.js';
import { ItemNotFoundError, UploadValidationError } from '../core/errors.js';

export type { AccountEvacuationPlan, AccountEvacuationPlanTargetSummary };
export type AccountEvacuationPlanResult = AccountEvacuationPlan;

export interface PlanAccountEvacuationOptions {
  removeAfterEvacuate?: boolean;
  targetAccountId?: string;
  keepEnabled?: boolean;
  excludeAccountIds?: readonly string[];
}

export function normalizeExcludeAccountIds(excludeAccountIds?: readonly string[]): string[] {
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

function isAccountAuthorized(accountId: string): boolean {
  return Boolean(authPool.getRecord(accountId)?.authorized);
}

export async function resolveEvacuationCandidates(
  sourceAccountId: string,
  poolId: number,
  targetAccountId?: string,
  excludeAccountIds?: readonly string[]
) {
  authPool.ensureScanned();
  const normalizedExcludes = normalizeExcludeAccountIds(excludeAccountIds);
  const excludedSet = new Set<string>(normalizedExcludes);

  if (targetAccountId) {
    if (targetAccountId === sourceAccountId) {
      throw new UploadValidationError('Target account must be different from source account');
    }
    if (excludedSet.has(targetAccountId)) {
      throw new UploadValidationError(
        `Target account '${targetAccountId}' cannot be included in excludeAccountIds`
      );
    }

    const targetRow = sqlite
      .prepare('SELECT id, pool_id as poolId, is_disabled as isDisabled FROM accounts WHERE id = ? LIMIT 1')
      .get(targetAccountId) as { id: string; poolId: number; isDisabled: number } | undefined;

    if (!targetRow) {
      throw new UploadValidationError(`Target account '${targetAccountId}' not found`);
    }
    if (targetRow.poolId !== poolId) {
      throw new UploadValidationError(
        `Target account '${targetAccountId}' belongs to pool ${targetRow.poolId}, not pool ${poolId}`
      );
    }
    if (targetRow.isDisabled) {
      throw new UploadValidationError(`Target account '${targetAccountId}' is disabled`);
    }
    if (!isAccountAuthorized(targetAccountId)) {
      throw new UploadValidationError(`Target account '${targetAccountId}' is not authorized`);
    }

    const eligible = (await getEligibleAccounts(poolId)).filter((c) => c.id === targetAccountId);
    if (eligible.length === 0) {
      throw new InsufficientStorageError(
        `Target account '${targetAccountId}' has no available storage headroom or daily transfer budget`
      );
    }
    return eligible;
  }

  excludedSet.add(sourceAccountId);
  const otherEligible = (await getEligibleAccounts(poolId)).filter(
    (c) => !excludedSet.has(c.id) && isAccountAuthorized(c.id)
  );
  if (otherEligible.length === 0) {
    throw new InsufficientStorageError(
      'No other active account available in this pool to evacuate files to'
    );
  }
  return otherEligible;
}

export async function planAccountEvacuation(
  accountId: string,
  options: PlanAccountEvacuationOptions = {}
): Promise<AccountEvacuationPlanResult> {
  const {
    removeAfterEvacuate = false,
    targetAccountId,
    keepEnabled = false,
    excludeAccountIds,
  } = options;
  const normalizedExcludes = normalizeExcludeAccountIds(excludeAccountIds);

  if (keepEnabled && removeAfterEvacuate) {
    throw new UploadValidationError('Cannot combine keepEnabled with account removal');
  }
  if (targetAccountId && normalizedExcludes.includes(targetAccountId)) {
    throw new UploadValidationError(
      `Target account '${targetAccountId}' cannot be included in excludeAccountIds`
    );
  }

  const account = sqlite
    .prepare(
      `SELECT id, pool_id as poolId, is_disabled as isDisabled
       FROM accounts WHERE id = ? LIMIT 1`
    )
    .get(accountId) as { id: string; poolId: number; isDisabled: number } | undefined;

  if (!account) {
    throw new ItemNotFoundError(`Account '${accountId}' not found`);
  }

  const accountFiles = sqlite
    .prepare(
      `SELECT virtual_path as virtualPath, size_bytes as sizeBytes
       FROM files
       WHERE account_id = ?
       ORDER BY size_bytes DESC, virtual_path ASC`
    )
    .all(accountId) as Array<{ virtualPath: string; sizeBytes: number }>;

  const totalItems = accountFiles.length;
  const totalBytes = accountFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const willDisableSource = !removeAfterEvacuate && !keepEnabled && !account.isDisabled;
  const pathLimitViolations: VirtualPathLimitViolation[] = [];

  if (totalItems === 0) {
    if (targetAccountId) {
      await resolveEvacuationCandidates(accountId, account.poolId, targetAccountId, normalizedExcludes);
    }
    return {
      canProceed: true,
      blockedReason: null,
      sourceAccountId: accountId,
      poolId: account.poolId,
      totalItems: 0,
      totalBytes: 0,
      willDisableSource,
      targetAccountSummary: [],
      availableDailyBudgetBytes: 0,
      dailyCapPauseExpected: false,
      pathLimitViolations: [],
    };
  }

  let candidates: Awaited<ReturnType<typeof getEligibleAccounts>> = [];
  let blockedReason: string | null = null;
  try {
    candidates = await resolveEvacuationCandidates(
      accountId,
      account.poolId,
      targetAccountId,
      normalizedExcludes
    );
  } catch (err) {
    if (err instanceof InsufficientStorageError) {
      blockedReason = err.message;
    } else {
      throw err;
    }
  }

  const availableDailyBudgetBytes = candidates.reduce(
    (sum, c) => sum + c.transferStats.remainingUploadBytes24h,
    0
  );
  const dailyCapPauseExpected = totalBytes > availableDailyBudgetBytes;
  const targetAccountSummary: AccountEvacuationPlanTargetSummary[] = [];

  if (candidates.length > 0) {
    try {
      const plan = await simulateBatchPlacement(
        accountFiles.map((f) => ({ virtualPath: f.virtualPath, sizeBytes: f.sizeBytes })),
        candidates,
        account.poolId
      );
      const candidateById = new Map(candidates.map((c) => [c.id, c]));
      const allocMap = new Map<string, { filesCount: number; bytesAllocated: number }>();

      for (const decision of plan.decisions) {
        const cur = allocMap.get(decision.accountId) ?? { filesCount: 0, bytesAllocated: 0 };
        cur.filesCount += 1;
        cur.bytesAllocated += decision.sizeBytes;
        allocMap.set(decision.accountId, cur);
      }

      for (const [accId, alloc] of allocMap.entries()) {
        const cand = candidateById.get(accId);
        const headroomBeforeBytes = cand?.headroomBytes ?? 0;
        targetAccountSummary.push({
          accountId: accId,
          filesCount: alloc.filesCount,
          bytesAllocated: alloc.bytesAllocated,
          headroomBeforeBytes,
          headroomAfterBytes: Math.max(0, headroomBeforeBytes - alloc.bytesAllocated),
        });
      }
      targetAccountSummary.sort(
        (a, b) => b.bytesAllocated - a.bytesAllocated || a.accountId.localeCompare(b.accountId)
      );
    } catch (err) {
      if (err instanceof InsufficientStorageError || err instanceof FileExceedsCeilingError) {
        blockedReason = blockedReason ?? err.message;
      } else {
        throw err;
      }
    }
  }

  return {
    canProceed: blockedReason === null,
    blockedReason,
    sourceAccountId: accountId,
    poolId: account.poolId,
    totalItems,
    totalBytes,
    willDisableSource,
    targetAccountSummary,
    availableDailyBudgetBytes,
    dailyCapPauseExpected,
    pathLimitViolations,
  };
}
