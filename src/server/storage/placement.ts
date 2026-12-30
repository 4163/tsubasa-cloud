import path from 'node:path';
import { db, buildDirectoryPrefixBounds, chunkArray } from '../db/index.js';
import { accounts, files } from '../db/schema.js';
import { eq, and, gte, lt, sql, not, inArray, asc } from 'drizzle-orm';
import {
  calculateHeadroom,
  applyInFlightReservation,
  type CapacityRelease,
  getInFlightAccountReservationsSnapshot,
  getTransferStatsByAccountMapSync,
  isOverCeiling,
  MAX_SINGLE_FILE_BYTES,
  MAX_SINGLE_FILE_LABEL,
  reserveAccountCapacity,
  resetInFlightAccountReservationsForTests,
  SAFETY_BUFFER_LABEL,
  type AccountTransferStats,
} from './quota.js';
import { normalizeVirtualPath } from '../virtualPath.js';
import { formatStorageSize } from '../../shared/storageFormat.js';

export {
  getInFlightAccountReservationsSnapshot,
  reserveAccountCapacity,
  resetInFlightAccountReservationsForTests,
};

export class FileExceedsCeilingError extends Error {
  constructor(sizeBytes: number) {
    super(`File size (${formatStorageSize(sizeBytes)}) exceeds single-account ceiling of ${MAX_SINGLE_FILE_LABEL}`);
    this.name = 'FileExceedsCeilingError';
  }
}

export type PlacementFailureReason = 'INSUFFICIENT_STORAGE' | 'DAILY_TRANSFER_CAP' | 'TARGET_UNAVAILABLE';

export class InsufficientStorageError extends Error {
  constructor(
    message = 'No account in pool has sufficient headroom',
    readonly reason: PlacementFailureReason = 'INSUFFICIENT_STORAGE'
  ) {
    super(message);
    this.name = 'InsufficientStorageError';
  }
}

export interface CandidateAccount {
  id: string;
  email: string;
  headroomBytes: number;
  transferStats: AccountTransferStats;
  isOverCeiling?: boolean;
}

export interface PlacementDecision {
  accountId: string;
  virtualPath: string;
  sizeBytes: number;
  reason: 'folder_affinity' | 'best_fit';
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

export interface BatchPlacementPlan {
  totalFiles: number;
  totalBytes: number;
  decisions: PlacementDecision[];
  accountAllocations: Record<string, { filesCount: number; bytesAllocated: number }>;
}

export interface PlacementItem {
  virtualPath: string;
  sizeBytes: number;
}

export type UploadConflictAction = 'skip' | 'replace' | 'keep_both';

export interface UploadPlacementRequestItem extends PlacementItem {
  conflictAction?: UploadConflictAction;
}

export interface ExistingPoolFileSummary {
  id: string;
  virtualPath: string;
  name: string;
  sizeBytes: number;
  hash: string | null;
  accountId: string;
  updatedAt: number;
}

export interface UploadBatchPlacementPlan extends BatchPlacementPlan {
  replacedBytes: number;
  netStorageDeltaBytes: number;
  conflicts: Record<string, ExistingPoolFileSummary>;
}

export function assertValidFileSize(sizeBytes: number): void {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    throw new Error(`Invalid file size: ${sizeBytes}`);
  }
  if (sizeBytes > MAX_SINGLE_FILE_BYTES) {
    throw new FileExceedsCeilingError(sizeBytes);
  }
}

export function getEligibleAccountsSync(
  poolId = 1,
  nowMs = Date.now(),
  excludedAccountIds?: ReadonlySet<string>
): CandidateAccount[] {
  const rows = db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.poolId, poolId),
        not(eq(accounts.syncState, 'error')),
        eq(accounts.isDisabled, false)
      )
    )
    .orderBy(asc(accounts.id))
    .all();
  const allAccounts = excludedAccountIds ? rows.filter((account) => !excludedAccountIds.has(account.id)) : rows;

  const transferStatsByAccount = getTransferStatsByAccountMapSync(
    allAccounts.map((acc) => acc.id),
    nowMs
  );

  const candidates: CandidateAccount[] = [];

  for (const acc of allAccounts) {
    const rawHeadroom = calculateHeadroom(acc.quotaLimitBytes, acc.quotaUsedBytes);
    const rawTransferStats = transferStatsByAccount.get(acc.id)!;
    const { headroomBytes, transferStats } = applyInFlightReservation(
      acc.id,
      rawHeadroom,
      rawTransferStats
    );

    candidates.push({
      id: acc.id,
      email: acc.email,
      headroomBytes,
      transferStats,
      isOverCeiling: isOverCeiling(acc.quotaLimitBytes, acc.quotaUsedBytes),
    });
  }

  return candidates;
}

