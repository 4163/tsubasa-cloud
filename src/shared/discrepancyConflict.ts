export interface ExpectedConflictTarget {
  source: 'indexed' | 'unindexed';
  fileId: string;
  accountId: string;
  driveFileId: string;
}

export function isExpectedConflictTarget(value: unknown): value is ExpectedConflictTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  return (target.source === 'indexed' || target.source === 'unindexed') &&
    typeof target.fileId === 'string' && (target.source === 'unindexed' || target.fileId.length > 0) &&
    typeof target.accountId === 'string' && target.accountId.length > 0 &&
    typeof target.driveFileId === 'string' && target.driveFileId.length > 0;
}
