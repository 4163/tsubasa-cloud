import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDemoDir = path.join(rootDir, 'dist', 'demo');
const sitePublicDir = path.join(rootDir, 'site', 'public');
const targetDemoDir = path.join(sitePublicDir, 'demo');
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

export const BACKDROP_FILE = 'src/client/shell/GhostWorkspaceBackdrop.tsx';
export const CHROME_SOURCE_FILES = [
  'src/client/shell/App.tsx',
  'src/client/features/sidebar/Sidebar.tsx',
  'src/client/features/sidebar/SidebarAccountSearch.tsx',
  'src/client/features/sidebar/SidebarPoolSection.tsx',
  'src/client/features/sidebar/SidebarAccountCard.tsx',
  'src/client/features/sidebar/AccountTransferGauge.tsx',
  'src/client/shell/Header.tsx',
  'src/client/shell/ActionPortal.tsx',
  'src/client/shell/ActionPortalBars.tsx',
  'src/client/shell/useActionPortalLayout.ts',
  'src/client/features/table/FileTable.tsx',
  'src/client/features/table/FileTableHeader.tsx',
  'src/client/features/table/FolderRow.tsx',
  'src/client/features/table/FileRow.tsx',
  'src/client/features/table/AccountCell.tsx',
  'src/client/features/table/rowStyles.ts',
];
const MAX_DRIFT_COMMITS_SHOWN = 5;

function normalizeEntryPath(filePath) {
  const resolved = path.resolve(filePath);
  let real = resolved;
  try {
    real = (fs.realpathSync.native ?? fs.realpathSync)(resolved);
  } catch {
    real = resolved;
  }
  const normalized = path.normalize(real);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isMainModule(metaUrl) {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    return normalizeEntryPath(fileURLToPath(metaUrl)) === normalizeEntryPath(entryArg);
  } catch {
    return false;
  }
}

function isExistingDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hashFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function parseSyncDemoArgs(argv) {
  let check = false;
  for (const arg of argv) {
    if (arg === '--check') {
      check = true;
      continue;
    }
    throw new Error(`Unsupported argument for sync-demo.mjs: ${arg}`);
  }
  return { check };
}