export async function getEligibleAccounts(
  poolId = 1,
  nowMs = Date.now()
): Promise<CandidateAccount[]> {
  return getEligibleAccountsSync(poolId, nowMs);
}

export interface PoolFolderAffinityMap {
  getAffinityAccounts(normalizedPath: string): string[];
  getAffinityAccountsForDirectory(dirPath: string): string[];
  recordAssignment(virtualPath: string, accountId: string): void;
}

function normalizeAffinityDirectory(startDir: string): string {
  if (!startDir || startDir === '.') return '';
  return startDir.replace(/\/+$/, '') || '/';
}

function getAffinityAccountsForDirectory(
  dirCounts: Map<string, Map<string, number>>,
  startDir: string
): string[] {
  let currentDir = normalizeAffinityDirectory(startDir);
  while (currentDir && currentDir !== '.' && currentDir !== '/') {
    const accountCounts = dirCounts.get(currentDir);
    if (accountCounts && accountCounts.size > 0) {
      return Array.from(accountCounts.entries())
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([accountId]) => accountId);
    }
    currentDir = path.posix.dirname(currentDir);
  }
  return [];
}

function incrementDirectoryCounts(
  dirCounts: Map<string, Map<string, number>>,
  virtualPath: string,
  accountId: string
): void {
  let currentDir = path.posix.dirname(virtualPath);
  while (currentDir && currentDir !== '.' && currentDir !== '/') {
    let accountCounts = dirCounts.get(currentDir);
    if (!accountCounts) {
      accountCounts = new Map<string, number>();
      dirCounts.set(currentDir, accountCounts);
    }
    accountCounts.set(accountId, (accountCounts.get(accountId) ?? 0) + 1);

    currentDir = path.posix.dirname(currentDir);
  }
}

export async function buildPoolFolderAffinityMap(poolId: number): Promise<PoolFolderAffinityMap> {
  const dirCounts = new Map<string, Map<string, number>>();
  const rows = await db
    .select({
      virtualPath: files.virtualPath,
      accountId: files.accountId,
    })
    .from(files)
    .where(and(eq(files.poolId, poolId), eq(files.isTrashed, false)));

  for (const row of rows) {
    incrementDirectoryCounts(dirCounts, row.virtualPath, row.accountId);
  }

  return {
    getAffinityAccounts(normalizedPath: string): string[] {
      return getAffinityAccountsForDirectory(dirCounts, path.posix.dirname(normalizedPath));
    },
    getAffinityAccountsForDirectory(dirPath: string): string[] {
      return getAffinityAccountsForDirectory(dirCounts, dirPath);
    },
    recordAssignment(virtualPath: string, accountId: string): void {
      incrementDirectoryCounts(dirCounts, virtualPath, accountId);
    },
  };
}

function findFolderAffinityAccountsForDirectorySync(
  startDir: string,
  poolId = 1
): string[] {
  let currentDir = normalizeAffinityDirectory(startDir);

  while (currentDir && currentDir !== '.' && currentDir !== '/') {
    const { lower, upper } = buildDirectoryPrefixBounds(currentDir);

    const affinityRows = db
      .select({
        accountId: files.accountId,
        fileCount: sql<number>`count(*)`,
      })
      .from(files)
      .where(
        and(
          eq(files.poolId, poolId),
          eq(files.isTrashed, false),
          gte(files.virtualPath, lower),
          lt(files.virtualPath, upper)
        )
      )
      .groupBy(files.accountId)
      .orderBy(sql`count(*) DESC`, asc(files.accountId))
      .all();

    if (affinityRows.length > 0) {
      return affinityRows.map((r) => r.accountId);
    }

    currentDir = path.posix.dirname(currentDir);
  }

  return [];
}

function findFolderAffinityAccountsSync(normalizedPath: string, poolId = 1): string[] {
  return findFolderAffinityAccountsForDirectorySync(path.posix.dirname(normalizedPath), poolId);
}

