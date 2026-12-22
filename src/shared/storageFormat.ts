const BYTES_PER_GB = 1024 * 1024 * 1024;
const UNITS = ['GB', 'TB', 'PB'] as const;

export type StorageUnit = (typeof UNITS)[number];

export interface FormattedStorageSize {
  value: string;
  unit: StorageUnit;
}

export function splitStorageSize(bytes: number, decimals = 2): FormattedStorageSize {
  const safeDecimals = Math.max(0, Math.trunc(decimals));
  if (!Number.isFinite(bytes) || bytes === 0) {
    return { value: (0).toFixed(safeDecimals), unit: 'GB' };
  }

  const sign = bytes < 0 ? '-' : '';
  let scaled = Math.abs(bytes) / BYTES_PER_GB;
  let unitIndex = 0;

  while (unitIndex < UNITS.length - 1 && scaled >= 1024) {
    scaled /= 1024;
    unitIndex += 1;
  }

  let formatted = scaled.toFixed(safeDecimals);
  if (unitIndex < UNITS.length - 1 && Number(formatted) >= 1024) {
    scaled /= 1024;
    unitIndex += 1;
    formatted = scaled.toFixed(safeDecimals);
  }

  if (Number(formatted) === 0) {
    return { value: (0).toFixed(safeDecimals), unit: UNITS[unitIndex] };
  }

  return { value: `${sign}${formatted}`, unit: UNITS[unitIndex] };
}

export function formatStorageSize(bytes: number, decimals = 2): string {
  const { value, unit } = splitStorageSize(bytes, decimals);
  return `${value} ${unit}`;
}

export function formatStorageRatio(
  usedBytes: number,
  totalBytes: number,
  options?: { usedDecimals?: number; totalDecimals?: number; totalGbDecimals?: number },
): string {
  const usedDecimals = options?.usedDecimals ?? 2;
  const totalDecimals = options?.totalDecimals ?? usedDecimals;
  const used = splitStorageSize(usedBytes, usedDecimals);
  const totalCandidate =
    options?.totalGbDecimals !== undefined
      ? splitStorageSize(totalBytes, options.totalGbDecimals)
      : splitStorageSize(totalBytes, totalDecimals);
  const total =
    totalCandidate.unit === 'GB'
      ? totalCandidate
      : splitStorageSize(totalBytes, totalDecimals);

  if (used.unit === total.unit) {
    return `${used.value} / ${total.value} ${total.unit}`;
  }
  return `${used.value} ${used.unit} / ${total.value} ${total.unit}`;
}
