import { CliError, EXIT_CODES } from './errors.js';
import { maskEmail, toAccountRef } from './redact.js';

export const DEFAULT_JSON_PROGRESS_INTERVAL_MS = 1000;
export const DEFAULT_TTY_PROGRESS_INTERVAL_MS = 150;

export interface TableColumn<T> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  format?: (row: T) => string;
}

function padCell(value: string, width: number, align: 'left' | 'right' = 'left'): string {
  return align === 'right' ? value.padStart(width, ' ') : value.padEnd(width, ' ');
}

export function renderTable<T extends Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly TableColumn<T>[],
  options?: { emptyMessage?: string },
): string {
  if (rows.length === 0) {
    return options?.emptyMessage ?? '';
  }
  if (columns.length === 0) {
    return '';
  }

  const widths = columns.map((col) => col.header.length);
  const renderedRows: string[][] = [];

  for (const row of rows) {
    const cells: string[] = [];
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i];
      const raw = col.format ? col.format(row) : row[col.key];
      const text = raw === null || raw === undefined ? '' : String(raw);
      cells.push(text);
      if (text.length > widths[i]) {
        widths[i] = text.length;
      }
    }
    renderedRows.push(cells);
  }

  const headerLine = columns
    .map((col, i) => padCell(col.header, widths[i], col.align))
    .join('  ')
    .trimEnd();

  const separatorLine = columns
    .map((_, i) => '-'.repeat(Math.max(3, widths[i])))
    .join('  ');

  const bodyLines = renderedRows.map((cells) =>
    cells
      .map((cell, i) => padCell(cell, widths[i], columns[i].align))
      .join('  ')
      .trimEnd(),
  );

  return [headerLine, separatorLine, ...bodyLines].join('\n');
}

export function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\r') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsv<T extends Record<string, unknown>>(
  rows: readonly T[],
  fields?: readonly string[],
): string {
  const columns: string[] = [];
  if (fields && fields.length > 0) {
    columns.push(...fields);
  } else {
    const seen = new Set<string>();
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        if (!seen.has(key)) {
          seen.add(key);
          columns.push(key);
        }
      }
    }
  }

  if (columns.length === 0 && rows.length === 0) {
    return '';
  }

  const lines: string[] = [];
  if (columns.length > 0) {
    lines.push(columns.map((col) => escapeCsvField(col)).join(','));
  }

  for (const row of rows) {
    lines.push(columns.map((col) => escapeCsvField(row[col])).join(','));
  }

  return lines.join('\n');
}

export function formatJsonlLine(record: unknown): string {
  return `${JSON.stringify(record)}\n`;
}

const BINARY_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;