export async function findFolderAffinityAccounts(normalizedPath: string, poolId = 1): Promise<string[]> {
  return findFolderAffinityAccountsSync(normalizedPath, poolId);
}

export function pickBestFitCandidate(
  eligible: readonly CandidateAccount[],
  requiredBytes: number,
  getEffectiveHeadroom: (accId: string, baseHeadroom: number) => number
): CandidateAccount {
  let bestCandidate = eligible[0];
  let minDifference = getEffectiveHeadroom(bestCandidate.id, bestCandidate.headroomBytes) - requiredBytes;

  for (let i = 1; i < eligible.length; i++) {
    const cand = eligible[i];
    const diff = getEffectiveHeadroom(cand.id, cand.headroomBytes) - requiredBytes;
    if (diff < minDifference || (diff === minDifference && cand.id < bestCandidate.id)) {
      minDifference = diff;
      bestCandidate = cand;
    }
  }

  return bestCandidate;
}

function commitCandidateDecision(
  account: CandidateAccount,
  virtualPath: string,
  sizeBytes: number,
  reason: 'folder_affinity' | 'best_fit',
  getEffectiveHeadroom: (accId: string, baseHeadroom: number) => number,
  getEffectiveBudget: (accId: string, baseBudget: number) => number,
  simulatedHeadrooms?: Map<string, number>,
  simulatedTransferBudgets?: Map<string, number>
): PlacementDecision {
  const before = getEffectiveHeadroom(account.id, account.headroomBytes);
  const after = before - sizeBytes;
  if (simulatedHeadrooms) {
    simulatedHeadrooms.set(account.id, after);
  }
  if (simulatedTransferBudgets) {
    const curBudget = getEffectiveBudget(account.id, account.transferStats.remainingUploadBytes24h);
    simulatedTransferBudgets.set(account.id, curBudget - sizeBytes);
  }

  return {
    accountId: account.id,
    virtualPath,
    sizeBytes,
    reason,
    headroomBeforeBytes: before,
    headroomAfterBytes: after,
  };
}

function selectPlacementFromCandidatesSync(
  item: PlacementItem,
  candidates: readonly CandidateAccount[],
  simulatedHeadrooms?: Map<string, number>,
  simulatedTransferBudgets?: Map<string, number>,
  poolId?: number,
  affinityMap?: PoolFolderAffinityMap
): PlacementDecision {
  assertValidFileSize(item.sizeBytes);
  const normalizedPath = normalizeVirtualPath(item.virtualPath);

  const getEffectiveHeadroom = (accId: string, baseHeadroom: number) => {
    if (simulatedHeadrooms && simulatedHeadrooms.has(accId)) {
      return simulatedHeadrooms.get(accId)!;
    }
    return baseHeadroom;
  };

  const getEffectiveBudget = (accId: string, baseBudget: number) => {
    if (simulatedTransferBudgets && simulatedTransferBudgets.has(accId)) {
      return simulatedTransferBudgets.get(accId)!;
    }
    return baseBudget;
  };

  const eligible = candidates.filter((cand) => {
    if (cand.isOverCeiling) return false;
    const effectiveHeadroom = getEffectiveHeadroom(cand.id, cand.headroomBytes);
    const effectiveBudget = getEffectiveBudget(cand.id, cand.transferStats.remainingUploadBytes24h);
    const hasHeadroom = effectiveHeadroom >= item.sizeBytes;
    const hasDailyBudget = effectiveBudget >= item.sizeBytes;
    return hasHeadroom && hasDailyBudget;
  });

  if (eligible.length === 0) {
    const hasSpaceAccount = candidates.some(
      (c) => !c.isOverCeiling && getEffectiveHeadroom(c.id, c.headroomBytes) >= item.sizeBytes
    );
    if (hasSpaceAccount) {
      throw new InsufficientStorageError(
        `All accounts with available headroom have exhausted their Google 750 GB daily transfer quota for ${item.virtualPath} (${item.sizeBytes} bytes)`,
        'DAILY_TRANSFER_CAP'
      );
    }
    throw new InsufficientStorageError(
      `No account has sufficient headroom for ${item.virtualPath} (${item.sizeBytes} bytes)`
    );
  }

  const affinityAccountIds =
    eligible.length > 1
      ? affinityMap
        ? affinityMap.getAffinityAccounts(normalizedPath)
        : poolId !== undefined
          ? findFolderAffinityAccountsSync(normalizedPath, poolId)
          : []
      : [];
  for (const affId of affinityAccountIds) {
    const match = eligible.find((cand) => cand.id === affId);
    if (match) {
      return commitCandidateDecision(
        match,
        normalizedPath,
        item.sizeBytes,
        'folder_affinity',
        getEffectiveHeadroom,
        getEffectiveBudget,
        simulatedHeadrooms,
        simulatedTransferBudgets
      );
    }
  }

  const bestCandidate = pickBestFitCandidate(eligible, item.sizeBytes, getEffectiveHeadroom);
  return commitCandidateDecision(
    bestCandidate,
    normalizedPath,
    item.sizeBytes,
    'best_fit',
    getEffectiveHeadroom,
    getEffectiveBudget,
    simulatedHeadrooms,
    simulatedTransferBudgets
  );
}

