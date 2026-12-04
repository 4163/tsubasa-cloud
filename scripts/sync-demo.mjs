import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDemoDir = path.join(rootDir, 'dist', 'demo');
const sitePublicDir = path.join(rootDir, 'site', 'public');
const targetDemoDir = path.join(sitePublicDir, 'demo');
const stagingDir = path.join(sitePublicDir, `.demo-sync-tmp-${process.pid}`);
const backupDir = path.join(sitePublicDir, `.demo-sync-prev-${process.pid}`);

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const buildResult = spawnSync(npmCmd, ['run', 'build:demo'], {
  cwd: rootDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

const builtIndexPath = path.join(distDemoDir, 'index.html');
if (!fs.existsSync(builtIndexPath)) {
  console.error(`Demo build output missing: ${builtIndexPath}`);
  process.exit(1);
}

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };

fs.mkdirSync(sitePublicDir, { recursive: true });
fs.rmSync(stagingDir, RM_OPTIONS);
fs.rmSync(backupDir, RM_OPTIONS);

function isDirLockError(err) {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err.code === 'EPERM' || err.code === 'EBUSY'));
}

function replaceInPlace(sourceDir, destinationDir) {
  fs.mkdirSync(destinationDir, { recursive: true });
  for (const entry of fs.readdirSync(destinationDir)) {
    fs.rmSync(path.join(destinationDir, entry), RM_OPTIONS);
  }
  fs.cpSync(sourceDir, destinationDir, { recursive: true, force: true });
}

try {
  fs.cpSync(distDemoDir, stagingDir, { recursive: true });

  const hadExistingTarget = fs.existsSync(targetDemoDir);
  if (hadExistingTarget) {
    let renamedTarget = false;
    try {
      fs.renameSync(targetDemoDir, backupDir);
      renamedTarget = true;
    } catch (renameErr) {
      if (!isDirLockError(renameErr)) {
        throw renameErr;
      }
      replaceInPlace(stagingDir, targetDemoDir);
    }

    if (renamedTarget) {
      try {
        fs.renameSync(stagingDir, targetDemoDir);
      } catch (swapErr) {
        if (fs.existsSync(backupDir) && !fs.existsSync(targetDemoDir)) {
          fs.renameSync(backupDir, targetDemoDir);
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
      fs.renameSync(stagingDir, targetDemoDir);
    } catch (renameErr) {
      if (!isDirLockError(renameErr)) {
        throw renameErr;
      }
      replaceInPlace(stagingDir, targetDemoDir);
    }
  }
} finally {
  fs.rmSync(stagingDir, RM_OPTIONS);
}

const BACKDROP_FILE = 'src/client/components/GhostWorkspaceBackdrop.tsx';
const CHROME_SOURCE_FILES = [
  'src/client/App.tsx',
  'src/client/components/Sidebar.tsx',
  'src/client/components/SidebarPoolSection.tsx',
  'src/client/components/SidebarAccountCard.tsx',
  'src/client/components/AccountTransferGauge.tsx',
  'src/client/components/Header.tsx',
  'src/client/components/ActionPortal.tsx',
  'src/client/components/ActionPortalBars.tsx',
  'src/client/components/FileTable.tsx',
  'src/client/components/FileTableRows.tsx',
];
const MAX_DRIFT_COMMITS_SHOWN = 5;

function runGit(args) {
  const result = spawnSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.error || result.status !== 0) {
    return null;
  }
  return result.stdout.trim();
}

function warnOnBackdropDrift() {
  const backdropStatus = runGit(['status', '--porcelain', '--', BACKDROP_FILE]);
  if (backdropStatus === null || backdropStatus.length > 0) {
    return;
  }

  const lastBackdropHash = runGit(['log', '-1', '--format=%H', '--', BACKDROP_FILE]);
  if (!lastBackdropHash) {
    return;
  }

  const chromeLog = runGit([
    'log',
    `${lastBackdropHash}..HEAD`,
    '--oneline',
    '--',
    ...CHROME_SOURCE_FILES,
  ]);
  if (!chromeLog) {
    return;
  }

  const commits = chromeLog.split(/\r?\n/).filter(Boolean);
  if (commits.length === 0) {
    return;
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
  console.warn(lines.join('\n'));
}

console.log(`Synced demo bundle to ${targetDemoDir}`);
warnOnBackdropDrift();
