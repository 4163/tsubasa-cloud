import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface WriterLockProcessProbe {
  isProcessAlive(pid: number): boolean;
  getProcessExecName(pid: number): string | null | undefined;
  getProcessStartTimeMs(pid: number): number | null | undefined;
}

export interface LockHolderIdentity {
  pid: number;
  startedAt: string;
  command: string;
  execName?: string;
}

const PROCESS_PROBE_TIMEOUT_MS = 2_000;
const WINDOWS_POWERSHELL_PROBE_TIMEOUT_MS = 5_000;
const START_TIME_SKEW_MS = 5_000;

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (pid === process.pid) {
    return true;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM') {
      return true;
    }
    return true;
  }
}

function extractExpectedExecName(holder: Pick<LockHolderIdentity, 'execName' | 'command'>): string | null {
  if (holder.execName && holder.execName.trim().length > 0) {
    return path.basename(holder.execName.trim());
  }

  const command = holder.command.trim();
  if (!command) {
    return null;
  }

  const winExeMatch = /^"?(.+?\.exe)(?:"|\s|$)/i.exec(command);
  if (winExeMatch?.[1]) {
    return path.win32.basename(winExeMatch[1]);
  }

  const quotedMatch = /^"([^"]+)"/.exec(command);
  if (quotedMatch?.[1]) {
    return path.basename(quotedMatch[1]);
  }

  const firstToken = command.split(/\s+/, 1)[0];
  return firstToken ? path.basename(firstToken) : null;
}

function getWindowsProcessImageName(pid: number): string | null | undefined {
  try {
    const output = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      {
        encoding: 'utf8',
        timeout: PROCESS_PROBE_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );

    const lines = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    for (const line of lines) {
      const match = /^"([^"]+)","(\d+)"/.exec(line);
      if (match && Number(match[2]) === pid) {
        return match[1];
      }
    }

    return lines.length > 0 ? null : undefined;
  } catch {
    return undefined;
  }
}

function getWindowsProcessStartTimeMs(pid: number): number | null | undefined {
  try {
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') } else { '__MISSING__' }`,
      ],
      {
        encoding: 'utf8',
        timeout: WINDOWS_POWERSHELL_PROBE_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();

    if (!output) {
      return undefined;
    }
    if (output === '__MISSING__') {
      return null;
    }
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function getPosixProcessExecName(pid: number): string | null | undefined {
  if (process.platform === 'linux') {
    try {
      const exePath = fs.readlinkSync(`/proc/${pid}/exe`);
      return path.posix.basename(exePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return null;
      }
    }
    try {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      return comm || undefined;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      return undefined;
    }
  }

  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: PROCESS_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return output ? path.posix.basename(output) : null;
  } catch (err) {
    const status = (err as { status?: number | null })?.status;
    return status === 1 ? null : undefined;
  }
}

function getPosixProcessStartTimeMs(pid: number): number | null | undefined {
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: PROCESS_PROBE_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();

    if (!output) {
      return null;
    }
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : undefined;
  } catch (err) {
    const status = (err as { status?: number | null })?.status;
    return status === 1 ? null : undefined;
  }
}

export const DEFAULT_PROCESS_PROBE: WriterLockProcessProbe = {
  isProcessAlive,
  getProcessExecName(pid: number): string | null | undefined {
    return process.platform === 'win32'
      ? getWindowsProcessImageName(pid)
      : getPosixProcessExecName(pid);
  },
  getProcessStartTimeMs(pid: number): number | null | undefined {
    return process.platform === 'win32'
      ? getWindowsProcessStartTimeMs(pid)
      : getPosixProcessStartTimeMs(pid);
  },
};

// Fail-closed: returns true unless the OS proves the PID is dead, belongs to a different
// executable (PID reuse), or started after the lockfile was written.
export function isLockHolderAlive(
  holder: LockHolderIdentity,
  probe: WriterLockProcessProbe,
  hasCustomProbe: boolean
): boolean {
  if (!probe.isProcessAlive(holder.pid)) {
    return false;
  }
  if (!hasCustomProbe && holder.pid === process.pid) {
    return true;
  }

  const expectedExecName = extractExpectedExecName(holder);
  const actualExecName = probe.getProcessExecName(holder.pid);
  if (actualExecName === null) {
    return false;
  }
  if (actualExecName && expectedExecName) {
    const matches =
      process.platform === 'win32'
        ? actualExecName.toLowerCase() === expectedExecName.toLowerCase()
        : actualExecName === expectedExecName;
    if (!matches) {
      return false;
    }
  }

  const lockStartedAtMs = Date.parse(holder.startedAt);
  if (Number.isFinite(lockStartedAtMs)) {
    const processStartMs = probe.getProcessStartTimeMs(holder.pid);
    if (processStartMs === null) {
      return false;
    }
    if (processStartMs !== undefined && processStartMs > lockStartedAtMs + START_TIME_SKEW_MS) {
      return false;
    }
  }

  return true;
}