export function collectDirectoryDigests(dirPath) {
  if (!isExistingDirectory(dirPath)) {
    throw new Error(`Directory not found: ${dirPath}`);
  }

  const digests = new Map();
  const visitedDirs = new Set();

  const resolveRealDirKey = (absDir) => {
    const realDir = fs.realpathSync(absDir);
    const normalized = path.normalize(realDir);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };

  const walk = (absDir, relDir) => {
    const realDirKey = resolveRealDirKey(absDir);
    if (visitedDirs.has(realDirKey)) {
      throw new Error(`Symlink cycle detected at directory: ${absDir}`);
    }
    visitedDirs.add(realDirKey);
    try {
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const entry of entries) {
        const absPath = path.join(absDir, entry.name);
        const relPath = relDir ? path.posix.join(relDir, entry.name) : entry.name;

        if (entry.isDirectory()) {
          walk(absPath, relPath);
        } else if (entry.isFile()) {
          digests.set(relPath, hashFileSha256(absPath));
        } else if (entry.isSymbolicLink()) {
          let targetStat;
          try {
            targetStat = fs.statSync(absPath);
          } catch (err) {
            throw new Error(
              `Failed to stat symlink ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
              { cause: err }
            );
          }
          if (targetStat.isDirectory()) {
            walk(absPath, relPath);
          } else if (targetStat.isFile()) {
            digests.set(relPath, hashFileSha256(absPath));
          }
        }
      }
    } finally {
      visitedDirs.delete(realDirKey);
    }
  };

  walk(dirPath, '');
  return digests;
}

export function compareDemoDirectories(sourceDir, targetDir) {
  const errors = [];
  const missingInTarget = [];
  const extraInTarget = [];
  const mismatchedFiles = [];

  const sourceExists = isExistingDirectory(sourceDir);
  const targetExists = isExistingDirectory(targetDir);

  if (!sourceExists) {
    errors.push(`Source demo directory missing: ${sourceDir}`);
  }
  if (!targetExists) {
    errors.push(`Target demo directory missing: ${targetDir}`);
  }

  if (!sourceExists || !targetExists) {
    return {
      ok: false,
      sourceDir,
      targetDir,
      fileCount: 0,
      missingInTarget,
      extraInTarget,
      mismatchedFiles,
      errors,
    };
  }

  let sourceDigests;
  let targetDigests;
  try {
    sourceDigests = collectDirectoryDigests(sourceDir);
  } catch (err) {
    errors.push(
      `Failed to inspect source demo directory ${sourceDir}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    targetDigests = collectDirectoryDigests(targetDir);
  } catch (err) {
    errors.push(
      `Failed to inspect target demo directory ${targetDir}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!sourceDigests || !targetDigests) {
    return {
      ok: false,
      sourceDir,
      targetDir,
      fileCount: sourceDigests?.size ?? 0,
      missingInTarget,
      extraInTarget,
      mismatchedFiles,
      errors,
    };
  }

  if (!sourceDigests.has('index.html')) {
    errors.push(`Missing required index.html in source demo directory: ${sourceDir}`);
  }
  if (!targetDigests.has('index.html')) {
    errors.push(`Missing required index.html in target demo directory: ${targetDir}`);
  }

  for (const [relPath, sourceSha256] of sourceDigests) {
    const targetSha256 = targetDigests.get(relPath);
    if (targetSha256 === undefined) {
      missingInTarget.push(relPath);
      continue;
    }
    if (targetSha256 !== sourceSha256) {
      mismatchedFiles.push({ path: relPath, sourceSha256, targetSha256 });
    }
  }

  for (const relPath of targetDigests.keys()) {
    if (!sourceDigests.has(relPath)) {
      extraInTarget.push(relPath);
    }
  }

  if (missingInTarget.length > 0) {
    errors.push(`Missing file(s) in ${targetDir}: ${missingInTarget.join(', ')}`);
  }
  if (extraInTarget.length > 0) {
    errors.push(`Extra file(s) in ${targetDir}: ${extraInTarget.join(', ')}`);
  }
  if (mismatchedFiles.length > 0) {
    errors.push(
      `SHA-256 mismatch(es) between ${sourceDir} and ${targetDir}: ${mismatchedFiles.map((item) => item.path).join(', ')}`
    );
  }

  return {
    ok: errors.length === 0,
    sourceDir,
    targetDir,
    fileCount: sourceDigests.size,
    missingInTarget,
    extraInTarget,
    mismatchedFiles,
    errors,
  };
}

export function runSyncDemoCheck(options = {}) {
  const sourceDir = options.sourceDir ?? distDemoDir;
  const targetDir = options.targetDir ?? targetDemoDir;
  return compareDemoDirectories(sourceDir, targetDir);
}

function isDirLockError(err) {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err.code === 'EPERM' || err.code === 'EBUSY')
  );
}

function removeStaleEntries(sourceDir, destinationDir) {
  const sourceNames = new Set(fs.readdirSync(sourceDir));
  for (const entry of fs.readdirSync(destinationDir, { withFileTypes: true })) {
    const destPath = path.join(destinationDir, entry.name);
    if (!sourceNames.has(entry.name)) {
      fs.rmSync(destPath, RM_OPTIONS);
      continue;
    }
    if (entry.isDirectory()) {
      const sourcePath = path.join(sourceDir, entry.name);
      if (fs.lstatSync(sourcePath).isDirectory()) {
        removeStaleEntries(sourcePath, destPath);
      }
    }
  }
}

export function replaceInPlace(sourceDir, destinationDir) {
  fs.mkdirSync(destinationDir, { recursive: true });
  fs.cpSync(sourceDir, destinationDir, { recursive: true, force: true });
  removeStaleEntries(sourceDir, destinationDir);
}

export function syncBuiltDemoDir(sourceDir = distDemoDir, targetDir = targetDemoDir) {
  const builtIndexPath = path.join(sourceDir, 'index.html');
  if (!fs.existsSync(builtIndexPath)) {
    throw new Error(`Demo build output missing: ${builtIndexPath}`);
  }

  const parentDir = path.dirname(targetDir);
  const stagingDir = path.join(parentDir, `.demo-sync-tmp-${process.pid}`);
  const backupDir = path.join(parentDir, `.demo-sync-prev-${process.pid}`);

  fs.mkdirSync(parentDir, { recursive: true });
  fs.rmSync(stagingDir, RM_OPTIONS);
  fs.rmSync(backupDir, RM_OPTIONS);

  try {
    fs.cpSync(sourceDir, stagingDir, { recursive: true });

    const hadExistingTarget = fs.existsSync(targetDir);
    if (hadExistingTarget) {
      let renamedTarget = false;
      try {
        fs.renameSync(targetDir, backupDir);
        renamedTarget = true;
      } catch (renameErr) {
        if (!isDirLockError(renameErr)) {
          throw renameErr;
        }
        replaceInPlace(stagingDir, targetDir);
      }

      if (renamedTarget) {
        try {
          fs.renameSync(stagingDir, targetDir);
        } catch (swapErr) {
          if (fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
            fs.renameSync(backupDir, targetDir);
          }
          throw swapErr;
        }
        try {
          fs.rmSync(backupDir, RM_OPTIONS);
        } catch (cleanupErr) {
          console.warn(`Warning: failed to remove backup directory ${backupDir}:`, cleanupErr);
        }
      }
    } else {
      try {
        fs.renameSync(stagingDir, targetDir);
      } catch (renameErr) {
        if (!isDirLockError(renameErr)) {
          throw renameErr;
        }
        replaceInPlace(stagingDir, targetDir);
      }
    }
  } finally {
    fs.rmSync(stagingDir, RM_OPTIONS);
  }
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.trim();
}

export function warnOnBackdropDrift(options = {}) {
  const cwd = options.repoRoot ?? rootDir;
  const warn = options.warn ?? ((message) => console.warn(message));

  const backdropStatus = runGit(['status', '--porcelain', '--', BACKDROP_FILE], cwd);
  if (backdropStatus === null || backdropStatus.length > 0) {
    return null;
  }

  const lastBackdropHash = runGit(['log', '-1', '--format=%H', '--', BACKDROP_FILE], cwd);
  if (!lastBackdropHash) {
    return null;
  }

  const chromeLog = runGit(
    ['log', `${lastBackdropHash}..HEAD`, '--oneline', '--', ...CHROME_SOURCE_FILES],
    cwd
  );
  if (!chromeLog) {
    return null;
  }

  const commits = chromeLog.split(/\r?\n/).filter(Boolean);
  if (commits.length === 0) {
    return null;
  }

  const shown = commits.slice(0, MAX_DRIFT_COMMITS_SHOWN);
  const remaining = commits.length - shown.length;
  const lines = [
    `Warning: ${BACKDROP_FILE} has not been updated since ${commits.length} workspace chrome commit(s):`,
    ...shown.map((line) => `  - ${line}`),
  ];
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more`);
  }
  lines.push(`Review ${BACKDROP_FILE} if idle workspace chrome changed.`);
  const warningText = lines.join('\n');
  warn(warningText);
  return warningText;
}

export function main(argv = process.argv.slice(2), options = {}) {
  const { check } = parseSyncDemoArgs(argv);

  if (check) {
    const result = runSyncDemoCheck();
    if (!result.ok) {
      for (const message of result.errors) {
        console.error(message);
      }
      console.error('Run `npm run sync:demo` to rebuild and sync site/public/demo.');
      return 1;
    }
    console.log(
      `Demo bundle check passed: ${result.fileCount} file(s) match between dist/demo and site/public/demo.`
    );
    return 0;
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const spawnImpl = options.spawnSync ?? spawnSync;
  const logError = options.error ?? ((message) => console.error(message));
  const buildResult = spawnImpl(npmCmd, ['run', 'build:demo'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  if (buildResult.error) {
    logError(buildResult.error.message);
    return 1;
  }

  if (buildResult.status !== 0) {
    return buildResult.status ?? 1;
  }

  syncBuiltDemoDir(distDemoDir, targetDemoDir);
  console.log(`Synced demo bundle to ${targetDemoDir}`);
  warnOnBackdropDrift();
  return 0;
}

if (isMainModule(import.meta.url)) {
  try {
    const exitCode = main(process.argv.slice(2));
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
