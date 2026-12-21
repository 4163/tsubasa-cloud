import { spawn, type ChildProcess } from 'node:child_process';
import { terminateChildTree } from '../../scripts/package-win.mjs';
import { getPackageRootDir } from '../../src/server/paths.js';

const REPO_ROOT = getPackageRootDir();
const activeChildren = new Set<ChildProcess>();

export interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child);
  child.once('close', () => {
    activeChildren.delete(child);
  });
  return child;
}

export function runProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = trackChild(
    spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      windowsHide: true,
      shell: options.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  return new Promise<CommandResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateChildTree(child, { timeoutMs: 3_000 }).finally(() => {
        reject(
          new Error(
            `Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
          )
        );
      });
    }, timeoutMs);

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    child.once('error', onError);
    child.once('close', onClose);
  });
}

export async function stopBuildProcesses(): Promise<void> {
  await Promise.all(Array.from(activeChildren, (child) => terminateChildTree(child, { timeoutMs: 3_000 })));
}