export function selectAndReservePlacementForFile(
  item: PlacementItem,
  nowMs = Date.now(),
  poolId = 1,
  excludedAccountIds?: ReadonlySet<string>
): { decision: PlacementDecision; release: CapacityRelease } {
  assertValidFileSize(item.sizeBytes);
  const candidates = getEligibleAccountsSync(poolId, nowMs, excludedAccountIds);
  const decision = selectPlacementFromCandidatesSync(item, candidates, undefined, undefined, poolId);
  const release = reserveAccountCapacity(decision.accountId, item.sizeBytes);
  return { decision, release };
}

export async function selectPlacementForFile(
  item: PlacementItem,
  simulatedHeadrooms?: Map<string, number>,
  nowMs = Date.now(),
  simulatedTransferBudgets?: Map<string, number>,
  poolId = 1
): Promise<PlacementDecision> {
  assertValidFileSize(item.sizeBytes);

  const candidates = getEligibleAccountsSync(poolId, nowMs);
  return selectPlacementFromCandidatesSync(
    item,
    candidates,
    simulatedHeadrooms,
    simulatedTransferBudgets,
    poolId
  );
}

interface IndexedPlacementItem {
  inputIndex: number;
  item: PlacementItem;
}

interface TreeNode {
  name: string;
  fullPath: string;
  files: IndexedPlacementItem[];
  subdirs: Map<string, TreeNode>;
  totalBranchBytes: number;
}

function buildDirectoryTree(items: readonly PlacementItem[], decreasing: boolean): TreeNode {
  const root: TreeNode = {
    name: '/',
    fullPath: '/',
    files: [],
    subdirs: new Map(),
    totalBranchBytes: 0,
  };

  for (let inputIndex = 0; inputIndex < items.length; inputIndex++) {
    const item = items[inputIndex];
    const norm = normalizeVirtualPath(item.virtualPath);
    const dir = path.posix.dirname(norm);
    const segments = dir === '/' ? [] : dir.split('/').filter(Boolean);

    let current = root;
    let accumulated = '';

    for (const seg of segments) {
      accumulated += `/${seg}`;
      if (!current.subdirs.has(seg)) {
        current.subdirs.set(seg, {
          name: seg,
          fullPath: accumulated,
          files: [],
          subdirs: new Map(),
          totalBranchBytes: 0,
        });
      }
      current = current.subdirs.get(seg)!;
    }

    current.files.push({ inputIndex, item: { ...item, virtualPath: norm } });
  }

  function computeBranchSize(node: TreeNode): number {
    let size = 0;
    for (const f of node.files) {
      size += f.item.sizeBytes;
    }
    for (const child of node.subdirs.values()) {
      size += computeBranchSize(child);
    }
    if (decreasing) {
      node.files.sort(compareFileSize);
      node.subdirs = new Map([...node.subdirs].sort(([, a], [, b]) =>
        b.totalBranchBytes - a.totalBranchBytes || comparePaths(a.fullPath, b.fullPath)));
    }
    node.totalBranchBytes = size;
    return size;
  }

  computeBranchSize(root);
  return root;
}

export interface IndexedBatchPlacementPlan extends BatchPlacementPlan {
  decisionByInputIndex: PlacementDecision[];
}

export async function simulateBatchPlacementIndexed(
  items: readonly PlacementItem[],
  candidates: readonly CandidateAccount[],
  poolId?: number
): Promise<IndexedBatchPlacementPlan> {
  return placeDirectoryBranches(items, candidates, poolId, false);
}