export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes) || bytes === 0) {
    return '0 B';
  }
  const sign = bytes < 0 ? '-' : '';
  const precision = Math.max(0, Math.trunc(decimals));
  let scaled = Math.abs(bytes);
  let unitIndex = 0;

  if (scaled < 1024) {
    const roundedBytes = Math.round(scaled);
    if (roundedBytes < 1024) {
      return roundedBytes === 0 ? '0 B' : `${sign}${roundedBytes} B`;
    }
    scaled = roundedBytes / 1024;
    unitIndex = 1;
  } else {
    while (unitIndex < BINARY_UNITS.length - 1 && scaled >= 1024) {
      scaled /= 1024;
      unitIndex += 1;
    }
  }

  let formatted = scaled.toFixed(precision);
  if (unitIndex < BINARY_UNITS.length - 1 && Number(formatted) >= 1024) {
    scaled /= 1024;
    unitIndex += 1;
    formatted = scaled.toFixed(precision);
  }

  return `${sign}${formatted} ${BINARY_UNITS[unitIndex]}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '0ms';
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(ms / 1000);
  if (ms < 3_600_000) {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}m ${s}s`;
  }
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${h}h ${pad2(m)}m ${pad2(s)}s`;
}

export function renderProgressBar(progress: {
  current: number;
  total: number;
  label?: string;
  width?: number;
  speedBytesPerSec?: number;
}): string {
  const width = Math.max(4, Math.trunc(progress.width ?? 20));
  const safeCurrent = Number.isFinite(progress.current) && progress.current > 0 ? progress.current : 0;
  const safeTotal = Number.isFinite(progress.total) && progress.total > 0 ? progress.total : 0;

  const ratio = safeTotal > 0 ? Math.min(1, Math.max(0, safeCurrent / safeTotal)) : 0;
  const filled = Math.round(ratio * width);
  let barBody: string;
  if (filled <= 0) {
    barBody = ' '.repeat(width);
  } else if (filled >= width) {
    barBody = '='.repeat(width);
  } else {
    barBody = `${'='.repeat(filled - 1)}>${' '.repeat(width - filled)}`;
  }

  const pct = `${(ratio * 100).toFixed(1)}%`;
  const counts =
    safeTotal > 0
      ? `${formatBytes(safeCurrent)} / ${formatBytes(safeTotal)}`
      : `${formatBytes(safeCurrent)}`;
  const speed =
    progress.speedBytesPerSec !== undefined &&
    Number.isFinite(progress.speedBytesPerSec) &&
    progress.speedBytesPerSec >= 0
      ? ` (${formatBytes(progress.speedBytesPerSec)}/s)`
      : '';
  const prefix = progress.label ? `${progress.label} ` : '';

  return `${prefix}[${barBody}] ${pct} ${counts}${speed}`;
}

export function formatStderrEvent(event: Record<string, unknown>): string {
  return `${JSON.stringify({ ts: Date.now(), ...event })}\n`;
}

export function parseProgressIntervalMs(raw: string, flagName = '--progress-interval'): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(trimmed);
  if (!match) {
    throw new CliError(
      'USAGE_ERROR',
      `Invalid interval '${raw}' for ${flagName}. Expected non-negative <ms|s> (for example, 1000, 500ms, 5s, or 0).`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }
  const num = Number(match[1]);
  const unit = (match[2] ?? 'ms').toLowerCase();
  const mult = unit === 's' ? 1000 : 1;
  const ms = Math.round(num * mult);
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new CliError(
      'USAGE_ERROR',
      `Invalid interval '${raw}' for ${flagName}. Expected non-negative <ms|s> (for example, 1000, 500ms, 5s, or 0).`,
      { exitCode: EXIT_CODES.USAGE }
    );
  }
  return ms;
}

export function resolveProgressIntervalMs(
  opts: { json: boolean },
  overrideMs?: number
): number {
  if (overrideMs !== undefined) {
    return overrideMs;
  }
  return opts.json ? DEFAULT_JSON_PROGRESS_INTERVAL_MS : DEFAULT_TTY_PROGRESS_INTERVAL_MS;
}

export function formatAccountCell(
  accountId: string | null | undefined,
  showEmails: boolean
): string {
  if (!accountId) {
    return '-';
  }
  const ref = toAccountRef(accountId);
  const label = showEmails ? accountId : maskEmail(accountId);
  return `${ref} (${label})`;
}

export interface PathLimitViolationEntry {
  virtualPath: string;
  byteLength: number;
  maxBytes: number;
  excessBytes: number;
}

export interface PlannedTargetAccountEntry {
  accountId: string;
  filesCount: number;
  bytesAllocated: number;
  headroomBeforeBytes: number;
  headroomAfterBytes: number;
}

export interface RedactedPlannedTargetAccountEntry extends PlannedTargetAccountEntry {
  accountRef: string;
}

export function redactPlannedTargetAccounts(
  entries: readonly PlannedTargetAccountEntry[] | undefined,
  showEmails: boolean
): RedactedPlannedTargetAccountEntry[] {
  return (entries ?? []).map((t) => ({
    ...t,
    accountRef: toAccountRef(t.accountId),
    accountId: showEmails ? t.accountId : maskEmail(t.accountId),
  }));
}

export function renderPathLimitViolationsTable(
  violations: readonly PathLimitViolationEntry[],
  limit = 20
): string {
  const shown = violations.slice(0, Math.max(0, limit));
  const table = renderTable(
    shown.map((v) => ({ ...v })),
    [
      { key: 'virtualPath', header: 'PATH' },
      { key: 'byteLength', header: 'BYTES', align: 'right' },
      { key: 'excessBytes', header: 'OVER BY', align: 'right' },
    ]
  );
  if (violations.length > shown.length) {
    return `${table}\nShowing ${shown.length} of ${violations.length} path limit violation(s).`;
  }
  return table;
}

export function renderPlannedTargetAccountsTable(
  entries: readonly RedactedPlannedTargetAccountEntry[]
): string {
  return renderTable(
    entries.map((e) => ({ ...e })),
    [
      { key: 'accountRef', header: 'REF' },
      { key: 'accountId', header: 'ACCOUNT' },
      { key: 'filesCount', header: 'FILES', align: 'right' },
      {
        key: 'bytesAllocated',
        header: 'BYTES',
        align: 'right',
        format: (r) => formatBytes(r.bytesAllocated),
      },
      {
        key: 'headroomBeforeBytes',
        header: 'HEADROOM BEFORE',
        align: 'right',
        format: (r) => formatBytes(r.headroomBeforeBytes),
      },
      {
        key: 'headroomAfterBytes',
        header: 'HEADROOM AFTER',
        align: 'right',
        format: (r) => formatBytes(r.headroomAfterBytes),
      },
    ]
  );
}