async function placeDirectoryBranches(
  items: readonly PlacementItem[],
  candidates: readonly CandidateAccount[],
  poolId: number | undefined,
  decreasing: boolean
): Promise<IndexedBatchPlacementPlan> {
  for (const item of items) {
    assertValidFileSize(item.sizeBytes);
  }

  const simulatedHeadrooms = new Map<string, number>();
  const simulatedTransferBudgets = new Map<string, number>();
  for (const c of candidates) {
    simulatedHeadrooms.set(c.id, c.headroomBytes);
    simulatedTransferBudgets.set(c.id, c.transferStats.remainingUploadBytes24h);
  }

  const getEffectiveHeadroom = (accId: string, baseHeadroom: number) =>
    simulatedHeadrooms.get(accId) ?? baseHeadroom;
  const getEffectiveBudget = (accId: string, baseBudget: number) =>
    simulatedTransferBudgets.get(accId) ?? baseBudget;

  const affinityMap =
    poolId !== undefined && candidates.length > 1 ? await buildPoolFolderAffinityMap(poolId) : undefined;

  const decisions: PlacementDecision[] = [];
  const decisionByInputIndex: PlacementDecision[] = new Array(items.length);
  const accountAllocations: Record<string, { filesCount: number; bytesAllocated: number }> = {};

  const recordDecision = (inputIndex: number, decision: PlacementDecision) => {
    decisions.push(decision);
    decisionByInputIndex[inputIndex] = decision;
    if (!accountAllocations[decision.accountId]) {
      accountAllocations[decision.accountId] = { filesCount: 0, bytesAllocated: 0 };
    }
    accountAllocations[decision.accountId].filesCount++;
    accountAllocations[decision.accountId].bytesAllocated += decision.sizeBytes;
    affinityMap?.recordAssignment(decision.virtualPath, decision.accountId);
  };

  const tree = buildDirectoryTree(items, decreasing);

  function placeNode(node: TreeNode): void {
    const eligibleForBranch = candidates.filter((cand) => {
      if (cand.isOverCeiling) return false;
      const effectiveHeadroom = getEffectiveHeadroom(cand.id, cand.headroomBytes);
      const effectiveBudget = getEffectiveBudget(cand.id, cand.transferStats.remainingUploadBytes24h);
      return effectiveHeadroom >= node.totalBranchBytes && effectiveBudget >= node.totalBranchBytes;
    });

    if (eligibleForBranch.length > 0 && node.fullPath !== '/') {
      const affinityIds =
        eligibleForBranch.length > 1
          ? affinityMap
            ? affinityMap.getAffinityAccountsForDirectory(node.fullPath)
            : poolId !== undefined
              ? findFolderAffinityAccountsForDirectorySync(node.fullPath, poolId)
              : []
          : [];
      let targetAccount: CandidateAccount | undefined;
      for (const affId of affinityIds) {
        const match = eligibleForBranch.find((cand) => cand.id === affId);
        if (match) {
          targetAccount = match;
          break;
        }
      }
      let reason: 'folder_affinity' | 'best_fit' = 'folder_affinity';

      if (!targetAccount) {
        reason = 'best_fit';
        targetAccount = pickBestFitCandidate(
          eligibleForBranch,
          node.totalBranchBytes,
          getEffectiveHeadroom
        );
      }

      function assignBranch(branch: TreeNode, target: CandidateAccount): void {
        for (const entry of branch.files) {
          recordDecision(
            entry.inputIndex,
            commitCandidateDecision(
              target,
              entry.item.virtualPath,
              entry.item.sizeBytes,
              reason,
              getEffectiveHeadroom,
              getEffectiveBudget,
              simulatedHeadrooms,
              simulatedTransferBudgets
            )
          );
        }
        for (const child of branch.subdirs.values()) assignBranch(child, target);
      }
      assignBranch(node, targetAccount);
      return;
    }

    const children = [...node.subdirs.values()];
    let childIndex = 0;
    for (const entry of node.files) {
      while (childIndex < children.length && (!decreasing || children[childIndex].totalBranchBytes >= entry.item.sizeBytes)) {
        placeNode(children[childIndex++]);
      }
      const decision = selectPlacementFromCandidatesSync(
        entry.item,
        candidates,
        simulatedHeadrooms,
        simulatedTransferBudgets,
        poolId,
        affinityMap
      );
      recordDecision(entry.inputIndex, decision);
    }
    while (childIndex < children.length) placeNode(children[childIndex++]);
  }

  placeNode(tree);

  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);

  return {
    totalFiles: items.length,
    totalBytes,
    decisions,
    accountAllocations,
    decisionByInputIndex,
  };
}

export interface ImportBatchPlacementResult {
  canPack: boolean;
  failureReason: PlacementFailureReason | null;
  strategyUsed: 'branch' | 'bfd' | 'none';
  decisionByInputIndex: Array<PlacementDecision | null>;
  unplaceableCount: number;
  unplaceableBytes: number;
  accountAllocations: Record<string, { filesCount: number; bytesAllocated: number; projectedHeadroomAfterBytes: number }>;
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFileSize(a: IndexedPlacementItem, b: IndexedPlacementItem): number {
  return b.item.sizeBytes - a.item.sizeBytes ||
    comparePaths(a.item.virtualPath, b.item.virtualPath) || a.inputIndex - b.inputIndex;
}

function bestFitDecreasing(
  items: readonly PlacementItem[],
  candidates: readonly CandidateAccount[]
): Array<PlacementDecision | null> {
  const ordered = items.map((item, inputIndex) => ({ item, inputIndex })).sort(compareFileSize);
  const result = new Array<PlacementDecision | null>(items.length).fill(null);
  const available = candidates.filter((c) => !c.isOverCeiling).map((account) => ({
    account,
    disk: account.headroomBytes,
    budget: account.transferStats.remainingUploadBytes24h,
  }));
  for (const { item, inputIndex } of ordered) {
    let best: typeof available[number] | undefined;
    let smallest = Infinity;
    for (const candidate of available) {
      const capacity = Math.min(candidate.disk, candidate.budget);
      if (capacity < item.sizeBytes) continue;
      if (!best || capacity < smallest || (capacity === smallest && candidate.account.id < best.account.id)) {
        best = candidate;
        smallest = capacity;
      }
    }
    if (!best) continue;
    result[inputIndex] = {
      accountId: best.account.id,
      virtualPath: normalizeVirtualPath(item.virtualPath),
      sizeBytes: item.sizeBytes,
      reason: 'best_fit',
      headroomBeforeBytes: best.disk,
      headroomAfterBytes: best.disk - item.sizeBytes,
    };
    best.disk -= item.sizeBytes;
    best.budget -= item.sizeBytes;
  }
  return result;
}

export async function planImportPlacement(
  items: readonly PlacementItem[],
  candidates: readonly CandidateAccount[],
  poolId: number
): Promise<ImportBatchPlacementResult> {
  async function attempt(accounts: readonly CandidateAccount[]) {
    try {
      const plan = await placeDirectoryBranches(items, accounts, poolId, true);
      return { strategyUsed: 'branch' as const, decisionByInputIndex: plan.decisionByInputIndex };
    } catch (err) {
      if (!(err instanceof InsufficientStorageError)) throw err;
      const decisions = bestFitDecreasing(items, accounts);
      const strategyUsed: ImportBatchPlacementResult['strategyUsed'] = decisions.includes(null) ? 'none' : 'bfd';
      return { strategyUsed, decisionByInputIndex: decisions };
    }
  }
  const { strategyUsed, decisionByInputIndex } = await attempt(candidates);
  const accountAllocations: ImportBatchPlacementResult['accountAllocations'] = {};
  let unplaceableCount = 0;
  let unplaceableBytes = 0;
  for (const [index, decision] of decisionByInputIndex.entries()) {
    if (!decision) {
      unplaceableCount++;
      unplaceableBytes += items[index].sizeBytes;
      continue;
    }
    const allocation = accountAllocations[decision.accountId] ??= {
      filesCount: 0, bytesAllocated: 0, projectedHeadroomAfterBytes: decision.headroomBeforeBytes,
    };
    allocation.filesCount++;
    allocation.bytesAllocated += decision.sizeBytes;
    allocation.projectedHeadroomAfterBytes = Math.min(allocation.projectedHeadroomAfterBytes, decision.headroomAfterBytes);
  }

  let failureReason: PlacementFailureReason | null = null;
  if (unplaceableCount) {
    failureReason = 'INSUFFICIENT_STORAGE';
    if (candidates.some((c) => !c.isOverCeiling && c.transferStats.remainingUploadBytes24h < c.headroomBytes)) {
      const diskOnly = candidates.map((c) => ({
        ...c, transferStats: { ...c.transferStats, remainingUploadBytes24h: c.headroomBytes },
      }));
      if ((await attempt(diskOnly)).strategyUsed !== 'none') failureReason = 'DAILY_TRANSFER_CAP';
    }
  }
  return {
    canPack: unplaceableCount === 0, failureReason, strategyUsed, decisionByInputIndex,
    unplaceableCount, unplaceableBytes, accountAllocations,
  };
}

export async function simulateBatchPlacement(
  items: PlacementItem[],
  candidates: CandidateAccount[],
  poolId?: number
): Promise<BatchPlacementPlan> {
  const { totalFiles, totalBytes, decisions, accountAllocations } =
    await simulateBatchPlacementIndexed(items, candidates, poolId);
  return {
    totalFiles,
    totalBytes,
    decisions,
    accountAllocations,
  };
}

export async function planBatchPlacement(
  items: PlacementItem[],
  nowMs = Date.now(),
  poolId = 1
): Promise<BatchPlacementPlan> {
  const candidates = await getEligibleAccounts(poolId, nowMs);
  return simulateBatchPlacement(items, candidates, poolId);
}

export async function findExistingActiveFilesByPaths(
  poolId: number,
  virtualPaths: string[]
): Promise<Map<string, ExistingPoolFileSummary>> {
  const result = new Map<string, ExistingPoolFileSummary>();
  if (virtualPaths.length === 0) {
    return result;
  }

  const uniquePaths = Array.from(new Set(virtualPaths.map((p) => normalizeVirtualPath(p))));

  for (const chunk of chunkArray(uniquePaths, 400)) {
    const rows = await db
      .select({
        id: files.id,
        virtualPath: files.virtualPath,
        name: files.name,
        sizeBytes: files.sizeBytes,
        hash: files.hash,
        accountId: files.accountId,
        updatedAt: files.updatedAt,
      })
      .from(files)
      .where(and(eq(files.poolId, poolId), eq(files.isTrashed, false), inArray(files.virtualPath, chunk)));

    for (const row of rows) {
      const updatedMs =
        row.updatedAt instanceof Date ? row.updatedAt.getTime() : Number(row.updatedAt) * 1000;
      result.set(row.virtualPath, {
        id: row.id,
        virtualPath: row.virtualPath,
        name: row.name,
        sizeBytes: row.sizeBytes,
        hash: row.hash,
        accountId: row.accountId,
        updatedAt: Number.isFinite(updatedMs) ? updatedMs : 0,
      });
    }
  }

  return result;
}

export async function planUploadBatchWithConflicts(
  items: UploadPlacementRequestItem[],
  nowMs = Date.now(),
  poolId = 1
): Promise<UploadBatchPlacementPlan> {
  for (const item of items) {
    assertValidFileSize(item.sizeBytes);
  }

  const existingByPath = await findExistingActiveFilesByPaths(
    poolId,
    items.map((item) => item.virtualPath)
  );

  const conflicts: Record<string, ExistingPoolFileSummary> = {};
  const itemsToPlace: PlacementItem[] = [];
  let replacedBytes = 0;

  for (const item of items) {
    const normPath = normalizeVirtualPath(item.virtualPath);
    const existing = existingByPath.get(normPath);

    if (existing) {
      conflicts[normPath] = existing;
      if (item.conflictAction === 'replace') {
        replacedBytes += existing.sizeBytes;
        itemsToPlace.push({ virtualPath: normPath, sizeBytes: item.sizeBytes });
      } else if (item.conflictAction === 'keep_both') {
        itemsToPlace.push({ virtualPath: normPath, sizeBytes: item.sizeBytes });
      }
      continue;
    }

    itemsToPlace.push({ virtualPath: normPath, sizeBytes: item.sizeBytes });
  }

  if (itemsToPlace.length === 0) {
    return {
      totalFiles: 0,
      totalBytes: 0,
      replacedBytes: 0,
      netStorageDeltaBytes: 0,
      decisions: [],
      accountAllocations: {},
      conflicts,
    };
  }

  const candidates = await getEligibleAccounts(poolId, nowMs);
  const plan = await simulateBatchPlacement(itemsToPlace, candidates, poolId);
  return {
    ...plan,
    replacedBytes,
    netStorageDeltaBytes: plan.totalBytes - replacedBytes,
    conflicts,
  };
}

function validateAccountCapacity(
  accountId: string,
  account: typeof accounts.$inferSelect | undefined,
  rawTransferStats: AccountTransferStats,
  sizeBytes: number,
  expectedPoolId?: number,
  loggedBytes = 0
): CandidateAccount {
  if (!account) {
    throw new InsufficientStorageError(`Target account ${accountId} not found in database`, 'TARGET_UNAVAILABLE');
  }

  if (expectedPoolId !== undefined && account.poolId !== expectedPoolId) {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" does not belong to Pool ${expectedPoolId}`,
      'TARGET_UNAVAILABLE'
    );
  }

  if (account.isDisabled) {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" is disabled and cannot accept uploads`,
      'TARGET_UNAVAILABLE'
    );
  }

  if (account.syncState === 'error') {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" is in an error state`,
      'TARGET_UNAVAILABLE'
    );
  }

  if (isOverCeiling(account.quotaLimitBytes, account.quotaUsedBytes)) {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" has exceeded its usable storage ceiling`,
      'TARGET_UNAVAILABLE'
    );
  }

  const rawHeadroom = calculateHeadroom(account.quotaLimitBytes, account.quotaUsedBytes);
  const { headroomBytes: headroom, transferStats } = applyInFlightReservation(
    accountId,
    rawHeadroom,
    rawTransferStats
  );

  if (headroom < sizeBytes) {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" has insufficient headroom (${formatStorageSize(headroom)} available, needs ${formatStorageSize(sizeBytes)} to preserve ${SAFETY_BUFFER_LABEL} reserve ceiling)`
    );
  }

  if (transferStats.remainingUploadBytes24h < sizeBytes - loggedBytes) {
    throw new InsufficientStorageError(
      `Drive "${account.displayName || accountId}" has exhausted its Google 750 GB daily transfer quota (${formatStorageSize(transferStats.remainingUploadBytes24h)} remaining)`,
      'DAILY_TRANSFER_CAP'
    );
  }

  return {
    id: account.id,
    email: account.email,
    headroomBytes: headroom,
    transferStats,
    isOverCeiling: false,
  };
}

function validateTargetPlacementSync(
  accountId: string,
  sizeBytes: number,
  nowMs: number,
  expectedPoolId?: number,
  loggedBytes = 0
): CandidateAccount {
  assertValidFileSize(sizeBytes);
  const account = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
  const stats = getTransferStatsByAccountMapSync([accountId], nowMs).get(accountId)!;
  return validateAccountCapacity(accountId, account, stats, sizeBytes, expectedPoolId, loggedBytes);
}

export function validateAndReserveBatchPlacement(
  items: readonly { accountId: string; sizeBytes: number }[],
  expectedPoolId: number,
  nowMs = Date.now()
): CapacityRelease[] {
  const totals = new Map<string, number>();
  for (const { accountId, sizeBytes } of items) {
    assertValidFileSize(sizeBytes);
    totals.set(accountId, (totals.get(accountId) ?? 0) + sizeBytes);
  }

  const ids = Array.from(totals.keys());
  const stats = getTransferStatsByAccountMapSync(ids, nowMs);
  for (const chunk of chunkArray(ids, 400)) {
    const rows = db.select().from(accounts).where(inArray(accounts.id, chunk)).all();
    const byId = new Map(rows.map((account) => [account.id, account]));
    for (const id of chunk) {
      validateAccountCapacity(id, byId.get(id), stats.get(id)!, totals.get(id)!, expectedPoolId);
    }
  }
  return items.map(({ accountId, sizeBytes }) => reserveAccountCapacity(accountId, sizeBytes));
}

export function validateAndReserveTargetPlacement(
  accountId: string,
  sizeBytes: number,
  nowMs = Date.now(),
  expectedPoolId?: number,
  loggedBytes = 0
): { account: CandidateAccount; release: CapacityRelease } {
  const account = validateTargetPlacementSync(accountId, sizeBytes, nowMs, expectedPoolId, loggedBytes);
  const release = reserveAccountCapacity(account.id, sizeBytes, loggedBytes);
  return { account, release };
}

export async function validateTargetPlacement(
  accountId: string,
  sizeBytes: number,
  nowMs = Date.now(),
  expectedPoolId?: number
): Promise<CandidateAccount> {
  return validateTargetPlacementSync(accountId, sizeBytes, nowMs, expectedPoolId);
}

